import { MetadataGenerationError } from "./agent.interface.js";

/** Configuration options for {@link RateLimiter}. */
export interface RateLimiterOptions {
  /** Maximum AI requests per minute (`0` or `undefined` disables pacing). */
  rpmLimit?: number;
  /** Maximum automatic retries on transient `rate_limited` errors. */
  maxRetries?: number;
  /** Base delay in milliseconds for exponential backoff when no `Retry-After` header is present. */
  baseRetryDelayMs?: number;
  /** Maximum single-retry wait in milliseconds; longer `Retry-After` windows fail fast to the caller. */
  maxRetryWaitMs?: number;
  /** Injectable clock for deterministic testing. */
  now?: () => number;
  /** Injectable sleep function for deterministic testing. */
  sleep?: (ms: number) => Promise<void>;
  /** Injectable PRNG (`0..1`) for jitter calculation in tests. */
  random?: () => number;
}

const defaultSleep = (ms: number): Promise<void> =>
  new Promise((resolve) => setTimeout(resolve, ms));

/**
 * Coordinates AI model request pacing (RPM) and bounded exponential-backoff
 * retries on `429` / `rate_limited` responses, respecting server `Retry-After` hints.
 */
export class RateLimiter {
  private readonly minIntervalMs: number;
  private readonly maxRetries: number;
  private readonly baseRetryDelayMs: number;
  private readonly maxRetryWaitMs: number;
  private readonly now: () => number;
  private readonly sleep: (ms: number) => Promise<void>;
  private readonly random: () => number;
  private nextSlotAt = 0;
  private slotQueue: Promise<void> = Promise.resolve();

  constructor(options: RateLimiterOptions = {}) {
    const rpm = options.rpmLimit ?? 0;
    if (rpm < 0 || !Number.isFinite(rpm)) {
      throw new Error("AI_RPM_LIMIT must be a non-negative finite number");
    }
    this.minIntervalMs = rpm > 0 ? Math.ceil(60_000 / rpm) : 0;
    this.maxRetries = options.maxRetries ?? 2;
    this.baseRetryDelayMs = options.baseRetryDelayMs ?? 1_000;
    this.maxRetryWaitMs = options.maxRetryWaitMs ?? 60_000;
    this.now = options.now ?? (() => Date.now());
    this.sleep = options.sleep ?? defaultSleep;
    this.random = options.random ?? (() => Math.random());
  }

  /**
   * Executes an AI call within the configured RPM pacing window and retries
   * transient `rate_limited` failures up to `maxRetries` times.
   */
  async execute<T>(operation: () => Promise<T>): Promise<T> {
    for (let attempt = 0; ; attempt += 1) {
      await this.acquireSlot();
      try {
        return await operation();
      } catch (error) {
        if (
          !(error instanceof MetadataGenerationError)
          || error.info.code !== "rate_limited"
          || attempt >= this.maxRetries
        ) {
          throw error;
        }
        const waitMs = this.computeRetryDelayMs(error.info.retryAfterSeconds, attempt);
        if (waitMs === undefined) throw error;
        await this.sleep(waitMs);
      }
    }
  }

  // Serializes slot reservation so concurrent callers respect minIntervalMs.
  private acquireSlot(): Promise<void> {
    if (this.minIntervalMs <= 0) return Promise.resolve();
    const reservation = this.slotQueue.then(async () => {
      const waitMs = this.nextSlotAt - this.now();
      if (waitMs > 0) await this.sleep(waitMs);
      this.nextSlotAt = this.now() + this.minIntervalMs;
    });
    // Keep the queue alive even if a sleep/clock call ever rejects.
    this.slotQueue = reservation.catch(() => {});
    return reservation;
  }

  private computeRetryDelayMs(
    retryAfterSeconds: number | undefined,
    attempt: number,
  ): number | undefined {
    if (retryAfterSeconds !== undefined) {
      const requestedMs = retryAfterSeconds * 1_000;
      return requestedMs <= this.maxRetryWaitMs ? requestedMs : undefined;
    }
    const exponentialMs = this.baseRetryDelayMs * (2 ** attempt);
    const jitterMs = Math.floor(this.random() * Math.min(500, exponentialMs * 0.25));
    return Math.min(this.maxRetryWaitMs, exponentialMs + jitterMs);
  }
}
