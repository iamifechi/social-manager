import assert from "node:assert/strict";
import test from "node:test";
import type { MetadataAgent } from "../agents/agent.interface.js";
import { MetadataGenerationError } from "../agents/agent.interface.js";
import { RateLimiter } from "../agents/rate-limiter.js";
import type { AgentFactory } from "../agents/agent.factory.js";
import type { MetadataErrorInfo, VideoCandidate, VideoMetadata } from "../types/metadata.js";
import type { YouTubeService } from "./youtube.service.js";
import { MetadataScanService, ScanScheduler } from "./scan.service.js";
import { MemoryDraftStore } from "../store/draft.store.js";
import { YouTubeQuotaExceededError } from "./youtube.service.js";
import { testDraft, testMetadata, testVideo } from "../test-utils/fixtures.js";

const srt = "1\n00:00:01,000 --> 00:00:02,000\nHello world\n";

function dependencies(
  overrides: {
    videos?: VideoCandidate[];
    findVideos?: () => Promise<VideoCandidate[]>;
    downloadSrt?: (videoId: string) => Promise<string>;
    generate?: (video: VideoCandidate, transcript: string) => Promise<VideoMetadata>;
    sendDraft?: (video: VideoCandidate, metadata: VideoMetadata) => Promise<void>;
  } = {},
) {
  const generated: Array<{ video: VideoCandidate; transcript: string }> = [];
  const sent: Array<{ video: VideoCandidate; metadata: VideoMetadata }> = [];
  const youtube: Pick<YouTubeService, "findVideosMissingDescriptions" | "downloadSrtTranscript"> = {
    findVideosMissingDescriptions: overrides.findVideos
      ?? (async () => overrides.videos ?? [testVideo]),
    downloadSrtTranscript: overrides.downloadSrt ?? (async () => srt),
  };
  const agent: MetadataAgent = {
    provider: "custom",
    generate: async (video, transcript) => {
      generated.push({ video, transcript });
      return overrides.generate ? overrides.generate(video, transcript) : testMetadata;
    },
  };
  const agents: Pick<AgentFactory, "create"> = { create: () => agent };
  const telegram = {
    sendDraft: async (video: VideoCandidate, metadata: VideoMetadata) => {
      sent.push({ video, metadata });
      await overrides.sendDraft?.(video, metadata);
    },
  };
  return {
    youtube,
    agents,
    telegram,
    generated,
    sent,
    drafts: new MemoryDraftStore(),
  };
}

test("turns missing-description candidates into drafts and skips existing drafts", async (context) => {
  const videoToSkip = { ...testVideo, id: "already-pending" };
  const nextVideo = { ...testVideo, id: "to-process" };
  const deps = dependencies({ videos: [videoToSkip, nextVideo] });
  const pendingDraft = testDraft("00000000-0000-4000-8000-000000000002");
  pendingDraft.video = videoToSkip;
  await deps.drafts.save(pendingDraft);
  const downloadCalls: string[] = [];
  deps.youtube.downloadSrtTranscript = async (videoId) => {
    downloadCalls.push(videoId);
    return srt;
  };
  const scanner = new MetadataScanService(deps.youtube, deps.agents, deps.drafts, deps.telegram);
  context.mock.method(console, "info", () => {});

  await scanner.scan();

  assert.deepEqual(downloadCalls, ["to-process"]);
  assert.equal(deps.generated[0]?.video.id, "to-process");
  assert.match(deps.generated[0]?.transcript ?? "", /\[00:00:01\] Hello world/);
  assert.equal(deps.sent.length, 1);
});

test("processes only up to batchSize new candidates and skips pending drafts without counting them", async (context) => {
  const pending = { ...testVideo, id: "pending-1" };
  const first = { ...testVideo, id: "new-1" };
  const second = { ...testVideo, id: "new-2" };
  const third = { ...testVideo, id: "new-3" };
  const deps = dependencies({ videos: [pending, first, second, third] });
  const pendingDraft = testDraft("00000000-0000-4000-8000-000000000003");
  pendingDraft.video = pending;
  await deps.drafts.save(pendingDraft);

  const scanner = new MetadataScanService(deps.youtube, deps.agents, deps.drafts, deps.telegram, 2);
  context.mock.method(console, "info", () => {});

  await scanner.scan();

  assert.deepEqual(deps.sent.map((entry) => entry.video.id), ["new-1", "new-2"]);
});

test("continues preparing later videos when one transcript or agent fails", async (context) => {
  const first = { ...testVideo, id: "fails" };
  const second = { ...testVideo, id: "succeeds" };
  const deps = dependencies({
    videos: [first, second],
    downloadSrt: async (id) => {
      if (id === "fails") throw new Error("caption unavailable");
      return srt;
    },
  });
  const scanner = new MetadataScanService(deps.youtube, deps.agents, deps.drafts, deps.telegram);
  context.mock.method(console, "info", () => {});
  context.mock.method(console, "error", () => {});

  await scanner.scan();

  assert.equal(deps.sent.length, 1);
  assert.equal(deps.sent[0]?.video.id, "succeeds");
});

test("stops the current scan immediately when YouTube quota is exhausted", async () => {
  const first = { ...testVideo, id: "quota-hit" };
  const second = { ...testVideo, id: "must-not-run" };
  const downloaded: string[] = [];
  const deps = dependencies({
    videos: [first, second],
    downloadSrt: async (id) => {
      downloaded.push(id);
      throw new YouTubeQuotaExceededError(new Error("quotaExceeded"));
    },
  });
  const scanner = new MetadataScanService(deps.youtube, deps.agents, deps.drafts, deps.telegram);

  await assert.rejects(scanner.scan(), YouTubeQuotaExceededError);
  assert.deepEqual(downloaded, ["quota-hit"]);
});

test("coalesces overlapping scans and exposes the active scan to shutdown", async (context) => {
  let release: (videos: VideoCandidate[]) => void = () => {};
  let entered: () => void = () => {};
  const inFlight = new Promise<VideoCandidate[]>((resolve) => { release = resolve; });
  const started = new Promise<void>((resolve) => { entered = resolve; });
  let findCalls = 0;
  const deps = dependencies({
    findVideos: async () => {
      findCalls += 1;
      entered();
      return inFlight;
    },
  });
  const scanner = new MetadataScanService(deps.youtube, deps.agents, deps.drafts, deps.telegram);
  context.mock.method(console, "info", () => {});
  const first = scanner.scan();
  await started;
  await scanner.scan();

  let idleResolved = false;
  const wait = scanner.waitForIdle().then(() => { idleResolved = true; });
  assert.equal(findCalls, 1);
  assert.equal(idleResolved, false);
  release([]);
  await Promise.all([first, wait]);
  assert.equal(idleResolved, true);
});

test("scheduler waits for the next UTC run, avoids overlaps, and waits on shutdown", async (context) => {
  let enteredDownload: () => void = () => {};
  let releaseDownload: () => void = () => {};
  const downloadEntered = new Promise<void>((resolve) => { enteredDownload = resolve; });
  const downloadGate = new Promise<void>((resolve) => { releaseDownload = resolve; });
  let findCalls = 0;
  const deps = dependencies({
    findVideos: async () => {
      findCalls += 1;
      return [testVideo];
    },
    downloadSrt: async () => {
      enteredDownload();
      await downloadGate;
      return srt;
    },
  });
  const scanner = new MetadataScanService(deps.youtube, deps.agents, deps.drafts, deps.telegram);
  let intervalCallback: (() => void) | undefined;
  let configuredDelay = 0;
  let scheduledCount = 0;
  let timeoutCleared = false;
  let now = new Date("2026-12-04T08:30:00.000Z");
  const handle = setTimeout(() => {}, 60_000);
  context.after(() => clearTimeout(handle));
  const scheduler = new ScanScheduler(scanner, "09:00", {
    setTimeout(callback, delay) {
      intervalCallback = callback;
      configuredDelay = delay;
      scheduledCount += 1;
      return handle;
    },
    clearTimeout(timeout) {
      timeoutCleared = timeout === handle;
      clearTimeout(timeout);
    },
    now: () => new Date(now.getTime()),
  });
  context.mock.method(console, "info", () => {});
  context.mock.method(console, "error", () => {});

  scheduler.start();
  scheduler.start();
  assert.equal(configuredDelay, 30 * 60_000);
  assert.equal(scheduledCount, 1);
  assert.equal(findCalls, 0);

  const scheduledRun = intervalCallback;
  now = new Date("2026-12-04T09:00:00.000Z");
  scheduledRun?.();
  await downloadEntered;
  assert.equal(configuredDelay, 24 * 60 * 60_000);
  assert.equal(scheduledCount, 2);

  intervalCallback?.();
  assert.equal(findCalls, 1);

  let stopped = false;
  const stopping = scheduler.stop().then(() => { stopped = true; });
  await Promise.resolve();
  assert.equal(stopped, false);
  releaseDownload();
  await stopping;
  assert.equal(stopped, true);
  assert.equal(timeoutCleared, true);
  assert.equal(findCalls, 1);
});

test("waits until tomorrow when the daily run time has passed at startup", (context) => {
  const deps = dependencies();
  const scanner = new MetadataScanService(deps.youtube, deps.agents, deps.drafts, deps.telegram);
  let configuredDelay = 0;
  const handle = setTimeout(() => {}, 60_000);
  context.after(() => clearTimeout(handle));
  const scheduler = new ScanScheduler(scanner, "09:00", {
    setTimeout(_callback, delay) {
      configuredDelay = delay;
      return handle;
    },
    clearTimeout() {},
    now: () => new Date("2026-12-04T09:00:00.000Z"),
  });

  scheduler.start();

  assert.equal(configuredDelay, 24 * 60 * 60_000);
});

test("rejects an invalid daily scan time", () => {
  const deps = dependencies();
  const scanner = new MetadataScanService(deps.youtube, deps.agents, deps.drafts, deps.telegram);
  assert.throws(() => new ScanScheduler(scanner, "24:00"), /valid UTC time in HH:mm format/);
});

test("uses generateFromUrl without downloading captions when agent supports URL input", async (context) => {
  const downloadCalls: string[] = [];
  const urlCalls: VideoCandidate[] = [];
  const sent: Array<{ video: VideoCandidate; metadata: VideoMetadata }> = [];
  const youtube: Pick<YouTubeService, "findVideosMissingDescriptions" | "downloadSrtTranscript"> = {
    findVideosMissingDescriptions: async () => [testVideo],
    downloadSrtTranscript: async (videoId) => {
      downloadCalls.push(videoId);
      return srt;
    },
  };
  const agent: MetadataAgent = {
    provider: "gemini",
    generate: async () => { throw new Error("Should not call transcript generate"); },
    generateFromUrl: async (video) => {
      urlCalls.push(video);
      return testMetadata;
    },
  };
  const drafts = new MemoryDraftStore();
  const telegram = {
    sendDraft: async (video: VideoCandidate, metadata: VideoMetadata) => {
      sent.push({ video, metadata });
    },
  };
  const scanner = new MetadataScanService(youtube, { create: () => agent }, drafts, telegram);
  context.mock.method(console, "info", () => {});

  await scanner.scan();

  assert.deepEqual(downloadCalls, []);
  assert.deepEqual(urlCalls, [testVideo]);
  assert.equal(sent.length, 1);
});

test("sends error card on MetadataGenerationError, skips active error cards, and stops on quota_exhausted", async (context) => {
  const first = { ...testVideo, id: "err-1", url: "https://www.youtube.com/watch?v=err-1" };
  const second = { ...testVideo, id: "quota-2", url: "https://www.youtube.com/watch?v=quota-2" };
  const third = { ...testVideo, id: "after-quota", url: "https://www.youtube.com/watch?v=after-quota" };
  const processed: string[] = [];
  const errorCards: Array<{ video: VideoCandidate; error: MetadataErrorInfo }> = [];
  const drafts = new MemoryDraftStore();

  const youtube: Pick<YouTubeService, "findVideosMissingDescriptions" | "downloadSrtTranscript"> = {
    findVideosMissingDescriptions: async () => [first, second, third],
    downloadSrtTranscript: async () => { throw new Error("Must not download captions"); },
  };
  const agent: MetadataAgent = {
    provider: "gemini",
    generate: async () => testMetadata,
    generateFromUrl: async (video) => {
      processed.push(video.id);
      if (video.id === "err-1") {
        throw new MetadataGenerationError({
          code: "transcript_unavailable",
          message: "No captions",
          retryable: true,
        });
      }
      throw new MetadataGenerationError({
        code: "quota_exhausted",
        message: "Gemini quota exhausted",
        retryable: false,
      });
    },
  };
  const telegram = {
    sendDraft: async () => {},
    sendErrorCard: async (video: VideoCandidate, error: MetadataErrorInfo) => {
      errorCards.push({ video, error });
      await drafts.saveError({
        id: `err-${video.id}`,
        video,
        error,
        attempts: 0,
        maxAttempts: 3,
        updatedAt: new Date().toISOString(),
      });
    },
  };
  const scanner = new MetadataScanService(youtube, { create: () => agent }, drafts, telegram);
  context.mock.method(console, "info", () => {});
  context.mock.method(console, "error", () => {});

  await scanner.scan();
  assert.deepEqual(processed, ["err-1", "quota-2"]);
  assert.equal(errorCards.length, 2);

  // Subsequent scan skips videos that already have active error cards
  await scanner.scan();
  assert.deepEqual(processed, ["err-1", "quota-2", "after-quota"]);
});

test("stops the current scan batch on rate_limited errors to avoid hammering the provider", async (context) => {
  const first = { ...testVideo, id: "rl-1", url: "https://www.youtube.com/watch?v=rl-1" };
  const second = { ...testVideo, id: "rl-2", url: "https://www.youtube.com/watch?v=rl-2" };
  const processed: string[] = [];
  const errorCards: MetadataErrorInfo[] = [];

  const youtube: Pick<YouTubeService, "findVideosMissingDescriptions" | "downloadSrtTranscript"> = {
    findVideosMissingDescriptions: async () => [first, second],
    downloadSrtTranscript: async () => srt,
  };
  const agent: MetadataAgent = {
    provider: "gemini",
    generate: async () => testMetadata,
    generateFromUrl: async (video) => {
      processed.push(video.id);
      throw new MetadataGenerationError({
        code: "rate_limited",
        message: "Rate limited",
        retryable: true,
        retryAfterSeconds: 45,
      });
    },
  };
  const scanner = new MetadataScanService(
    youtube,
    { create: () => agent },
    new MemoryDraftStore(),
    {
      sendDraft: async () => {},
      sendErrorCard: async (_video, error) => { errorCards.push(error); },
    },
    10,
    new RateLimiter({ maxRetries: 0 }),
  );
  context.mock.method(console, "info", () => {});
  context.mock.method(console, "error", () => {});

  await scanner.scan();
  assert.deepEqual(processed, ["rl-1"]);
  assert.equal(errorCards.length, 1);
  assert.equal(errorCards[0]?.code, "rate_limited");
});

test("omits chapters for videos shorter than 10 minutes even if the agent returns chapters", async (context) => {
  const shortVideo: VideoCandidate = { ...testVideo, id: "short-vid", durationSeconds: 599 };
  const longVideo: VideoCandidate = { ...testVideo, id: "long-vid", durationSeconds: 600 };
  const sent: Array<{ video: VideoCandidate; metadata: VideoMetadata }> = [];

  const youtube: Pick<YouTubeService, "findVideosMissingDescriptions" | "downloadSrtTranscript"> = {
    findVideosMissingDescriptions: async () => [shortVideo, longVideo],
    downloadSrtTranscript: async () => srt,
  };
  const agent: MetadataAgent = {
    provider: "gemini",
    generate: async () => testMetadata,
    generateFromUrl: async () => testMetadata,
  };
  const scanner = new MetadataScanService(
    youtube,
    { create: () => agent },
    new MemoryDraftStore(),
    {
      sendDraft: async (video, metadata) => { sent.push({ video, metadata }); },
    },
  );
  context.mock.method(console, "info", () => {});

  await scanner.scan();
  assert.equal(sent.length, 2);
  assert.deepEqual(sent[0]?.metadata.chapters, []);
  assert.deepEqual(sent[1]?.metadata.chapters, testMetadata.chapters);
});
