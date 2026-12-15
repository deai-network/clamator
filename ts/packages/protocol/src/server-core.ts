import type { Contract, AnyMethodDef, HandlersFor } from './contract.js';
import type { Transport, Dispatcher } from './transport.js';
import { EnvelopeKind, type Envelope, buildSuccessResponse, buildErrorResponse } from './envelope.js';
import { RpcError, exceptionToErrorData } from './error.js';
import { type Logger, consoleLogger } from './logger.js';

interface ServiceEntry {
  contract: Contract<string, Record<string, AnyMethodDef>>;
  handlers: Record<string, (params: unknown) => Promise<unknown>>;
  secretMethods: ReadonlySet<string>;
}

export interface RegisterServiceCoreOptions<M extends Record<string, AnyMethodDef> = Record<string, AnyMethodDef>> {
  /**
   * Methods whose params carry secrets (pasted keys, tokens). For these the
   * transport deletes the command entry once handled, and the server never
   * echoes params in error replies or log records.
   */
  secretMethods?: readonly (keyof M & string)[];
}

function errorName(e: unknown): string {
  return e instanceof Error ? e.name : typeof e;
}

/** Error data for a secret method: issue codes and paths only, never input, received values or messages. */
function redactedErrorData(e: unknown): Record<string, unknown> {
  const issues = (e as { issues?: unknown }).issues;
  if (!Array.isArray(issues)) return { name: e instanceof Error ? e.name : typeof e };
  return {
    name: 'ZodError',
    errors: issues.map((i: { code?: unknown; path?: unknown }) => ({ code: i.code, path: i.path })),
  };
}

export interface ServerStopOptions {
  graceMs?: number;
}

export class RpcServerCore {
  private services = new Map<string, ServiceEntry>();
  private state: 'idle' | 'started' | 'stopped' = 'idle';
  private inflight = new Set<Promise<unknown>>();

  constructor(
    private readonly transport: Transport,
    private readonly logger: Logger = consoleLogger,
  ) {}

  registerService<M extends Record<string, AnyMethodDef>>(
    contract: Contract<string, M>,
    handlers: HandlersFor<M>,
    opts: RegisterServiceCoreOptions<M> = {},
  ): void {
    if (this.services.has(contract.service))
      throw new Error(`service "${contract.service}" already registered on this server`);
    const secretMethods = new Set<string>(opts.secretMethods ?? []);
    for (const m of secretMethods) {
      if (!Object.prototype.hasOwnProperty.call(contract.methods, m))
        throw new Error(`secret method "${m}" is not in contract "${contract.service}"`);
    }
    this.services.set(contract.service, {
      contract,
      handlers: handlers as unknown as Record<string, (params: unknown) => Promise<unknown>>,
      secretMethods,
    });
  }

  private dispatcher(serviceName: string): Dispatcher {
    return async (env: Envelope) => {
      const entry = this.services.get(serviceName);
      if (!entry) {
        if (env.kind === EnvelopeKind.Notification) return null;
        const id = env.kind === EnvelopeKind.Request ? env.id : null;
        return buildErrorResponse(id, -32601, 'Method not found');
      }
      if (env.kind !== EnvelopeKind.Request && env.kind !== EnvelopeKind.Notification) return null;
      const methodDef = entry.contract.methods[env.method];
      const id = env.kind === EnvelopeKind.Request ? env.id : null;
      if (!methodDef) {
        return env.kind === EnvelopeKind.Notification ? null : buildErrorResponse(id, -32601, 'Method not found');
      }
      const secret = entry.secretMethods.has(env.method);
      let parsed: unknown;
      try {
        parsed = methodDef.params.parse(env.params);
      } catch (e) {
        this.logger.warn(
          `RPC params validation failed: ${serviceName}.${env.method} id=${String(id)}`,
          secret ? undefined : e,
          { service: serviceName, method: env.method, rpcId: id },
        );
        if (env.kind === EnvelopeKind.Notification) return null;
        return buildErrorResponse(id, -32602, 'Invalid params', secret ? redactedErrorData(e) : exceptionToErrorData(e));
      }
      const handler = entry.handlers[env.method];
      if (!handler) return env.kind === EnvelopeKind.Notification ? null : buildErrorResponse(id, -32601, 'Method not found');

      const work = handler(parsed);
      this.inflight.add(work);
      let result: unknown;
      try {
        result = await work;
      } catch (e) {
        this.inflight.delete(work);
        if (env.kind === EnvelopeKind.Notification) {
          if (!(e instanceof RpcError)) {
            this.logger.error(
              `RPC handler raised: ${serviceName}.${env.method} id=${String(id)}`,
              secret ? undefined : e,
              secret ? { service: serviceName, method: env.method, rpcId: id, errorName: errorName(e) }
                : { service: serviceName, method: env.method, rpcId: id },
            );
          }
          return null;
        }
        if (e instanceof RpcError) return buildErrorResponse(id, e.code, e.message, e.data);
        this.logger.error(
          `RPC handler raised: ${serviceName}.${env.method} id=${String(id)}`,
          secret ? undefined : e,
          secret ? { service: serviceName, method: env.method, rpcId: id, errorName: errorName(e) }
            : { service: serviceName, method: env.method, rpcId: id },
        );
        return buildErrorResponse(id, -32603, 'Internal error', secret ? { name: errorName(e) } : exceptionToErrorData(e));
      }
      this.inflight.delete(work);
      if (env.kind === EnvelopeKind.Notification) return null;
      const isNotificationDef = 'notification' in methodDef && methodDef.notification === true;
      if (isNotificationDef) return null;
      try {
        const validated = (methodDef as { result: { parse: (x: unknown) => unknown } }).result.parse(result);
        return buildSuccessResponse(id as string | number, validated);
      } catch (e) {
        this.logger.error(
          `RPC result validation failed: ${serviceName}.${env.method} id=${String(id)}`,
          secret ? undefined : e,
          { service: serviceName, method: env.method, rpcId: id },
        );
        return buildErrorResponse(id, -32603, 'Result validation failed', secret ? redactedErrorData(e) : exceptionToErrorData(e));
      }
    };
  }

  async start(): Promise<void> {
    if (this.state === 'started') return;
    if (this.state === 'stopped') throw new Error('server has been stopped');
    for (const [name, entry] of this.services) {
      // Only pass the option when used, so transports that predate it keep working;
      // one that ignores it would keep secrets, so it must fail loudly instead.
      if (entry.secretMethods.size > 0)
        await this.transport.registerService(name, this.dispatcher(name), {
          secretMethods: entry.secretMethods,
          knownMethods: new Set(Object.keys(entry.contract.methods)),
        });
      else
        await this.transport.registerService(name, this.dispatcher(name));
    }
    await this.transport.start();
    this.state = 'started';
  }

  async stop(opts: ServerStopOptions = {}): Promise<void> {
    if (this.state !== 'started') { this.state = 'stopped'; return; }
    const grace = opts.graceMs ?? 5000;
    const deadline = Date.now() + grace;
    while (this.inflight.size > 0 && Date.now() < deadline) {
      await Promise.race([
        Promise.allSettled([...this.inflight]),
        new Promise(r => setTimeout(r, 50)),
      ]);
    }
    await this.transport.stop();
    this.state = 'stopped';
  }
}
