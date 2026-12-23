import type { Logger } from '@clamator/protocol';

export const BACKOFF_INITIAL_MS = 100;
export const BACKOFF_MAX_MS = 30_000;
export const LOG_INTERVAL_MS = 60_000;

/**
 * Back-off and log throttling for one loop, over a run of consecutive errors.
 * The first error of a run is logged with its error object; while the run goes on at most one
 * short line a minute follows; one info line says when reads work again.
 * Same texts as the Python side (clamator_over_redis._error_run).
 */
export class ErrorRun {
  private errors = 0;
  private delay = BACKOFF_INITIAL_MS;
  private lastLogged = 0;

  constructor(
    private readonly logger: Logger,
    private readonly what: 'consumer' | 'reclaim',
    private readonly service: string,
  ) {}

  /** Record an error; return the milliseconds to sleep before the next try. */
  failed(err: unknown): number {
    this.errors += 1;
    const now = Date.now();
    if (this.errors === 1) {
      this.logger.error(`redis ${this.what} loop error: service=${this.service}`, err, { service: this.service });
      this.lastLogged = now;
    } else if (now - this.lastLogged >= LOG_INTERVAL_MS) {
      this.logger.error(
        `redis ${this.what} loop still failing: service=${this.service} errors=${this.errors} last=${(err as Error)?.message ?? String(err)}`,
        undefined, { service: this.service },
      );
      this.lastLogged = now;
    }
    const d = this.delay;
    this.delay = Math.min(BACKOFF_MAX_MS, this.delay * 2);
    return d;
  }

  /** Count an error that is already logged by its own line (a lost group): back off, no log. */
  counted(): number {
    this.errors += 1;
    const d = this.delay;
    this.delay = Math.min(BACKOFF_MAX_MS, this.delay * 2);
    return d;
  }

  /** A read worked: end the run, if there is one. */
  ok(): void {
    if (this.errors > 0) {
      (this.logger.info ?? this.logger.warn).call(
        this.logger,
        `redis ${this.what} loop works again: service=${this.service} after ${this.errors} errors`,
        undefined, { service: this.service },
      );
    }
    this.errors = 0;
    this.delay = BACKOFF_INITIAL_MS;
  }
}
