import { randomBytes } from 'node:crypto';
import { EventEmitter } from 'node:events';
import { request as httpRequest, type IncomingMessage } from 'node:http';
import { request as httpsRequest } from 'node:https';
import WebSocket from 'ws';

export type JobState = 'WAITING' | 'RUNNING' | 'SUCCESS' | 'FAILED' | 'ABORTED';

export interface JobProgress {
  percent: number | null;
  description: string | null;
  extra?: unknown;
}

export interface Job<T = unknown> {
  id: number;
  method: string;
  arguments?: unknown[];
  state: JobState;
  progress: JobProgress;
  result: T | null;
  error: string | null;
  exception?: string | null;
  exc_info?: { type?: string; errno?: number; extra?: unknown; repr?: string } | null;
  time_started?: unknown;
  time_finished?: unknown;
}

export interface CollectionUpdate<T = unknown> {
  msg: 'added' | 'changed' | 'removed';
  collection: string;
  id?: number | string;
  fields?: T;
}

/** Per-field validation error reported by the middleware: [attribute, message, errno]. */
export type ValidationExtra = [string, string, number];

export class TrueNasError extends Error {
  readonly code: number;
  readonly errname?: string;
  readonly reason?: string;
  readonly extra?: unknown;
  readonly method?: string;

  constructor(message: string, opts: { code?: number; errname?: string; reason?: string; extra?: unknown; method?: string } = {}) {
    super(message);
    this.name = 'TrueNasError';
    this.code = opts.code ?? -1;
    this.errname = opts.errname;
    this.reason = opts.reason;
    this.extra = opts.extra;
    this.method = opts.method;
  }

  /** Validation errors as `{ attribute: message }` when the middleware returned them. */
  get validationErrors(): Record<string, string> {
    const out: Record<string, string> = {};
    if (Array.isArray(this.extra)) {
      for (const item of this.extra) {
        if (Array.isArray(item) && typeof item[0] === 'string') out[item[0]] = String(item[1]);
      }
    }
    return out;
  }
}

export class TrueNasConnectionError extends TrueNasError {
  constructor(message: string) {
    super(message, { code: -2 });
    this.name = 'TrueNasConnectionError';
  }
}

export type TrueNasAuth =
  | { type: 'apiKey'; apiKey: string; username?: string }
  | { type: 'password'; username: string; password: string };

export interface TrueNasClientOptions {
  /** e.g. `wss://nas.local/api/current` */
  url: string;
  auth: TrueNasAuth;
  /** TrueNAS ships with a self-signed certificate, so this defaults to false. */
  rejectUnauthorized?: boolean;
  callTimeoutMs?: number;
  /** Reconnect automatically after an established connection drops. */
  reconnect?: boolean;
  /** Maximum outage while waiting for jobs. Does not limit a running job's duration. */
  jobRecoveryTimeoutMs?: number;
  pingIntervalMs?: number;
  /**
   * Called before every connection attempt (including automatic reconnects) with the URL in use; the
   * returned URL is used from then on. If it fails, the previous URL is kept.
   */
  resolveUrl?: (current: string) => Promise<string>;
}

export interface UploadOptions {
  /** Middleware method that reads the upload from its input pipe, e.g. `filesystem.put`. */
  method: string;
  params: unknown[];
  /** File contents; streamed as it arrives, never buffered. */
  body: AsyncIterable<Buffer | Uint8Array>;
  /** Name sent in the `file` part (TrueNAS ignores it). */
  filename?: string;
  /** Socket inactivity timeout (default 10 minutes). */
  idleTimeoutMs?: number;
}

interface PendingCall {
  method: string;
  resolve: (value: unknown) => void;
  reject: (err: Error) => void;
  timer?: NodeJS.Timeout;
}

interface JobWaiter {
  resolve: (job: Job) => void;
  reject: (error: Error) => void;
  onProgress?: (job: Job) => void;
}

interface JobWatch {
  waiters: JobWaiter[];
  expectedMethod?: string;
  last?: Job;
  recoveryTimer?: NodeJS.Timeout;
}

const FINAL_JOB_STATES: ReadonlySet<JobState> = new Set(['SUCCESS', 'FAILED', 'ABORTED']);
const RECENT_JOB_LIMIT = 200;

/**
 * Minimal JSON-RPC 2.0 client for the TrueNAS SCALE middleware websocket API.
 *
 * Events:
 * - `connected` / `disconnected` / `reconnecting`
 * - `collection_update` (CollectionUpdate) for every subscribed event
 * - `job` (Job) whenever a job changes state or progress
 */
export class TrueNasClient extends EventEmitter {
  private ws?: WebSocket;
  private nextId = 1;
  private pending = new Map<number, PendingCall>();
  private subscriptions = new Map<string, Set<(update: CollectionUpdate) => void>>();
  private jobWatches = new Map<number, JobWatch>();
  private bootId?: string;
  private recentJobs = new Map<number, Job>();
  private pingTimer?: NodeJS.Timeout;
  private reconnectTimer?: NodeJS.Timeout;
  private closedByUser = false;
  private connecting?: Promise<void>;
  private ready = false;
  private apiUrl: string;

  constructor(private readonly options: TrueNasClientOptions) {
    super();
    this.apiUrl = options.url;
  }

  get isConnected(): boolean {
    return this.ready;
  }

  /** Websocket URL of the current (or last) connection. */
  get url(): string {
    return this.apiUrl;
  }

  connect(): Promise<void> {
    if (this.ready) return Promise.resolve();
    this.closedByUser = false;
    this.connecting ??= this.open().finally(() => {
      this.connecting = undefined;
    });
    return this.connecting;
  }

  async close(): Promise<void> {
    this.closedByUser = true;
    clearTimeout(this.reconnectTimer);
    clearInterval(this.pingTimer);
    const ws = this.ws;
    this.ws = undefined;
    this.ready = false;
    this.rejectPending();
    this.failJobs('The connection to TrueNAS was closed');
    this.recentJobs.clear();
    if (ws && ws.readyState !== WebSocket.CLOSED) {
      await new Promise<void>((resolve) => {
        ws.once('close', () => resolve());
        ws.close();
      });
    }
  }

  async call<T = unknown>(method: string, params: unknown[] = []): Promise<T> {
    if (!this.ready) await this.connect();
    return this.send<T>(method, params);
  }

  /** Calls a job-based method and resolves with the job result once it finishes. */
  async job<T = unknown>(method: string, params: unknown[] = [], onProgress?: (job: Job) => void): Promise<T> {
    const jobId = await this.call<number>(method, params);
    const job = await this.waitForJob(jobId, onProgress, method);
    if (job.state !== 'SUCCESS') {
      throw new TrueNasError(job.error ?? `Job ${method} ${job.state.toLowerCase()}`, {
        errname: job.exc_info?.type,
        extra: job.exc_info?.extra,
        method,
      });
    }
    return job.result as T;
  }

  async waitForJob(jobId: number, onProgress?: (job: Job) => void, expectedMethod?: string): Promise<Job> {
    if (!this.ready) await this.connect();
    const known = this.recentJobs.get(jobId);
    const existing = this.jobWatches.get(jobId);
    const method = existing?.expectedMethod ?? known?.method;
    if (expectedMethod && method && method !== expectedMethod) {
      throw new TrueNasConnectionError(`TrueNAS reused job number ${jobId}. Check TrueNAS before trying again.`);
    }
    if (known && FINAL_JOB_STATES.has(known.state)) return known;

    return new Promise<Job>((resolve, reject) => {
      const waiter = { resolve, reject, onProgress };
      if (existing) {
        existing.expectedMethod ??= expectedMethod;
        existing.waiters.push(waiter);
        return;
      }
      const watch = { waiters: [waiter], expectedMethod, last: known };
      this.jobWatches.set(jobId, watch);
      void this.refreshJob(jobId, watch);
    });
  }

  /** Subscribe first, then recover any completion we missed. Never restart the operation. */
  private async refreshJob(id: number, watch: JobWatch): Promise<void> {
    const ws = this.ws;
    try {
      const [job] = await this.send<Job[]>('core.get_jobs', [[['id', '=', id]]]);
      if (this.ws !== ws || this.jobWatches.get(id) !== watch) return;
      if (job) this.handleJob(job);
      else this.failJob(id, 'TrueNAS no longer has this job');
    } catch (err) {
      // On disconnect the next connection repeats the query.
      if (this.ws === ws && this.jobWatches.get(id) === watch) this.failJob(id, (err as Error).message);
    }
  }

  private failJob(id: number, reason: string): void {
    const watch = this.jobWatches.get(id);
    if (!watch) return;
    clearTimeout(watch.recoveryTimer);
    this.jobWatches.delete(id);
    const error = new TrueNasConnectionError(`${reason}. The outcome of job ${id} is unknown. Check TrueNAS before trying again.`);
    for (const waiter of watch.waiters) waiter.reject(error);
  }

  private failJobs(reason: string): void {
    for (const id of this.jobWatches.keys()) this.failJob(id, reason);
  }

  /**
   * Fetches a path such as the `/_download/<job>?auth_token=…` URL returned by `core.download` or
   * `core.job_download_logs`, from the same host and over the same (TLS) transport as the websocket.
   */
  downloadText(path: string, timeoutMs = 30_000): Promise<string> {
    const ws = new URL(this.apiUrl);
    const url = new URL(path, `${ws.protocol === 'wss:' ? 'https:' : 'http:'}//${ws.host}`);
    const doRequest = url.protocol === 'https:' ? httpsRequest : httpRequest;
    return new Promise((resolve, reject) => {
      const req = doRequest(url, { method: 'GET', rejectUnauthorized: this.options.rejectUnauthorized ?? false, timeout: timeoutMs }, (res) => {
        const chunks: Buffer[] = [];
        res.on('data', (c: Buffer) => chunks.push(c));
        res.on('end', () => {
          const body = Buffer.concat(chunks).toString('utf8');
          if (res.statusCode === 200) resolve(body);
          else reject(new TrueNasError(`Download failed (${res.statusCode}): ${body.slice(0, 200)}`, { errname: 'EDOWNLOAD' }));
        });
      });
      req.on('timeout', () => req.destroy(new Error('Download timed out')));
      req.on('error', (err) => reject(new TrueNasConnectionError(`Download failed: ${err.message}`)));
      req.end();
    });
  }

  /**
   * Streams `body` to `POST /_upload` as the input of a pipe job such as `filesystem.put`, and resolves with
   * the job id once TrueNAS has received everything (the job itself may still be running; wait for it with
   * `waitForJob`). The body is never buffered: it is sent as a chunked multipart request with the `data`
   * part first, as the middleware requires. Authenticates with the API key (`Authorization: Bearer`) or a
   * one-time token, and never over plain HTTP to anything but loopback.
   */
  async uploadStream(opts: UploadOptions): Promise<number> {
    assertSecureTransport(this.apiUrl);
    const authorization = await this.httpAuthorization();
    const url = this.httpUrl('/_upload');
    const doRequest = url.protocol === 'https:' ? httpsRequest : httpRequest;
    const boundary = `----apexos${randomBytes(12).toString('hex')}`;
    const preamble = Buffer.from(
      `--${boundary}\r\nContent-Disposition: form-data; name="data"\r\nContent-Type: application/json\r\n\r\n` +
        `${JSON.stringify({ method: opts.method, params: opts.params })}\r\n` +
        `--${boundary}\r\nContent-Disposition: form-data; name="file"; filename="${(opts.filename ?? 'upload').replace(/["\\\r\n]/g, '_')}"\r\n` +
        `Content-Type: application/octet-stream\r\n\r\n`,
    );
    const epilogue = Buffer.from(`\r\n--${boundary}--\r\n`);
    const body = opts.body;

    return new Promise<number>((resolve, reject) => {
      let settled = false;
      const fail = (err: Error) => {
        if (settled) return;
        settled = true;
        req.destroy();
        reject(err);
      };
      const req = doRequest(
        url,
        {
          method: 'POST',
          rejectUnauthorized: this.options.rejectUnauthorized ?? false,
          timeout: opts.idleTimeoutMs ?? 600_000,
          headers: { authorization, 'content-type': `multipart/form-data; boundary=${boundary}`, 'transfer-encoding': 'chunked' },
        },
        (res) => {
          const chunks: Buffer[] = [];
          let size = 0;
          res.on('data', (c: Buffer) => {
            if (size < 65_536) chunks.push(c);
            size += c.length;
          });
          res.on('error', (err) => fail(new TrueNasConnectionError(`Upload failed: ${err.message}`)));
          res.on('end', () => {
            const text = Buffer.concat(chunks).toString('utf8');
            if (res.statusCode !== 200) {
              fail(new TrueNasError(`Upload refused by TrueNAS (${res.statusCode}): ${text.slice(0, 200)}`, { errname: 'EUPLOAD', code: res.statusCode }));
              return;
            }
            const jobId = (() => {
              try {
                return (JSON.parse(text) as { job_id?: unknown }).job_id;
              } catch {
                return undefined;
              }
            })();
            if (typeof jobId !== 'number') {
              fail(new TrueNasError('TrueNAS did not start the upload job', { errname: 'EUPLOAD' }));
              return;
            }
            settled = true;
            resolve(jobId);
          });
        },
      );
      req.on('timeout', () => fail(new TrueNasConnectionError('Upload timed out')));
      req.on('error', (err) => fail(new TrueNasConnectionError(`Upload failed: ${err.message}`)));

      void (async () => {
        req.write(preamble);
        for await (const chunk of body) {
          if (settled) return;
          if (!req.write(chunk)) {
            await new Promise<void>((done) => {
              const finish = () => {
                req.off('drain', finish);
                req.off('close', finish);
                done();
              };
              req.on('drain', finish);
              req.on('close', finish);
            });
          }
        }
        if (!settled) req.end(epilogue);
      })().catch((err: Error) => fail(err));
    });
  }

  /**
   * Opens a `/_download/<job>?auth_token=…` URL (from `core.download`) and resolves with the response
   * stream once TrueNAS answers 200. TrueNAS binds the token to this host's address and gives a 60 s
   * window, so call this right after `core.download`. The caller consumes (or destroys) the stream.
   */
  downloadStream(path: string, opts: { idleTimeoutMs?: number } = {}): Promise<IncomingMessage> {
    assertSecureTransport(this.apiUrl);
    const url = this.httpUrl(path);
    const doRequest = url.protocol === 'https:' ? httpsRequest : httpRequest;
    return new Promise((resolve, reject) => {
      const req = doRequest(url, { method: 'GET', rejectUnauthorized: this.options.rejectUnauthorized ?? false, timeout: opts.idleTimeoutMs ?? 600_000 }, (res) => {
        if (res.statusCode === 200) {
          resolve(res);
          return;
        }
        const chunks: Buffer[] = [];
        res.on('data', (c: Buffer) => chunks.push(c));
        res.on('end', () => {
          const text = Buffer.concat(chunks).toString('utf8').slice(0, 200);
          reject(new TrueNasError(`Download failed (${res.statusCode})${text ? `: ${text}` : ''}`, { errname: 'EDOWNLOAD', code: res.statusCode }));
        });
      });
      req.on('timeout', () => req.destroy(new Error('Download timed out')));
      req.on('error', (err) => reject(new TrueNasConnectionError(`Download failed: ${err.message}`)));
      req.end();
    });
  }

  /** An HTTP(S) URL on the middleware host, over the same transport as the websocket. */
  private httpUrl(path: string): URL {
    const ws = new URL(this.apiUrl);
    return new URL(path, `${ws.protocol === 'wss:' ? 'https:' : 'http:'}//${ws.host}`);
  }

  /** `Authorization` header for the middleware's HTTP endpoints. */
  private async httpAuthorization(): Promise<string> {
    const { auth } = this.options;
    if (auth.type === 'apiKey') return `Bearer ${auth.apiKey}`;
    // Password sessions get a short-lived, single-use token instead of resending the password.
    const token = await this.call<string>('auth.generate_token', [300, {}, true, true]);
    return `Token ${token}`;
  }

  /** Subscribe to a middleware event (e.g. `alert.list`, `app.query`). Returns an unsubscribe function. */
  async subscribe<T = unknown>(event: string, handler: (update: CollectionUpdate<T>) => void): Promise<() => void> {
    let handlers = this.subscriptions.get(event);
    const isNew = !handlers;
    if (!handlers) {
      handlers = new Set();
      this.subscriptions.set(event, handlers);
    }
    handlers.add(handler as (update: CollectionUpdate) => void);
    if (isNew && this.ready) await this.send('core.subscribe', [event]);
    return () => {
      handlers.delete(handler as (update: CollectionUpdate) => void);
    };
  }

  private async open(): Promise<void> {
    if (this.options.resolveUrl) {
      this.apiUrl = await this.options.resolveUrl(this.apiUrl).catch(() => this.apiUrl);
    }
    if (this.closedByUser) throw new TrueNasConnectionError('Connection closed');
    assertSecureTransport(this.apiUrl);
    const ws = new WebSocket(this.apiUrl, {
      rejectUnauthorized: this.options.rejectUnauthorized ?? false,
      handshakeTimeout: 10_000,
    });
    this.ws = ws;

    await new Promise<void>((resolve, reject) => {
      const onError = (err: Error) => {
        ws.off('open', onOpen);
        reject(new TrueNasConnectionError(`Cannot connect to TrueNAS at ${this.apiUrl}: ${err.message}`));
      };
      const onOpen = () => {
        ws.off('error', onError);
        resolve();
      };
      ws.once('error', onError);
      ws.once('open', onOpen);
    });

    ws.on('message', (data) => this.handleMessage(data.toString()));
    ws.on('error', (err) => this.emit('socket_error', err));
    ws.on('close', () => this.handleClose(ws));

    try {
      await this.authenticate();
      if (this.options.reconnect !== false) {
        const boot = await this.send<string>('system.boot_id').catch((err: unknown) => {
          // Retry transport failures within each job's recovery window.
          if (!(err instanceof TrueNasError) || err instanceof TrueNasConnectionError || err.errname === 'ETIMEDOUT') throw err;
          return undefined;
        });
        if (this.bootId && boot !== this.bootId) this.failJobs('TrueNAS restarted or its boot ID could not be verified');
        if (boot) this.bootId = boot;
      }
      await this.send('core.subscribe', ['core.get_jobs']);
      for (const event of this.subscriptions.keys()) await this.send('core.subscribe', [event]);
    } catch (err) {
      ws.close();
      throw err;
    }

    this.ready = true;
    for (const [id, watch] of this.jobWatches) void this.refreshJob(id, watch);
    const pingInterval = this.options.pingIntervalMs ?? 30_000;
    if (pingInterval > 0) {
      this.pingTimer = setInterval(() => {
        this.send('core.ping').catch(() => {
          if (this.ws === ws) ws.terminate();
        });
      }, pingInterval);
      this.pingTimer.unref();
    }
    this.emit('connected');
  }

  private async authenticate(): Promise<void> {
    const { auth } = this.options;
    if (auth.type === 'apiKey') {
      const ok = await this.send<boolean>('auth.login_with_api_key', [auth.apiKey]);
      if (!ok) throw new TrueNasError('TrueNAS rejected the API key (it may have been revoked or deleted)', { errname: 'EACCES' });
      return;
    }
    const res = await this.send<{ response_type: string }>('auth.login_ex', [
      { mechanism: 'PASSWORD_PLAIN', username: auth.username, password: auth.password },
    ]);
    if (res?.response_type === 'OTP_REQUIRED') {
      throw new TrueNasError('This TrueNAS account uses two-factor authentication; create an API key instead', { errname: 'EOTP' });
    }
    if (res?.response_type !== 'SUCCESS') {
      throw new TrueNasError('TrueNAS rejected the username or password', { errname: 'EACCES' });
    }
  }

  private send<T>(method: string, params: unknown[] = []): Promise<T> {
    const ws = this.ws;
    if (!ws || ws.readyState !== WebSocket.OPEN) {
      return Promise.reject(new TrueNasConnectionError('Not connected to TrueNAS'));
    }
    const id = this.nextId++;
    return new Promise<T>((resolve, reject) => {
      const call: PendingCall = { method, resolve: resolve as (v: unknown) => void, reject };
      const timeout = this.options.callTimeoutMs ?? 60_000;
      if (timeout > 0) {
        call.timer = setTimeout(() => {
          this.pending.delete(id);
          reject(new TrueNasError(`TrueNAS call ${method} timed out`, { errname: 'ETIMEDOUT', method }));
        }, timeout);
      }
      this.pending.set(id, call);
      ws.send(JSON.stringify({ jsonrpc: '2.0', id, method, params }));
    });
  }

  private handleMessage(raw: string): void {
    let msg: any;
    try {
      msg = JSON.parse(raw);
    } catch {
      return;
    }

    if (msg.id !== undefined && msg.id !== null && this.pending.has(msg.id)) {
      const call = this.pending.get(msg.id)!;
      this.pending.delete(msg.id);
      clearTimeout(call.timer);
      if (msg.error) {
        const data = msg.error.data ?? {};
        call.reject(
          new TrueNasError(data.reason ?? msg.error.message ?? 'TrueNAS error', {
            code: msg.error.code,
            errname: data.errname,
            reason: data.reason,
            extra: data.extra,
            method: call.method,
          }),
        );
      } else {
        call.resolve(msg.result);
      }
      return;
    }

    if (msg.method === 'collection_update' && msg.params) {
      const update = msg.params as CollectionUpdate;
      if (update.collection === 'core.get_jobs') {
        if (update.msg === 'removed') {
          this.recentJobs.delete(Number(update.id));
          this.failJob(Number(update.id), 'TrueNAS removed this job');
        } else if (update.fields) this.handleJob({ id: update.id, ...(update.fields as object) } as Job);
      }
      this.emit('collection_update', update);
      for (const handler of this.subscriptions.get(update.collection) ?? []) handler(update);
    }
  }

  private handleJob(job: Job): void {
    const watch = this.jobWatches.get(job.id);
    const last = watch?.last;
    // Middleware can restart and reuse job numbers even without a full reboot.
    const expectedMethod = watch?.expectedMethod ?? last?.method;
    const differentMethod = expectedMethod && job.method && expectedMethod !== job.method;
    const differentStart = last?.time_started != null && job.time_started != null && JSON.stringify(last.time_started) !== JSON.stringify(job.time_started);
    if (differentMethod || differentStart) {
      this.failJob(job.id, 'TrueNAS reused this job number');
      return;
    }
    const merged = { ...last, ...this.recentJobs.get(job.id), ...job } as Job;
    this.recentJobs.set(job.id, merged);
    if (this.recentJobs.size > RECENT_JOB_LIMIT) {
      const oldest = this.recentJobs.keys().next().value;
      if (oldest !== undefined) this.recentJobs.delete(oldest);
    }
    this.emit('job', merged);

    if (!watch) return;
    clearTimeout(watch.recoveryTimer);
    watch.recoveryTimer = undefined;
    watch.last = merged;
    if (FINAL_JOB_STATES.has(merged.state)) {
      this.jobWatches.delete(job.id);
      for (const w of watch.waiters) w.resolve(merged);
    } else {
      for (const w of watch.waiters) w.onProgress?.(merged);
    }
  }

  private rejectPending(): void {
    for (const [id, call] of this.pending) {
      clearTimeout(call.timer);
      call.reject(new TrueNasConnectionError(`Connection to TrueNAS closed during ${call.method}`));
      this.pending.delete(id);
    }
  }

  private handleClose(ws: WebSocket): void {
    if (this.ws !== ws) return;
    const wasReady = this.ready;
    this.ready = false;
    this.ws = undefined;
    clearInterval(this.pingTimer);
    this.rejectPending();
    this.recentJobs.clear();
    if (this.closedByUser || this.options.reconnect === false) {
      this.failJobs('The connection to TrueNAS was lost');
    } else {
      for (const [id, watch] of this.jobWatches) {
        watch.recoveryTimer ??= setTimeout(() => this.failJob(id, 'Could not reconnect to TrueNAS in time'), this.options.jobRecoveryTimeoutMs ?? 120_000);
        watch.recoveryTimer.unref();
      }
    }
    if (wasReady) this.emit('disconnected');
    if (!this.closedByUser && wasReady && this.options.reconnect !== false) this.scheduleReconnect(1_000);
  }

  private scheduleReconnect(delayMs: number): void {
    if (this.closedByUser) return;
    clearTimeout(this.reconnectTimer);
    this.emit('reconnecting', delayMs);
    this.reconnectTimer = setTimeout(() => {
      this.connect().catch(() => this.scheduleReconnect(Math.min(delayMs * 2, 30_000)));
    }, delayMs);
    this.reconnectTimer.unref();
  }
}

const LOOPBACK_HOSTS = new Set(['localhost', '127.0.0.1', '::1', '[::1]']);

/**
 * TrueNAS revokes an API key the first time it is presented over plain HTTP/WS from a
 * non-loopback address, so refuse to even try.
 */
export function assertSecureTransport(url: string): void {
  const parsed = new URL(url);
  if (parsed.protocol === 'ws:' && !LOOPBACK_HOSTS.has(parsed.hostname)) {
    throw new TrueNasConnectionError(
      `Refusing to connect to ${parsed.host} without TLS: TrueNAS revokes API keys used over plain ws://. Use wss:// instead.`,
    );
  }
}
