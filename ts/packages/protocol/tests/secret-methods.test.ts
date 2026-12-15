import { describe, it, expect } from 'vitest';
import { z } from 'zod';
import { RpcServerCore } from '../src/server-core.js';
import { defineContract, defineMethod, defineNotification } from '../src/contract.js';
import { RpcError } from '../src/error.js';
import type { Logger } from '../src/logger.js';
import type { Transport, Dispatcher } from '../src/transport.js';
import { EnvelopeKind } from '../src/envelope.js';

const SECRET = 'sk-ant-SECRET-VALUE-123';

function recordingLogger() {
  const records: { msg: string; err: unknown; fields: unknown }[] = [];
  const logger: Logger = {
    error: (msg, err, fields) => { records.push({ msg, err, fields }); },
    warn: (msg, err, fields) => { records.push({ msg, err, fields }); },
  };
  return { records, logger };
}

function fakeTransport() {
  const dispatchers = new Map<string, Dispatcher>();
  const secrets = new Map<string, ReadonlySet<string> | undefined>();
  const known = new Map<string, ReadonlySet<string> | undefined>();
  const transport: Transport = {
    async registerService(name, dispatch, opts) {
      dispatchers.set(name, dispatch);
      secrets.set(name, opts?.secretMethods);
      known.set(name, opts?.knownMethods);
    },
    async send() { throw new Error('unused'); },
    async notify() {},
    async start() {},
    async stop() {},
  };
  return { transport, dispatchers, secrets, known };
}

const keys = defineContract('keys', {
  add: defineMethod({
    params: z.object({ apiKey: z.enum(['a', 'b']), n: z.number() }),
    result: z.object({ ok: z.boolean() }),
  }),
  list: defineMethod({ params: z.object({}), result: z.object({ ok: z.boolean() }) }),
  fire: defineNotification({ params: z.object({ apiKey: z.string() }) }),
});

function req(method: string, params: unknown) {
  return {
    kind: EnvelopeKind.Request as const,
    service: 'keys', method, fullMethod: `keys.${method}`, params, id: 'i1', raw: {},
  } as any;
}

describe('secret methods', () => {
  it('passes the secret method set to the transport only when non-empty', async () => {
    const a = fakeTransport();
    const s1 = new RpcServerCore(a.transport);
    s1.registerService(keys, { add: async () => ({ ok: true }), list: async () => ({ ok: true }), fire: async () => {} },
      { secretMethods: ['add', 'fire'] });
    await s1.start();
    expect([...a.secrets.get('keys')!].sort()).toEqual(['add', 'fire']);
    expect([...a.known.get('keys')!].sort()).toEqual(['add', 'fire', 'list']);

    const b = fakeTransport();
    const s2 = new RpcServerCore(b.transport);
    s2.registerService(keys, { add: async () => ({ ok: true }), list: async () => ({ ok: true }), fire: async () => {} });
    await s2.start();
    expect(b.secrets.get('keys')).toBeUndefined();
  });

  it('rejects a secret method that is not in the contract', () => {
    const { transport } = fakeTransport();
    const s = new RpcServerCore(transport);
    expect(() => s.registerService(keys, { add: async () => ({ ok: true }), list: async () => ({ ok: true }), fire: async () => {} },
      { secretMethods: ['nope' as any] })).toThrow(/nope/);
  });

  it('params validation error of a secret method echoes no input, in reply or log', async () => {
    const { records, logger } = recordingLogger();
    const { transport, dispatchers } = fakeTransport();
    const s = new RpcServerCore(transport, logger);
    s.registerService(keys, { add: async () => ({ ok: true }), list: async () => ({ ok: true }), fire: async () => {} },
      { secretMethods: ['add'] });
    await s.start();
    const reply = await dispatchers.get('keys')!(req('add', { apiKey: SECRET, n: 'x' }));
    expect((reply as any).error.code).toBe(-32602);
    expect(JSON.stringify(reply)).not.toContain(SECRET);
    expect(records).toHaveLength(1);
    expect(JSON.stringify(records, (_k, v) => (v instanceof Error ? { m: v.message, s: v.stack } : v))).not.toContain(SECRET);
    // still tells the caller which parameter is wrong
    expect(JSON.stringify((reply as any).error.data)).toContain('n');
  });

  it('non-secret methods keep the old error data', async () => {
    const { transport, dispatchers } = fakeTransport();
    const s = new RpcServerCore(transport);
    s.registerService(keys, { add: async () => ({ ok: true }), list: async () => ({ ok: true }), fire: async () => {} },
      { secretMethods: ['fire'] });
    await s.start();
    const reply = await dispatchers.get('keys')!(req('add', { apiKey: SECRET, n: 1 }));
    expect(JSON.stringify(reply)).toContain(SECRET);
  });

  it('handler exception and result validation of a secret method echo nothing', async () => {
    const { records, logger } = recordingLogger();
    const { transport, dispatchers } = fakeTransport();
    const s = new RpcServerCore(transport, logger);
    let mode: 'throw' | 'badresult' | 'rpcerror' = 'throw';
    s.registerService(keys, {
      add: async () => {
        if (mode === 'throw') throw new Error(`bad key ${SECRET}`);
        if (mode === 'rpcerror') throw new RpcError(-32001, 'denied', { why: 'x' });
        return { ok: SECRET as any };
      },
      list: async () => ({ ok: true }), fire: async () => {},
    }, { secretMethods: ['add'] });
    await s.start();
    const r1 = await dispatchers.get('keys')!(req('add', { apiKey: 'a', n: 1 }));
    expect((r1 as any).error.code).toBe(-32603);
    mode = 'badresult';
    const r2 = await dispatchers.get('keys')!(req('add', { apiKey: 'a', n: 1 }));
    expect((r2 as any).error.code).toBe(-32603);
    mode = 'rpcerror';
    const r3 = await dispatchers.get('keys')!(req('add', { apiKey: 'a', n: 1 }));
    expect((r3 as any).error).toMatchObject({ code: -32001, message: 'denied', data: { why: 'x' } });
    expect(JSON.stringify([r1, r2])).not.toContain(SECRET);
    expect(records.length).toBeGreaterThanOrEqual(2);
    expect(JSON.stringify(records, (_k, v) => (v instanceof Error ? { m: v.message, s: v.stack } : v))).not.toContain(SECRET);
  });
});
