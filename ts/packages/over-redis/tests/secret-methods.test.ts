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
});
