import { describe, it, expect, afterEach } from 'vitest';
import IORedis from 'ioredis';
import { z } from 'zod';
import { defineContract, defineMethod, defineNotification, RpcError } from '@clamator/protocol';
import { RedisRpcServer, RedisRpcClient } from '../src/index.js';

const REDIS_URL = process.env.REDIS_URL;
const SECRET = 'sk-ant-SECRET-VALUE-123';

const vault = defineContract('vault', {
  store: defineMethod({
    params: z.object({ key: z.string(), n: z.number().optional() }),
    result: z.object({ ok: z.boolean() }),
  }),
  list: defineMethod({ params: z.object({ q: z.string() }), result: z.object({ q: z.string() }) }),
  fire: defineNotification({ params: z.object({ key: z.string() }) }),
});

async function entriesText(r: IORedis, stream: string): Promise<string> {
  return JSON.stringify(await r.xrange(stream, '-', '+'));
}

describe.skipIf(!REDIS_URL)('secret methods over redis', () => {
  let prefix: string;
  const redises: IORedis[] = [];
  const mk = () => { const r = new IORedis(REDIS_URL!); redises.push(r); return r; };

  afterEach(async () => {
    const r = new IORedis(REDIS_URL!);
    const keys = await r.keys(`${prefix}:*`);
    if (keys.length) await r.del(...keys);
    await r.quit();
    while (redises.length) await redises.pop()!.quit();
  });

  async function setup(secret: boolean, handlerThrows = false) {
    prefix = `clam-test-${Math.random().toString(36).slice(2, 8)}`;
    const server = new RedisRpcServer({ redis: mk(), keyPrefix: prefix, logger: { error() {}, warn() {} } });
    server.registerService(vault, {
      store: async ({ key }) => { if (handlerThrows) throw new Error(`boom ${key}`); return { ok: key.length > 0 }; },
      list: async ({ q }) => ({ q }),
      fire: async () => {},
    }, secret ? { secretMethods: ['store', 'fire'] } : {});
    await server.start();
    const client = new RedisRpcClient({ redis: mk(), keyPrefix: prefix, defaultTimeoutMs: 3000 });
    await client.start();
    const probe = mk();
    return { server, client, probe, stream: `${prefix}:cmds:vault` };
  }

  it('deletes the entry of a handled secret call, keeps others', async () => {
    const { server, client, probe, stream } = await setup(true);
    expect(await client.call('vault', 'store', { key: SECRET })).toEqual({ ok: true });
    await client.call('vault', 'list', { q: 'visible' });
    const text = await entriesText(probe, stream);
    expect(text).not.toContain(SECRET);
    expect(text).toContain('visible');
    expect(await probe.xlen(stream)).toBe(1);
    const pending = await probe.xpending(stream, `vault`) as unknown[];
    expect(pending[0]).toBe(0);
    await client.stop(); await server.stop();
  });

  it('deletes the entry when validation fails, and the reply echoes nothing', async () => {
    const { server, client, probe, stream } = await setup(true);
    let err: any;
    try { await client.call('vault', 'store', { key: SECRET, n: 'x' }); } catch (e) { err = e; }
    expect(err.code).toBe(-32602);
    expect(JSON.stringify(err.data)).not.toContain(SECRET);
    expect(await probe.xlen(stream)).toBe(0);
    await client.stop(); await server.stop();
  });

  it('deletes the entry when the handler throws', async () => {
    const { server, client, probe, stream } = await setup(true, true);
    await expect(client.call('vault', 'store', { key: SECRET })).rejects.toBeInstanceOf(RpcError);
    expect(await probe.xlen(stream)).toBe(0);
    await client.stop(); await server.stop();
  });

  it('deletes a secret notification entry', async () => {
    const { server, client, probe, stream } = await setup(true);
    await client.notify('vault', 'fire', { key: SECRET });
    await new Promise(r => setTimeout(r, 300));
    expect(await probe.xlen(stream)).toBe(0);
    await client.stop(); await server.stop();
  });

  it('without the option the value stays (control)', async () => {
    const { server, client, probe, stream } = await setup(false);
    await client.call('vault', 'store', { key: SECRET });
    expect(await entriesText(probe, stream)).toContain(SECRET);
    await client.stop(); await server.stop();
  });

  it('commandStreamMaxLen trims the command stream; off by default', async () => {
    prefix = `clam-test-${Math.random().toString(36).slice(2, 8)}`;
    const probe = mk();
    const stream = `${prefix}:cmds:vault`;
    const cap = new RedisRpcClient({ redis: mk(), keyPrefix: prefix, commandStreamMaxLen: 10 });
    await cap.start();
    for (let i = 0; i < 400; i++) await cap.notify('vault', 'fire', { key: `k${i}` });
    const capped = await probe.xlen(stream);
    expect(capped).toBeLessThan(150);
    await cap.stop();
    await probe.del(stream);
    const plain = new RedisRpcClient({ redis: mk(), keyPrefix: prefix });
    await plain.start();
    for (let i = 0; i < 400; i++) await plain.notify('vault', 'fire', { key: `k${i}` });
    expect(await probe.xlen(stream)).toBe(400);
    await plain.stop();
  });

  async function until(fn: () => Promise<boolean>, ms = 3000): Promise<boolean> {
    const end = Date.now() + ms;
    while (Date.now() < end) { if (await fn()) return true; await new Promise(r => setTimeout(r, 50)); }
    return fn();
  }
  const raw = (method: string, params: unknown) =>
    JSON.stringify({ jsonrpc: '2.0', method, params, id: 'raw-1' });

  it('deletes a command for a method that is not in the contract', async () => {
    const { server, client, probe, stream } = await setup(true);
    await probe.xadd(stream, '*', 'type', 'rpc', 'envelope', raw('vault.nope', { key: SECRET }), 'reply-to', `${prefix}:rp`);
    expect(await until(async () => (await probe.xlen(stream)) === 0)).toBe(true);
    await client.stop(); await server.stop();
  });

  it('keeps an unknown-method command on a service without secret methods (control)', async () => {
    const { server, client, probe, stream } = await setup(false);
    await probe.xadd(stream, '*', 'type', 'rpc', 'envelope', raw('vault.nope', { key: SECRET }), 'reply-to', `${prefix}:rp`);
    await new Promise(r => setTimeout(r, 500));
    expect(await entriesText(probe, stream)).toContain(SECRET);
    await client.stop(); await server.stop();
  });

  it('deletes entries with bad JSON, a non-envelope payload, or no envelope field', async () => {
    const { server, client, probe, stream } = await setup(true);
    await probe.xadd(stream, '*', 'type', 'rpc', 'envelope', `{not json ${SECRET}`);
    await probe.xadd(stream, '*', 'type', 'rpc', 'envelope', JSON.stringify({ key: SECRET }));
    await probe.xadd(stream, '*', 'type', 'rpc', 'other', SECRET);
    expect(await until(async () => (await probe.xlen(stream)) === 0)).toBe(true);
    await client.stop(); await server.stop();
  });

  it('still deletes the entry when the reply XADD fails', async () => {
    const { server, client, probe, stream } = await setup(true);
    await probe.set(`${prefix}:notastream`, 'x');
    await probe.xadd(stream, '*', 'type', 'rpc', 'envelope', raw('vault.store', { key: SECRET }), 'reply-to', `${prefix}:notastream`);
    expect(await until(async () => (await probe.xlen(stream)) === 0)).toBe(true);
    await client.stop(); await server.stop();
  });

  it('deletes a secret entry that was reclaimed from a crashed server', async () => {
    prefix = `clam-test-${Math.random().toString(36).slice(2, 8)}`;
    const quiet = { error() {}, warn() {} };
    const s1 = new RedisRpcServer({ redis: mk(), keyPrefix: prefix, instanceId: 'srv-die', consumerClaimIdleMs: 200, shutdownGraceMs: 0, logger: quiet });
    s1.registerService(vault, {
      store: async () => { await new Promise(() => {}); return { ok: true }; },
      list: async ({ q }) => ({ q }), fire: async () => {},
    }, { secretMethods: ['store'] });
    await s1.start();
    const client = new RedisRpcClient({ redis: mk(), keyPrefix: prefix, defaultTimeoutMs: 5000 });
    await client.start();
    const call = client.call('vault', 'store', { key: SECRET });
    await new Promise(r => setTimeout(r, 100));
    await s1.stop({ graceMs: 0 });
    const probe = mk();
    const stream = `${prefix}:cmds:vault`;
    expect(await probe.xlen(stream)).toBe(1);
    const s2 = new RedisRpcServer({ redis: mk(), keyPrefix: prefix, instanceId: 'srv-recover', consumerClaimIdleMs: 200, logger: quiet });
    s2.registerService(vault, {
      store: async () => ({ ok: true }), list: async ({ q }) => ({ q }), fire: async () => {},
    }, { secretMethods: ['store'] });
    await s2.start();
    expect(await call).toEqual({ ok: true });
    expect(await probe.xlen(stream)).toBe(0);
    await client.stop(); await s2.stop();
  }, 10_000);
});
