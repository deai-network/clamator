import { randomUUID } from 'node:crypto';
import IORedis, { type Redis } from 'ioredis';
import {
  parseEnvelope, EnvelopeKind, ClamatorTransportError, consoleLogger,
  type Transport, type Dispatcher, type SendOptions, type Logger, type RegisterServiceOptions,
} from '@clamator/protocol';
import { ErrorRun } from './error-run.js';
import { commandStream, consumerGroupName, consumerName } from './keys.js';

export interface ServerTransportOptions {
  /** Existing ioredis instance. Mutually exclusive with `redisUrl`. */
  redis?: Redis;
  /** Redis URL. If neither `redis` nor `redisUrl` is provided, falls back to `process.env.REDIS_URL` then `redis://localhost:6379`. */
  redisUrl?: string;
  keyPrefix: string;
  instanceId?: string;
  consumerClaimIdleMs?: number;
  replyStreamMaxLen?: number;
  shutdownGraceMs?: number;
  logger?: Logger;
}

export class ServerRedisTransport implements Transport {
  readonly instanceId: string;
  private dispatchers = new Map<string, Dispatcher>();
  private secretMethods = new Map<string, ReadonlySet<string>>();
  private knownMethods = new Map<string, ReadonlySet<string>>();
  private state: 'idle' | 'started' | 'stopped' = 'idle';
  private loops: Promise<void>[] = [];
  private abort = false;
  private reclaimWakers: Set<() => void> = new Set();
  // Dedicated connection per service for the blocking XREADGROUP call so that
  // xadd (reply), xack, and xautoclaim on the main connection are never
  // queued behind the blocking read.
  private blockingConns: Redis[] = [];

  private readonly redis: Redis;
  private readonly ownsRedis: boolean;
  private readonly keyPrefix: string;
  private readonly replyStreamMaxLen: number;
  private readonly consumerClaimIdleMs: number;
  private readonly shutdownGraceMs: number;
  private readonly logger: Logger;

  constructor(opts: ServerTransportOptions) {
    if (opts.redis && opts.redisUrl)
      throw new ClamatorTransportError('provide either `redis` or `redisUrl`, not both');
    if (opts.redis) {
      this.redis = opts.redis;
      this.ownsRedis = false;
    } else {
      const url = opts.redisUrl ?? process.env.REDIS_URL ?? 'redis://localhost:6379';
      this.redis = new IORedis(url);
      this.ownsRedis = true;
    }
    this.keyPrefix = opts.keyPrefix;
    this.instanceId = opts.instanceId ?? randomUUID();
    this.replyStreamMaxLen = opts.replyStreamMaxLen ?? 1024;
    this.consumerClaimIdleMs = opts.consumerClaimIdleMs ?? 60_000;
    this.shutdownGraceMs = opts.shutdownGraceMs ?? 5_000;
    this.logger = opts.logger ?? consoleLogger;
  }

  async registerService(name: string, dispatch: Dispatcher, opts: RegisterServiceOptions = {}): Promise<void> {
    this.dispatchers.set(name, dispatch);
    if (opts.secretMethods && opts.secretMethods.size > 0) {
      this.secretMethods.set(name, opts.secretMethods);
      this.knownMethods.set(name, new Set([...(opts.knownMethods ?? []), ...opts.secretMethods]));
    } else {
      this.secretMethods.delete(name);
      this.knownMethods.delete(name);
    }
  }

  async send(): Promise<Record<string, unknown>> {
    throw new Error('server transport cannot send requests');
  }

  async notify(): Promise<void> {
    throw new Error('server transport cannot send notifications');
  }

  async start(): Promise<void> {
    if (this.state === 'stopped') throw new ClamatorTransportError('transport has been stopped');
    if (this.state === 'started') return;
    this.state = 'started';
    this.abort = false;
    for (const service of this.dispatchers.keys()) {
      const stream = commandStream(this.keyPrefix, service);
      const group = consumerGroupName(service);
      await this.makeGroup(stream, group);
      // Dedicated connection for blocking XREADGROUP so the main connection
      // stays free for non-blocking operations (xadd, xack, xautoclaim).
      const blockingRedis = this.redis.duplicate();
      // Connection errors reach the loop through the rejected commands; without a listener
      // ioredis would also print each one itself.
      blockingRedis.on('error', () => {});
      this.blockingConns.push(blockingRedis);
      this.loops.push(this.runConsumerLoop(service, blockingRedis));
      this.loops.push(this.runReclaimLoop(service));
    }
  }

  private async makeGroup(stream: string, group: string): Promise<void> {
    try {
      await this.redis.xgroup('CREATE', stream, group, '$', 'MKSTREAM');
    } catch (e) {
      const msg = (e as Error).message;
      if (!msg.includes('BUSYGROUP')) throw e;
    }
  }

  /** The stream or group is gone (Redis lost its data): make them again. */
  private async remakeGroup(service: string, stream: string, group: string): Promise<void> {
    await this.makeGroup(stream, group);
    this.logger.warn(
      `redis consumer group was missing and was made again: service=${service} stream=${stream} group=${group}`,
      undefined,
      { service },
    );
  }

  async stop(): Promise<void> {
    if (this.state !== 'started') { this.state = 'stopped'; return; }
    this.abort = true;
    // Wake up any sleeping reclaim loops so they can check abort and exit promptly.
    for (const wake of this.reclaimWakers) wake();
    this.reclaimWakers.clear();
    // Disconnect blocking connections to unblock XREADGROUP immediately.
    for (const conn of this.blockingConns) {
      try { conn.disconnect(); } catch { /* ignore */ }
    }
    const grace = this.shutdownGraceMs;
    await Promise.race([
      Promise.allSettled(this.loops),
      new Promise(r => setTimeout(r, grace)),
    ]);
    // Clean up dedicated blocking connections.
    for (const conn of this.blockingConns) {
      try { await conn.quit(); } catch { /* best effort */ }
    }
    this.blockingConns = [];
    if (this.ownsRedis) {
      try { await this.redis.quit(); } catch { /* best effort */ }
    }
    this.state = 'stopped';
  }

  private async runConsumerLoop(service: string, blockingRedis: Redis): Promise<void> {
    const stream = commandStream(this.keyPrefix, service);
    const group = consumerGroupName(service);
    const consumer = consumerName(service, this.instanceId);
    const run = new ErrorRun(this.logger, 'consumer', service);
    while (!this.abort) {
      try {
        const result = await blockingRedis.xreadgroup(
          'GROUP', group, consumer, 'COUNT', 16, 'BLOCK', 1000,
          'STREAMS', stream, '>',
        );
        run.ok();
        if (!result) continue;
        for (const [, entries] of result as [string, [string, string[]][]][]) {
          for (const [entryId, fields] of entries) {
            await this.handleEntry(service, stream, group, entryId, fields);
          }
        }
      } catch (err) {
        if (this.abort) return;
        try {
          if (String((err as Error)?.message).includes('NOGROUP')) {
            await this.remakeGroup(service, stream, group);
            // A group lost on every read must not spin: it counts as an error.
            await this.interruptibleSleep(run.counted());
            continue;
          }
        } catch (e2) {
          if (this.abort) return;
          err = e2;
        }
        await this.interruptibleSleep(run.failed(err));
      }
    }
  }

  private interruptibleSleep(ms: number): Promise<void> {
    return new Promise<void>(resolve => {
      const timer = setTimeout(() => { this.reclaimWakers.delete(wake); resolve(); }, ms);
      const wake = () => { clearTimeout(timer); this.reclaimWakers.delete(wake); resolve(); };
      this.reclaimWakers.add(wake);
    });
  }

  private async runReclaimLoop(service: string): Promise<void> {
    const stream = commandStream(this.keyPrefix, service);
    const group = consumerGroupName(service);
    const consumer = consumerName(service, this.instanceId);
    const idleThreshold = this.consumerClaimIdleMs;
    const run = new ErrorRun(this.logger, 'reclaim', service);
    while (!this.abort) {
      try {
        await this.interruptibleSleep(Math.max(1000, idleThreshold / 4));
        if (this.abort) return;
        const claimed = await this.redis.xautoclaim(
          stream, group, consumer, idleThreshold, '0', 'COUNT', 32,
        ) as [string, [string, string[]][], string[]];
        run.ok();
        const entries = claimed[1];
        if (!entries || entries.length === 0) continue;
        for (const [entryId, fields] of entries) {
          await this.handleEntry(service, stream, group, entryId, fields);
        }
      } catch (err) {
        if (this.abort) return;
        try {
          if (String((err as Error)?.message).includes('NOGROUP')) {
            await this.remakeGroup(service, stream, group);
            // A group lost on every read must not spin: it counts as an error.
            await this.interruptibleSleep(run.counted());
            continue;
          }
        } catch (e2) {
          if (this.abort) return;
          err = e2;
        }
        await this.interruptibleSleep(run.failed(err));
      }
    }
  }

  /** XACK the entry; for secret entries also XDEL it, atomically, so the params do not stay in the stream. */
  private async finishEntry(stream: string, group: string, entryId: string, secret: boolean): Promise<void> {
    if (secret) await this.redis.multi().xack(stream, group, entryId).xdel(stream, entryId).exec();
    else await this.redis.xack(stream, group, entryId);
  }

  private async handleEntry(
    service: string, stream: string, group: string,
    entryId: string, fields: string[],
  ): Promise<void> {
    const secrets = this.secretMethods.get(service);
    // An entry that cannot be classified (no envelope, not JSON, not an envelope) is dropped;
    // on a service with secret methods it is deleted too, since it may hold one.
    const unclassified = secrets !== undefined;
    const envIdx = fields.indexOf('envelope');
    if (envIdx < 0) {
      await this.finishEntry(stream, group, entryId, unclassified);
      return;
    }
    const replyToIdx = fields.indexOf('reply-to');
    const replyTo = replyToIdx >= 0 ? fields[replyToIdx + 1] : null;
    let envObj: Record<string, unknown>;
    try { envObj = JSON.parse(fields[envIdx + 1] ?? '') as Record<string, unknown>; }
    catch (err) {
      // Log without the error: a JSON syntax error message can quote the payload.
      this.logger.warn(
        `redis poison envelope: service=${service} entry=${entryId}`,
        unclassified ? undefined : err,
        { service, entryId },
      );
      await this.finishEntry(stream, group, entryId, unclassified);
      return;
    }
    let parsed;
    try { parsed = parseEnvelope(envObj); }
    catch (err) {
      this.logger.warn(
        `redis poison envelope: service=${service} entry=${entryId}`,
        unclassified ? undefined : err,
        { service, entryId },
      );
      await this.finishEntry(stream, group, entryId, unclassified);
      return;
    }

    const dispatcher = this.dispatchers.get(service);
    // On a service with secret methods, a method that is not in the contract is deleted too.
    const known = this.knownMethods.get(service);
    const secret = secrets !== undefined && 'method' in parsed
      && (secrets.has(parsed.method) || !(known?.has(parsed.method) ?? false));
    if (!dispatcher) { await this.finishEntry(stream, group, entryId, secret); return; }

    const reply = await dispatcher(parsed);
    // A secret entry is deleted before the reply goes out: the value leaves Redis as soon
    // as it is handled. (If the reply XADD then fails, the call is not redelivered.)
    if (secret) await this.finishEntry(stream, group, entryId, true);
    if (replyTo && reply) {
      await this.redis.xadd(
        replyTo, 'MAXLEN', '~', String(this.replyStreamMaxLen), '*',
        'type', 'rpc', 'envelope', JSON.stringify(reply),
      );
    }
    if (!secret) await this.finishEntry(stream, group, entryId, false);
  }
}
