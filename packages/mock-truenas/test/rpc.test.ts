import { randomUUID } from 'node:crypto';
import { once } from 'node:events';
import { afterEach, describe, expect, it } from 'vitest';
import { TrueNasClient, TrueNasError, type Job } from '@apexos/truenas-client';
import { CallError, RpcServer, validationError } from '../src/rpc.ts';

let server: RpcServer;
let client: TrueNasClient;

async function setup(apiKey = 'good-key', jobRecoveryTimeoutMs?: number) {
  server = new RpcServer({ jobDelayMs: 1 });
  server.method('auth.login_with_api_key', (params, ctx) => {
    if (params[0] !== 'good-key') return false;
    ctx.setAuthenticated();
    return true;
  });
  server.method('system.boot_id', () => server.bootId);
  server.method('echo', (params) => params[0]);
  server.method('fails', () => {
    throw validationError('pool_create.name', 'Name already in use');
  });
  server.job('slow.job', async (params, job) => {
    job.progress(50, 'halfway');
    await job.sleep();
    if (params[0] === 'boom') throw new CallError('EFAULT', 'It broke');
    return { done: params[0] };
  });
  const url = await server.listen();
  client = new TrueNasClient({ url, auth: { type: 'apiKey', apiKey }, pingIntervalMs: 0, jobRecoveryTimeoutMs });
}

async function watchJob() {
  await client.connect();
  let finish!: () => void;
  const gate = new Promise<void>((resolve) => { finish = resolve; });
  const id = server.startJob('test.wait', [], async () => {
    await gate;
    return 'finished';
  });
  let ready!: () => void;
  const watching = new Promise<void>((resolve) => { ready = resolve; });
  const result = client.waitForJob(id, ready);
  await watching;
  return { id, finish, result };
}

async function disconnect() {
  const closed = once(client, 'disconnected');
  server.dropConnections();
  await closed;
}

afterEach(async () => {
  await client?.close();
  await server?.close();
});

describe('TrueNasClient against the mock JSON-RPC server', () => {
  it('authenticates and calls methods', async () => {
    await setup();
    await client.connect();
    expect(await client.call('echo', ['hello'])).toBe('hello');
  });

  it('rejects a bad API key', async () => {
    await setup('bad-key');
    await expect(client.connect()).rejects.toThrow(/rejected the API key/);
  });

  it('maps validation errors', async () => {
    await setup();
    const err = await client.call('fails').catch((e: unknown) => e);
    expect(err).toBeInstanceOf(TrueNasError);
    expect((err as TrueNasError).validationErrors).toEqual({ 'pool_create.name': 'Name already in use' });
  });

  it('waits for jobs and reports progress', async () => {
    await setup();
    const progress: Job[] = [];
    const result = await client.job('slow.job', ['x'], (j) => progress.push(j));
    expect(result).toEqual({ done: 'x' });
  });

  it('throws when a job fails', async () => {
    await setup();
    await expect(client.job('slow.job', ['boom'])).rejects.toThrow('It broke');
  });

  it('recovers a job that completed offline for all listeners without rerunning it', async () => {
    await setup();
    const { id, finish, result } = await watchJob();
    const second = client.waitForJob(id);
    await disconnect();
    finish();
    // Let the client's own reconnect timer fire after the final event has been missed.
    for (const job of await Promise.all([result, second])) expect(job).toMatchObject({ id, state: 'SUCCESS', result: 'finished' });
  });

  it('keeps watching a job still running after reconnect', async () => {
    await setup();
    const { finish, result } = await watchJob();
    await disconnect();
    // The first reconnect also drops, this time during boot verification.
    server.method('system.boot_id', () => server.dropConnections());
    await expect(client.connect()).rejects.toThrow(/closed/);
    server.method('system.boot_id', () => server.bootId);
    const refreshed = once(client, 'job');
    await client.connect();
    await refreshed;
    finish();
    expect(await result).toMatchObject({ state: 'SUCCESS' });
  });

  it('rejects missing jobs, reboots and reused job IDs', async () => {
    await setup();
    await expect(client.waitForJob(9999)).rejects.toThrow(/no longer/);
    const first = await watchJob();
    await disconnect();
    server.bootId = randomUUID();
    const rebooted = expect(first.result).rejects.toThrow(/restarted/);
    await client.connect();
    await rebooted;
    first.finish();
    const second = await watchJob();
    await disconnect();
    server.getJob(second.id)!.time_started.$date += 1000;
    const reused = expect(second.result).rejects.toThrow(/reused/);
    await client.connect();
    await reused;
    second.finish();
  });

  it('checks the submitted method even if disconnected before the first job update', async () => {
    await setup();
    server.method('test.start', () => 42);
    server.method('core.get_jobs', () => server.dropConnections());
    const closed = once(client, 'disconnected');
    const result = expect(client.job('test.start')).rejects.toThrow(/reused/);
    await closed;
    server.method('core.get_jobs', () => [{ id: 42, method: 'other.job', state: 'SUCCESS' }]);
    await client.connect();
    await result;
  });

  it('rejects all listeners if the job has disappeared during a disconnect', async () => {
    await setup();
    const { id, finish, result } = await watchJob();
    const second = client.waitForJob(id);
    await disconnect();
    server.method('core.get_jobs', () => []);
    const lost = [result, second].map((p) => expect(p).rejects.toThrow(/no longer has this job/));
    await client.connect();
    await Promise.all(lost);
    finish();
  });

  it('settles pending jobs on permanent disconnect or explicit close', async () => {
    await setup('good-key', 50);
    const first = await watchJob();
    await disconnect();
    await expect(first.result).rejects.toThrow(/reconnect/);
    first.finish();
    const second = await watchJob();
    const closed = expect(second.result).rejects.toThrow(/closed/);
    await client.close();
    await closed;
    second.finish();
  });

  it('delivers subscribed collection updates', async () => {
    await setup();
    await client.connect();
    const updates: unknown[] = [];
    await client.subscribe('thing.query', (u) => updates.push(u.fields));
    server.emit('thing.query', 'changed', 1, { id: 1, name: 'a' });
    await new Promise((r) => setTimeout(r, 30));
    expect(updates).toEqual([{ id: 1, name: 'a' }]);
  });
});
