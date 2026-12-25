/**
 * Folder history. TrueNAS owns the schedule and retention. Only this module builds a snapshot path,
 * always from an unlocked live folder and a snapshot confirmed on that exact dataset.
 */
import { randomUUID } from 'node:crypto';
import type { FileListing, FileVersions, RestoreVersionRequest, Task, VersionSchedule } from '@apexos/api-types';
import type { TrueNasClient } from '@apexos/truenas-client';
import type { AppContext } from '../app.ts';
import { UserError } from '../lib/errors.ts';
import { errorMessage } from '../lib/tasks.ts';
import { dateToIso } from '../truenas/helpers.ts';
import type { TnDate } from '../truenas/types.ts';
import { VERSION_SCHEMA } from './datasets.ts';
import { assertNotConverting } from './encryption.ts';
import {
  COPY_FLAGS,
  downloadLocated,
  freeName,
  listLocatedDirectory,
  loadFolder,
  locateDirectory,
  nameProblem,
  splitPath,
  statOrNull,
  TRANSFER_TIMEOUT_MS,
  type FolderRoot,
  type ListQuery,
  type TnStat,
} from './files.ts';
import { assertFolderNotMoving } from './folder-move.ts';

interface SnapshotTask {
  id: number;
  dataset: string;
  naming_schema: string;
  recursive: boolean;
  enabled: boolean;
  lifetime_value: number;
  lifetime_unit: string;
  schedule: { hour: string };
  state?: { state: string; error?: string };
}

interface Snapshot {
  id: string;
  dataset: string;
  snapshot_name: string;
  createtxg: string;
  properties?: { creation?: { parsed?: TnDate; rawvalue?: string } };
}

/** Leave unrelated tasks (including backups) alone, even when they target the same folder. */
async function versionTask(client: TrueNasClient, dataset: string): Promise<SnapshotTask | undefined> {
  const tasks = await client.call<SnapshotTask[]>('pool.snapshottask.query', [[['dataset', '=', dataset], ['naming_schema', '=', VERSION_SCHEMA]]]);
  if (tasks.length > 1 || tasks.some((t) => t.recursive || t.dataset !== dataset || t.naming_schema !== VERSION_SCHEMA)) {
    throw new UserError('Check the conflicting ApexOs version schedules in TrueNAS first.', 409, 'SCHEDULE_CONFLICT');
  }
  return tasks[0];
}

function visible(name: string): boolean {
  return !nameProblem(name) && !name.includes('@') && !/^apexos-(move|enc)-/.test(name);
}

async function history(client: TrueNasClient, folder: FolderRoot): Promise<FileVersions> {
  const [task, snapshots] = await Promise.all([
    versionTask(client, folder.dataset),
    client.call<Snapshot[]>('pool.snapshot.query', [
      [['dataset', '=', folder.dataset]],
      { extra: { properties: ['creation', 'createtxg'] }, select: ['id', 'dataset', 'snapshot_name', 'createtxg', 'properties'] },
    ]),
  ]);
  return {
    schedule: !task?.enabled ? 'off' : task.schedule.hour === '*' ? 'hourly' : 'daily',
    scheduleError: task?.state?.state === 'ERROR' ? task.state.error || 'TrueNAS couldn’t save the last version.' : null,
    hasChildDatasets: folder.areas.length > 1,
    versions: snapshots
      .filter((s) => s.dataset === folder.dataset && visible(s.snapshot_name))
      .sort((a, b) => Number(b.createtxg) - Number(a.createtxg))
      .map((s) => {
        const name = s.snapshot_name;
        const creation = s.properties?.creation;
        const seconds = Number(creation?.rawvalue);
        return {
          name,
          createdAt: dateToIso(creation?.parsed) ?? (Number.isFinite(seconds) ? new Date(seconds * 1000).toISOString() : null),
          source: name.startsWith('apexos-versions-') ? 'versions' : name.startsWith('apexosbk-') ? 'backup' : 'truenas',
        };
      }),
  };
}

export async function listVersions(ctx: AppContext, ref: string): Promise<FileVersions> {
  const client = ctx.truenas.client();
  return history(client, await loadFolder(ctx, ref));
}

function assertIdle(ctx: AppContext, folder: FolderRoot): void {
  assertFolderNotMoving(ctx, folder.dataset);
  assertNotConverting(ctx, folder);
  const pool = ctx.store.get().poolNames[folder.pool] ?? folder.pool;
  const task = ctx.tasks.findRunning('factory-reset') ?? ctx.tasks.findRunning('pool-delete', pool)
    ?? ['folder-delete', 'folder-lock', 'folder-encrypt', 'folder-move', 'files-restore'].map((type) => ctx.tasks.findRunning(type, folder.name)).find(Boolean);
  if (task) throw new UserError(`Wait until “${task.title}” has finished.`, 409, 'BUSY');
}

// Two simultaneous enables must not create duplicate TrueNAS schedules.
const changing = new Set<string>();

/**
 * TrueNAS only retains scheduled snapshots whose names match both schema and cron time. Give this
 * capture its own disabled, all-minutes task. Removing it with fixate_removal_date asks TrueNAS to
 * persist the expiry on this snapshot and register it with the retention service.
 */
async function saveNow(client: TrueNasClient, task: SnapshotTask): Promise<void> {
  const { dataset, lifetime_value, lifetime_unit } = task;
  const naming_schema = `apexos-versions-now-${randomUUID().slice(0, 8)}-%Y%m%d-%H%M%S`;
  const once = await client.call<{ id: number }>('pool.snapshottask.create', [{
    dataset, naming_schema, recursive: false, enabled: false, lifetime_value, lifetime_unit,
    schedule: { minute: '*', hour: '*', dom: '*', month: '*', dow: '*' },
  }]);
  try {
    await client.call('pool.snapshot.create', [{ dataset, naming_schema, recursive: false }]);
  } finally {
    await client.call('pool.snapshottask.delete', [once.id, { fixate_removal_date: true }]);
  }
}

export async function changeVersions(ctx: AppContext, ref: string, choice: VersionSchedule | 'now'): Promise<FileVersions> {
  const client = ctx.truenas.client();
  const folder = await loadFolder(ctx, ref);
  const { dataset } = folder;
  assertIdle(ctx, folder);
  if (changing.has(dataset)) throw new UserError('Already saving changes for this folder.', 409, 'BUSY');
  changing.add(dataset);
  try {
    const task = await versionTask(client, dataset);
    if (choice === 'off') {
      if (task) await client.call('pool.snapshottask.delete', [task.id, { fixate_removal_date: true }]);
    } else {
      let active: SnapshotTask;
      if (choice === 'now') {
        if (!task?.enabled) throw new UserError('Turn on automatic versions before saving a version.', 409, 'SCHEDULE_OFF');
        active = task;
      } else {
        const settings = {
          enabled: true,
          lifetime_value: choice === 'hourly' ? 7 : 30,
          lifetime_unit: 'DAY',
          schedule: { minute: '0', hour: choice === 'hourly' ? '*' : '2', dom: '*', month: '*', dow: '*' },
        };
        active = task
          ? await client.call<SnapshotTask>('pool.snapshottask.update', [task.id, { ...settings, fixate_removal_date: true }])
          : await client.call<SnapshotTask>('pool.snapshottask.create', [{ dataset, recursive: false, naming_schema: VERSION_SCHEMA, allow_empty: true, ...settings }]);
      }
      if (choice === 'now' || !task?.enabled) {
        try {
          await saveNow(client, active);
        } catch (err) {
          throw new UserError(`Automatic versions are on, but saving this version failed. ${errorMessage(err)}`, 502, 'SNAPSHOT_FAILED');
        }
      }
    }
    return await history(client, folder);
  } finally {
    changing.delete(dataset);
  }
}

/** The snapshot is a read-only tree. Never pass its root to any of the live file operations. */
async function locateVersion(client: TrueNasClient, folder: FolderRoot, version: string, path = '') {
  const segments = splitPath(path);
  if (!visible(version)) throw new UserError('Choose a valid version.', 400, 'INVALID_VERSION');
  const id = `${folder.dataset}@${version}`;
  const [snapshots] = await Promise.all([
    client.call<Snapshot[]>('pool.snapshot.query', [[['id', '=', id]], { select: ['id', 'dataset', 'snapshot_name'] }]),
    locateDirectory(client, folder, []),
  ]);
  if (!snapshots.some((s) => s.id === id && s.dataset === folder.dataset && s.snapshot_name === version)) {
    throw new UserError('This version is no longer available. Refresh the list and pick another.', 404, 'VERSION_GONE');
  }
  const full = `${folder.path}/${path}`;
  if (folder.areas.some((a) => a.dataset !== folder.dataset && (a.path === full || full.startsWith(`${a.path}/`)))) {
    throw new UserError('This folder is stored separately and isn’t part of this version.', 400, 'CROSSES_DATASET');
  }
  let abs = `${folder.path}/.zfs/snapshot/${version}`;
  let stat: TnStat | null = null;
  for (let i = 0; i <= segments.length; i++) {
    if (i) abs += `/${segments[i - 1]}`;
    stat = await statOrNull(client, abs);
    if (!stat) throw new UserError(i ? 'This item wasn’t in this version.' : 'TrueNAS can’t open this version. Check snapshot access on the dataset.', 404, 'NOT_FOUND');
    if (stat.type === 'SYMLINK' || stat.realpath !== abs) throw new UserError('Links can’t be opened or restored.', 400, 'SYMLINK');
    if (!stat.is_ctldir || (i && stat.is_mountpoint)) throw new UserError('This item is outside the saved version.', 400, 'FOREIGN_MOUNT');
    if ((!i || i < segments.length) && stat.type !== 'DIRECTORY') throw new UserError('This wasn’t a folder in this version.', 400, 'NOT_A_FOLDER');
  }
  return { abs, rel: path, stat: stat!, name: segments.at(-1) ?? `${folder.name} (restored)` };
}

export async function listVersionDirectory(ctx: AppContext, q: ListQuery & { version: string }): Promise<FileListing> {
  const client = ctx.truenas.client();
  const folder = await loadFolder(ctx, q.folder);
  const dir = await locateVersion(client, folder, q.version, q.path);
  if (dir.stat.type !== 'DIRECTORY') throw new UserError('This wasn’t a folder in this version.', 400, 'NOT_A_FOLDER');
  return listLocatedDirectory(client, folder, dir, q);
}

export async function openVersionDownload(ctx: AppContext, q: { folder: string; version: string; path: string }) {
  const client = ctx.truenas.client();
  const folder = await loadFolder(ctx, q.folder);
  const item = await locateVersion(client, folder, q.version, q.path);
  return downloadLocated(client, item.abs, item.stat, item.name);
}

export async function restoreVersion(ctx: AppContext, req: RestoreVersionRequest): Promise<Task> {
  const client = ctx.truenas.client();
  const folder = await loadFolder(ctx, req.folder);
  const destination = splitPath(req.destination, 'destination');
  const [src, dir] = await Promise.all([
    locateVersion(client, folder, req.version, req.path),
    locateDirectory(client, folder, destination),
  ]);
  if (dir.area.dataset !== folder.dataset) throw new UserError('Choose a destination in the same dataset.', 400, 'CROSSES_DATASET');
  if (src.stat.type !== 'DIRECTORY' && src.stat.type !== 'FILE') throw new UserError('Only files and folders can be restored.', 400, 'UNSUPPORTED');
  const name = (await statOrNull(client, `${dir.abs}/${src.name}`))
    ? await freeName(client, dir.abs, src.name, src.stat.type === 'DIRECTORY')
    : src.name;
  const target = `${dir.abs}/${name}`;
  const stage = `${folder.path}/.apexos-restore-${randomUUID()}`;
  assertIdle(ctx, folder);
  return ctx.tasks.start({ type: 'files-restore', title: `Restoring “${name}” to ${[folder.name, ...destination].join(' › ')}`, ref: folder.name }, async (t) => {
    // cp -n alone can merge two directories. Publish the verified copy with a no-clobber rename instead.
    t.progress(5, 'Copying the saved version…');
    try {
      await ctx.host.runChecked('cp', [...COPY_FLAGS, '-T', '--', src.abs, stage], { timeoutMs: TRANSFER_TIMEOUT_MS });
      const copy = await statOrNull(client, stage);
      if (!copy || copy.type !== src.stat.type || (copy.type === 'FILE' && copy.size !== src.stat.size)) throw new Error('The copy was incomplete.');
      t.progress(95, 'Checking the restored copy…');
      const current = await locateDirectory(client, folder, destination);
      if (current.stat.inode !== dir.stat.inode || current.stat.dev !== dir.stat.dev) throw new Error('The destination changed during the restore.');
      await ctx.host.runChecked('mv', ['-n', '-T', '--', stage, target], { moveInto: dir.stat });
      const after = await statOrNull(client, target);
      if (after?.inode !== copy.inode || after.dev !== copy.dev || (await statOrNull(client, stage))) {
        throw new Error('The destination changed during the restore. Refresh and try again.');
      }
    } catch (err) {
      await ctx.host.run('rm', ['-rf', '--one-file-system', '--', stage]).catch(() => undefined);
      throw err;
    }
    ctx.bus.changed('folders');
  });
}
