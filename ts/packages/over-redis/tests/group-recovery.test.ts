import { describe, it, expect } from 'vitest';
import net from 'node:net';
import IORedis from 'ioredis';
import { z } from 'zod';
import { defineContract, defineMethod, type Logger } from '@clamator/protocol';
import { RedisRpcServer, RedisRpcClient } from '../src/index.js';

const REDIS_URL = process.env.REDIS_URL;
const c = defineContract('arith', {
  add: defineMethod({
    params: z.object({ a: z.number(), b: z.number() }),
    result: z.object({ sum: z.number() }),
  }),
});
const handlers = { add: async ({ a, b }: { a: number; b: number }) => ({ sum: a + b }) };

interface Rec { level: 'error' | 'warn' | 'info'; msg: string; err: unknown }
function recorder() {
  const records: Rec[] = [];
  const logger: Logger = {
    error: (msg, err) => { records.push({ level: 'error', msg, err }); },
    warn: (msg, err) => { records.push({ level: 'warn', msg, err }); },
    info: (msg, err) => { records.push({ level: 'info', msg, err }); },
  };
  return { records, logger };
}
const sleep = (ms: number) => new Promise(r => setTimeout(r, ms));

/** TCP proxy in front of Redis that can be switched off and on. */
class Proxy {
  port = 0;
  private server: net.Server | null = null;
  private socks = new Set<net.Socket>();
  constructor(private host: string, private target: number) {}
  async up(): Promise<void> {
    this.server = net.createServer(cs => {
      const us = net.connect(this.target, this.host);
      for (const s of [cs, us]) { this.socks.add(s); s.on('error', () => s.destroy()); s.on('close', () => { this.socks.delete(s); (s === cs ? us : cs).destroy(); }); }
      cs.pipe(us); us.pipe(cs);
    });
    await new Promise<void>(r => this.server!.listen(this.port, '127.0.0.1', r));
    this.port = (this.server.address() as net.AddressInfo).port;
  }
  async down(): Promise<void> {
    const s = this.server; this.server = null;
    for (const k of this.socks) k.destroy();
    if (s) await new Promise<void>(r => s.close(() => r()));
  }
}

describe.skipIf(!REDIS_URL)('consumer group recovery', () => {
  it('remakes the group when the stream is deleted, with one warning', async () => {
    const prefix = `clam-test-${Math.random().toString(36).slice(2, 8)}`;
    const { records, logger } = recorder();
    const rs = new IORedis(REDIS_URL!), rc = new IORedis(REDIS_URL!), rd = new IORedis(REDIS_URL!);
    const server = new RedisRpcServer({ redis: rs, keyPrefix: prefix, logger });
    server.registerService(c, handlers);
    await server.start();
    const client = new RedisRpcClient({ redis: rc, keyPrefix: prefix, defaultTimeoutMs: 8000 });
    await client.start();
    try {
      expect(await client.call('arith', 'add', { a: 1, b: 2 })).toEqual({ sum: 3 });
      await rd.del(`${prefix}:cmds:arith`);
      await sleep(1500);
      const t0 = Date.now();
      expect(await client.call('arith', 'add', { a: 2, b: 3 })).toEqual({ sum: 5 });
      expect(Date.now() - t0).toBeLessThan(5000);
      await sleep(1500);
      const bad = records.filter(r => r.level !== 'info');
      expect(bad.map(r => r.msg)).toHaveLength(1);
      expect(bad[0].level).toBe('warn');
      expect(bad[0].msg).toContain('service=arith');
      expect(bad[0].msg).toContain('made again');
    } finally {
      await client.stop(); await server.stop();
      const keys = await rd.keys(`${prefix}:*`);
      if (keys.length) await rd.del(...keys);
      await rd.quit(); await rc.quit(); await rs.quit().catch(() => {});
    }
  }, 20_000);

  it('gives a bounded log while Redis is unreachable and recovers', async () => {
    const prefix = `clam-test-${Math.random().toString(36).slice(2, 8)}`;
    const { records, logger } = recorder();
    const u = new URL(REDIS_URL!);
    const proxy = new Proxy(u.hostname, Number(u.port));
    await proxy.up();
    const rs = new IORedis(`redis://127.0.0.1:${proxy.port}`, { maxRetriesPerRequest: 1 });
    rs.on('error', () => {});
    const rc = new IORedis(REDIS_URL!);
    const server = new RedisRpcServer({ redis: rs, keyPrefix: prefix, logger, consumerClaimIdleMs: 1000 });
    server.registerService(c, handlers);
    await server.start();
    const client = new RedisRpcClient({ redis: rc, keyPrefix: prefix, defaultTimeoutMs: 15000 });
    await client.start();
    try {
      expect(await client.call('arith', 'add', { a: 1, b: 1 })).toEqual({ sum: 2 });
      await proxy.down();
      await sleep(6000);
      const downBad = records.filter(r => r.level === 'error');
      expect(downBad.length).toBeGreaterThanOrEqual(1);
      expect(downBad.length).toBeLessThanOrEqual(4);
      expect(downBad.some(r => r.err !== undefined)).toBe(true);
      await proxy.up();
      expect(await client.call('arith', 'add', { a: 4, b: 4 })).toEqual({ sum: 8 });
      await sleep(1000);
      expect(records.some(r => r.level === 'info' && r.msg.includes('service=arith') && r.msg.includes('errors'))).toBe(true);
      expect(records.filter(r => r.level === 'error').length).toBeLessThanOrEqual(4);
    } finally {
      await client.stop(); await server.stop(); await proxy.down();
      const cl = new IORedis(REDIS_URL!);
      const keys = await cl.keys(`${prefix}:*`);
      if (keys.length) await cl.del(...keys);
      await cl.quit(); await rc.quit();
    }
  }, 40_000);

  it('ends promptly when stopped during a backoff', async () => {
    const prefix = `clam-test-${Math.random().toString(36).slice(2, 8)}`;
    const { logger } = recorder();
    const u = new URL(REDIS_URL!);
    const proxy = new Proxy(u.hostname, Number(u.port));
    await proxy.up();
    const rs = new IORedis(`redis://127.0.0.1:${proxy.port}`, { maxRetriesPerRequest: 1 });
    rs.on('error', () => {});
    const server = new RedisRpcServer({ redis: rs, keyPrefix: prefix, logger });
    server.registerService(c, handlers);
    await server.start();
    try {
      await proxy.down();
      await sleep(6000);
      const t0 = Date.now();
      await server.stop();
      expect(Date.now() - t0).toBeLessThan(1000);
    } finally {
      await proxy.down();
      rs.disconnect();
    }
  }, 30_000);
});

describe('NOGROUP on every read', () => {
  it('backs off instead of spinning', async () => {
    let creates = 0;
    const gone = async () => { await new Promise(r => setImmediate(r)); throw new Error('NOGROUP No such key or consumer group'); };
    const redis: any = {
      async xgroup() { creates += 1; return 'OK'; },
      xautoclaim: gone,
      async quit() {},
      duplicate() { return { on() {}, xreadgroup: gone, disconnect() {}, async quit() {} }; },
    };
    const { logger } = recorder();
    const server = new RedisRpcServer({ redis, keyPrefix: 'kp', logger });
    server.registerService(c, handlers);
    await server.start();
    const atStart = creates;
    await sleep(1500);
    await server.stop();
    expect(creates - atStart).toBeLessThanOrEqual(8);
  }, 10_000);
});
