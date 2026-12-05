import assert from "node:assert/strict";
import test from "node:test";
import { MetadataGenerationError } from "./agent.interface.js";
import { RateLimiter } from "./rate-limiter.js";

test("paces consecutive AI requests according to rpmLimit", async () => {
  let clock = 1_000;
  const sleeps: number[] = [];
  const limiter = new RateLimiter({
    rpmLimit: 15, // 4,000ms interval
    now: () => clock,
    sleep: async (ms) => {
      sleeps.push(ms);
      clock += ms;
    },
  });

  await limiter.execute(async () => "first");
  clock += 500; // only 500ms elapsed since first call
  await limiter.execute(async () => "second");

  assert.deepEqual(sleeps, [3_500]);
});

test("retries transient rate_limited errors with exponential backoff and succeeds", async () => {
  let clock = 0;
  const sleeps: number[] = [];
  let attempts = 0;
  const limiter = new RateLimiter({
    rpmLimit: 0,
    maxRetries: 2,
    baseRetryDelayMs: 1_000,
    now: () => clock,
    random: () => 0,
    sleep: async (ms) => {
      sleeps.push(ms);
      clock += ms;
    },
  });

  const result = await limiter.execute(async () => {
    attempts += 1;
    if (attempts < 3) {
      throw new MetadataGenerationError({
        code: "rate_limited",
        message: "Slow down",
        retryable: true,
      });
    }
    return "ok";
  });

  assert.equal(result, "ok");
  assert.equal(attempts, 3);
  assert.deepEqual(sleeps, [1_000, 2_000]);
});

test("honors Retry-After within maxRetryWaitMs and fails fast when exceeded", async () => {
  let clock = 0;
  const sleeps: number[] = [];
  let attempts = 0;
  const limiter = new RateLimiter({
    rpmLimit: 0,
    maxRetries: 2,
    maxRetryWaitMs: 30_000,
    now: () => clock,
    sleep: async (ms) => {
      sleeps.push(ms);
      clock += ms;
    },
  });

  const ok = await limiter.execute(async () => {
    attempts += 1;
    if (attempts === 1) {
      throw new MetadataGenerationError({
        code: "rate_limited",
        message: "Retry in 12s",
        retryable: true,
        retryAfterSeconds: 12,
      });
    }
    return "recovered";
  });
  assert.equal(ok, "recovered");
  assert.deepEqual(sleeps, [12_000]);

  // Retry-After exceeding maxRetryWaitMs fails fast without sleeping
  await assert.rejects(
    limiter.execute(async () => {
      throw new MetadataGenerationError({
        code: "rate_limited",
        message: "Retry in 120s",
        retryable: true,
        retryAfterSeconds: 120,
      });
    }),
    (err: unknown) => err instanceof MetadataGenerationError && err.info.retryAfterSeconds === 120,
  );
  assert.deepEqual(sleeps, [12_000]);
});

test("does not retry non-rate-limit errors", async () => {
  let attempts = 0;
  const limiter = new RateLimiter({ maxRetries: 3, sleep: async () => {} });

  await assert.rejects(
    limiter.execute(async () => {
      attempts += 1;
      throw new MetadataGenerationError({
        code: "video_unavailable",
        message: "Private video",
        retryable: false,
      });
    }),
  );
  assert.equal(attempts, 1);
});
