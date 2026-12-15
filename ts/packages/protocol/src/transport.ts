import type { Envelope } from './envelope.js';

/** Adapter-side dispatch fn: returns Response envelope for requests, null for notifications. */
export type Dispatcher = (env: Envelope) => Promise<Record<string, unknown> | null>;

/** Per-service options passed to `Transport.registerService`. */
export interface RegisterServiceOptions {
  /**
   * Wire names of methods whose command entries carry secrets. A persistent
   * transport must not leave such an entry behind once it is handled.
   */
  secretMethods?: ReadonlySet<string>;
  /**
   * Every method of the contract, passed together with `secretMethods`. A command for any
   * other method on that service may hold a secret too, so a persistent transport deletes it.
   */
  knownMethods?: ReadonlySet<string>;
}

export interface SendOptions {
  timeoutMs: number;
}

export interface Transport {
  /** Register a handler for inbound traffic on a given service name. */
  registerService(name: string, dispatch: Dispatcher, opts?: RegisterServiceOptions): Promise<void>;
  /** Send a request envelope; resolve with the response envelope. */
  send(env: Record<string, unknown>, opts: SendOptions): Promise<Record<string, unknown>>;
  /** Send a fire-and-forget notification envelope. */
  notify(env: Record<string, unknown>): Promise<void>;
  /** Spin up loops; idempotent. */
  start(): Promise<void>;
  /** Drain in-flight + close; idempotent. */
  stop(): Promise<void>;
}
