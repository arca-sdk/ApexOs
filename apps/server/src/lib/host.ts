/**
 * Runs a small, fixed set of commands on the TrueNAS host for things the middleware API does not
 * expose (reading `zpool status -v`, `zpool clear`, SMART data, file operations).
 *
 * How it works, using only public API calls:
 * - A hidden service account (`apexos_helper`: no password, no shell, no SMB) is allowed to `sudo`
 *   exactly the binaries in ALLOWED_BINARIES.
 * - Each run creates a disabled cron job, runs it once with `cronjob.run` and deletes it again.
 *   Commands with output use the helper (no e-mail address) and `core.job_download_logs`.
 * - Only the fixed restore rename runs directly as root so it can enter owner-only directories.
 *   It suppresses output and uses the job status.
 *
 * Safety: callers pass an argv array. Only fixed commands run, and every variable argument is
 * validated (no NUL/newline) and single-quoted so it can never become shell syntax.
 */
import { posix } from 'node:path';
import type { TrueNasClient } from '@apexos/truenas-client';
import type { TrueNasManager } from './truenas.ts';

export const HELPER_USER = 'apexos_helper';

export const ALLOWED_BINARIES = {
  zpool: '/usr/sbin/zpool',
  smartctl: '/usr/sbin/smartctl',
  rm: '/usr/bin/rm',
  mv: '/usr/bin/mv',
  cp: '/usr/bin/cp',
} as const;

export type HostBinary = keyof typeof ALLOWED_BINARIES;

interface HostOptions {
  timeoutMs?: number;
  /** For a no-clobber rename, pin and verify the target directory inside the host job. */
  moveInto?: { dev: number; inode: number };
}

export interface HostResult {
  /** Combined stdout and stderr of the command. */
  output: string;
  /** Exit status of the command. */
  code: number;
}

export class HostCommandError extends Error {
  constructor(
    message: string,
    readonly result?: HostResult,
  ) {
    super(message);
    this.name = 'HostCommandError';
  }
}

const BEGIN = '__APEXOS_BEGIN__';
const END = '__APEXOS_END__';

/** POSIX single-quoting: the result is always exactly one shell word with no expansions. */
export function shellQuote(arg: string): string {
  if (/[\0\n\r]/.test(arg)) throw new HostCommandError('Arguments may not contain NUL or line breaks');
  return `'${arg.replace(/'/g, `'\\''`)}'`;
}

/** The single shell line run by cron. Only regular helper jobs need log markers. */
export function buildCommandLine(binary: HostBinary, args: string[], moveInto?: HostOptions['moveInto']): string {
  const path = ALLOWED_BINARIES[binary];
  if (!path) throw new HostCommandError(`Binary ${binary} is not allowed`);
  if (moveInto) {
    const stage = args[3] ?? '';
    const target = args[4] ?? '';
    const rename = binary === 'mv' && args.length === 5 && args[0] === '-n' && args[1] === '-T' && args[2] === '--';
    const staged = posix.isAbsolute(stage) && posix.normalize(stage) === stage && /^\.apexos-restore-[a-f0-9-]{36}$/.test(posix.basename(stage));
    if (!rename || !staged || !target.startsWith(`${posix.dirname(stage)}/`) || posix.normalize(target) !== target || target.endsWith('/')) {
      throw new HostCommandError('A pinned move requires a staged restore and a target inside the same folder');
    }
    // Pin the directory before checking its identity. Only the leaf is looked up afterwards.
    // Group the whole operation so TrueNAS redirects even errors from cd and stat.
    const dir = shellQuote(posix.dirname(target));
    const identity = shellQuote(`${moveInto.dev}:${moveInto.inode}`);
    const leaf = shellQuote(`./${posix.basename(target)}`);
    return `( cd -P ${dir} && [ "$(pwd -P)" = ${dir} ] && [ "$(/usr/bin/stat -c %d:%i .)" = ${identity} ] && ${path} -n -T -- ${shellQuote(stage)} ${leaf} )`;
  }
  const quoted = args.map(shellQuote).join(' ');
  return `echo ${BEGIN}; sudo -n ${path}${quoted ? ` ${quoted}` : ''} 2>&1; echo ${END} $?`;
}

/** Extracts the command's output and exit status from a cron job log. */
export function parseHostLog(log: string): HostResult | null {
  const start = log.indexOf(`${BEGIN}\n`);
  if (start < 0) return null;
  const rest = log.slice(start + BEGIN.length + 1);
  const end = rest.search(new RegExp(`${END} (\\d+)`));
  if (end < 0) return null;
  const code = Number(/(\d+)/.exec(rest.slice(end + END.length))![1]);
  return { output: rest.slice(0, end), code };
}

export class HostCommands {
  private queue: Promise<unknown> = Promise.resolve();
  private helperReady?: TrueNasClient;

  constructor(private readonly truenas: TrueNasManager) {}

  /** Runs one allow-listed binary on the host. Runs are serialized. */
  run(binary: HostBinary, args: string[], opts: HostOptions = {}): Promise<HostResult> {
    const { moveInto, timeoutMs = 120_000 } = opts;
    const line = buildCommandLine(binary, args, moveInto);
    const next = this.queue.then(() => this.execute(line, timeoutMs, !!moveInto));
    this.queue = next.catch(() => undefined);
    return next;
  }

  /** Like `run`, but throws when the command exits non-zero. */
  async runChecked(binary: HostBinary, args: string[], opts: HostOptions = {}): Promise<string> {
    const result = await this.run(binary, args, opts);
    if (result.code !== 0) {
      const detail = result.output.trim().split('\n').slice(-3).join(' ');
      if (opts.moveInto) throw new HostCommandError('Couldn’t finish the restore. Check that the destination still exists and is writable.', result);
      throw new HostCommandError(`${binary} failed (exit ${result.code})${detail ? `: ${detail}` : ''}`, result);
    }
    return result.output;
  }

  /** Creates or repairs the hidden helper account and its sudo rules. */
  async ensureHelper(client: TrueNasClient): Promise<void> {
    if (this.helperReady === client) return;
    const wanted = Object.values(ALLOWED_BINARIES);
    const [existing] = await client.call<{ id: number; sudo_commands_nopasswd: string[]; locked: boolean }[]>('user.query', [
      [['username', '=', HELPER_USER]],
    ]);
    if (!existing) {
      await client.call('user.create', [
        {
          username: HELPER_USER,
          full_name: 'ApexOs helper (used by ApexOs, do not delete)',
          password_disabled: true,
          smb: false,
          group_create: true,
          home: '/var/empty',
          shell: '/usr/sbin/nologin',
          sudo_commands: [],
          sudo_commands_nopasswd: wanted,
        },
      ]);
    } else if (wanted.some((w) => !existing.sudo_commands_nopasswd.includes(w))) {
      await client.call('user.update', [existing.id, { sudo_commands_nopasswd: wanted }]);
    }
    this.helperReady = client;
  }

  private async execute(line: string, timeoutMs: number, publishRestore: boolean): Promise<HostResult> {
    const client = this.truenas.client();
    if (!publishRestore) await this.ensureHelper(client);
    const cron = await client.call<{ id: number }>('cronjob.create', [
      {
        command: line,
        user: publishRestore ? 'root' : HELPER_USER,
        description: 'ApexOs helper (temporary; removed automatically)',
        enabled: false,
        stdout: publishRestore,
        stderr: publishRestore,
        schedule: { minute: '00', hour: '00', dom: '1', month: '1', dow: '*' },
      },
    ]);
    try {
      const jobId = await client.call<number>('cronjob.run', [cron.id, false]);
      const job = await withTimeout(client.waitForJob(jobId, undefined, 'cronjob.run'), timeoutMs, 'The command on the server took too long');
      if (publishRestore) return { code: job.state === 'SUCCESS' ? 0 : 1, output: '' };
      let log: string | null = null;
      try {
        const url = await client.call<string>('core.job_download_logs', [jobId, 'apexos-helper.log', true]);
        log = await client.downloadText(url);
      } catch {
        // Short outputs are complete in the excerpt (first and last 10 lines).
        log = (job as { logs_excerpt?: string | null }).logs_excerpt ?? null;
      }
      const parsed = log ? parseHostLog(log) : null;
      if (!parsed) {
        throw new HostCommandError(
          job.state === 'SUCCESS' ? 'Could not read the command output from TrueNAS' : `The command could not run: ${job.error ?? job.state}`,
        );
      }
      return parsed;
    } finally {
      await client.call('cronjob.delete', [cron.id]).catch(() => undefined);
    }
  }
}

function withTimeout<T>(promise: Promise<T>, ms: number, message: string): Promise<T> {
  return new Promise((resolve, reject) => {
    const timer = setTimeout(() => reject(new HostCommandError(message)), ms);
    promise.then(
      (v) => {
        clearTimeout(timer);
        resolve(v);
      },
      (e) => {
        clearTimeout(timer);
        reject(e);
      },
    );
  });
}
