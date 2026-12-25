import { randomUUID } from 'node:crypto';
import type { InstallQuestion } from '@apexos/api-types';
import type { AppContext } from '../app.ts';
import { UserError } from '../lib/errors.ts';
import type { AppDatabase, InstalledAppRecord } from '../lib/store.ts';
import { userProp } from '../truenas/helpers.ts';
import type { TnDataset } from '../truenas/types.ts';
import { getDataset } from './datasets.ts';

// Only the opaque ID travels with the dataset. Never put credentials in ZFS properties or catalog responses.
const DATABASE_ID = 'apexos:database-id';

function section(app: string): string {
  return app === 'paperless-ngx' ? 'paperless' : app;
}

function savedDatabase(ctx: AppContext, app: string, ds: TnDataset): AppDatabase | undefined {
  const saved = ctx.store.get().appDatabases?.[ds.id];
  return saved?.app === app && saved.id === userProp(ds, DATABASE_ID) ? saved : undefined;
}

export async function databaseQuestions(ctx: AppContext, app: string, path: string, questions: InstallQuestion[]): Promise<InstallQuestion[]> {
  const ds = await getDataset(ctx.truenas.client(), path.replace(/^\/mnt\//, ''));
  if (!ds) return questions;
  const other = questions.filter((q) => q.key !== 'db_password');
  if (savedDatabase(ctx, app, ds)) return other;

  // Data kept by an older ApexOs install or imported from another server.
  const description = `A database already exists at ${path}. Enter the original value from the previous installation.`;
  other.push({ key: 'existing_db_password', type: 'password', required: true, question: 'Existing database password', description });
  if (app === 'paperless-ngx') other.push({ key: 'existing_secret_key', type: 'password', required: true, question: 'Existing Paperless secret key', description });
  return other;
}

function credentials(app: string, password: unknown, secret: unknown): Pick<AppDatabase, 'password' | 'secretKey'> | null {
  const usable = (v: unknown): v is string => typeof v === 'string' && !!v && !/^\*+$/.test(v);
  if (!usable(password)) return null;
  if (app !== 'paperless-ngx') return { password };
  return usable(secret) ? { password, secretKey: secret } : null;
}

async function markDatabase(ctx: AppContext, dataset: string, db: AppDatabase): Promise<void> {
  await ctx.truenas.client().call('pool.dataset.update', [dataset, { user_properties_update: [{ key: DATABASE_ID, value: db.id }] }]);
}

async function remember(ctx: AppContext, dataset: string, db: AppDatabase): Promise<void> {
  await markDatabase(ctx, dataset, db);
  await ctx.store.update((s) => {
    (s.appDatabases ??= {})[dataset] = db;
  });
}

/** Save new keys before app.create can initialize Postgres. Only save recovery answers after a successful install. */
export async function prepareDatabase(
  ctx: AppContext,
  app: string,
  dataset: string,
  existing: TnDataset | null,
  values: Record<string, unknown>,
  answers: Record<string, unknown>,
): Promise<{ dataset: string; db: AppDatabase } | undefined> {
  const config = values[section(app)] as Record<string, unknown> | undefined;
  if (!config || typeof config.db_password !== 'string') throw new UserError('The install script has no database password setting.', 400, 'SCRIPT_ERROR');
  const saved = existing && savedDatabase(ctx, app, existing);
  let db = saved;
  if (!db) {
    const keys = existing
      ? credentials(app, answers.existing_db_password, answers.existing_secret_key)
      : credentials(app, config.db_password, config.secret_key);
    if (!keys) {
      if (!existing) throw new UserError('Choose a valid database password.', 400, 'DATABASE_CREDENTIALS');
      throw new UserError('The existing database needs its original credentials. Reopen the catalog entry and enter them to reinstall.', 409, 'DATABASE_CREDENTIALS');
    }
    db = { id: randomUUID(), app, ...keys };
    if (existing) await markDatabase(ctx, dataset, db);
    else await remember(ctx, dataset, db);
  }
  config.db_password = db.password;
  if (db.secretKey) config.secret_key = db.secretKey;
  if (existing && !saved) return { dataset, db };
}

/** Capture credentials for installations made before ApexOs tracked them, before app.delete loses the config. */
export async function retainDatabase(ctx: AppContext, name: string, record: InstalledAppRecord): Promise<void> {
  const dir = record.directories.find((d) => d.snapshotId === 'postgres');
  if (!dir) return;
  const client = ctx.truenas.client();
  const ds = await getDataset(client, dir.dataset);
  if (!ds) return;
  const app = record.catalogApp;
  const saved = savedDatabase(ctx, app, ds);
  const config = await client.call<Record<string, Record<string, unknown>>>('app.config', [name]);
  const storage = config.storage?.postgres_data as { host_path_config?: { path?: string } } | undefined;
  const values = config[section(app)];
  const keys = credentials(app, values?.db_password, values?.secret_key);
  if (storage?.host_path_config?.path !== dir.path || (!keys && !saved)) {
    throw new UserError('ApexOs couldn’t verify the database settings. The app is still installed. Check its database path and credentials in TrueNAS.', 409, 'DATABASE_CREDENTIALS');
  }
  if (keys && (!saved || saved.password !== keys.password || saved.secretKey !== keys.secretKey)) {
    await remember(ctx, ds.id, { id: randomUUID(), app, ...keys });
  }
}
