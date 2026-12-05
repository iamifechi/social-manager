import type { AgentFactory } from "../agents/agent.factory.js";
import { compactSrt, MetadataGenerationError } from "../agents/agent.interface.js";
import { RateLimiter } from "../agents/rate-limiter.js";
import type { DraftStore } from "../store/draft.store.js";
import { normalizeMetadataForVideo, type VideoCandidate } from "../types/metadata.js";
import type { TelegramService } from "./telegram.service.js";
import { YouTubeQuotaExceededError, type YouTubeService } from "./youtube.service.js";

/**
 * Coordinates channel scans for videos missing descriptions, routes each candidate
 * to URL-based or transcript-based metadata generation, and dispatches Telegram cards.
 */
export class MetadataScanService {
  private activeScan: Promise<void> | undefined;

  constructor(
    private readonly youtube: Pick<YouTubeService, "findVideosMissingDescriptions" | "downloadSrtTranscript">,
    private readonly agents: Pick<AgentFactory, "create">,
    private readonly drafts: DraftStore,
    private readonly telegram: Pick<TelegramService, "sendDraft"> & {
      sendErrorCard?: TelegramService["sendErrorCard"];
    },
    private readonly batchSize: number = 10,
    private readonly rateLimiter: RateLimiter = new RateLimiter(),
  ) {
    if (!Number.isInteger(batchSize) || batchSize < 1) {
      throw new Error("Scan batch size must be a positive integer");
    }
  }

  /**
   * Runs a channel scan if one is not already active; concurrent callers coalesce
   * and return immediately while the in-flight scan continues.
   */
  async scan(): Promise<void> {
    if (this.activeScan) {
      console.info("Skipping scan because the previous scan is still running");
      return;
    }

    const scan = this.scanCandidates();
    this.activeScan = scan;
    try {
      await scan;
    } finally {
      if (this.activeScan === scan) this.activeScan = undefined;
    }
  }

  /** Resolves once any currently running scan finishes. */
  async waitForIdle(): Promise<void> {
    await this.activeScan;
  }

  private async scanCandidates(): Promise<void> {
    const candidates = await this.youtube.findVideosMissingDescriptions();
    console.info(`Found ${candidates.length} public video(s) missing descriptions (batch size: ${this.batchSize})`);
    let processedCount = 0;
    for (const video of candidates) {
      if (processedCount >= this.batchSize) break;
      if (await this.drafts.findByVideoId(video.id)) {
        console.info(`Skipping video ${video.id}; it already has a pending draft`);
        continue;
      }
      if (await this.drafts.findErrorByVideoId(video.id)) {
        console.info(`Skipping video ${video.id}; it already has an error card awaiting action`);
        continue;
      }
      processedCount += 1;
      const shouldContinue = await this.processVideo(video);
      if (!shouldContinue) break;
    }
  }

  private async processVideo(video: VideoCandidate): Promise<boolean> {
    try {
      const agent = this.agents.create();
      if (agent.generateFromUrl) {
        const generateUrl = agent.generateFromUrl.bind(agent);
        const metadata = normalizeMetadataForVideo(
          await this.rateLimiter.execute(() => generateUrl(video)),
          video,
        );
        await this.telegram.sendDraft(video, metadata);
        return true;
      }
      const transcript = compactSrt(await this.youtube.downloadSrtTranscript(video.id));
      const metadata = normalizeMetadataForVideo(
        await this.rateLimiter.execute(() => agent.generate(video, transcript)),
        video,
      );
      await this.telegram.sendDraft(video, metadata);
      return true;
    } catch (error) {
      if (error instanceof YouTubeQuotaExceededError) throw error;
      if (error instanceof MetadataGenerationError) {
        console.error(`Could not prepare metadata for video ${video.id}: ${error.info.code}`, error);
        if (this.telegram.sendErrorCard) {
          await this.telegram.sendErrorCard(video, error.info);
        }
        return error.info.code !== "quota_exhausted" && error.info.code !== "rate_limited";
      }
      console.error(`Could not prepare metadata for video ${video.id}`, error);
      return true;
    }
  }
}

interface DailyTimerDriver {
  setTimeout(callback: () => void, delay: number): ReturnType<typeof setTimeout>;
  clearTimeout(timeout: ReturnType<typeof setTimeout>): void;
  now(): Date;
}

const systemDailyTimerDriver: DailyTimerDriver = {
  setTimeout,
  clearTimeout,
  now: () => new Date(),
};

/**
 * Schedules a single daily channel scan at a fixed UTC `HH:mm` time without
 * scanning immediately on startup or catching up on missed runs.
 */
export class ScanScheduler {
  private timeout: ReturnType<typeof setTimeout> | undefined;
  private activeRun: Promise<void> | undefined;

  constructor(
    private readonly scanner: MetadataScanService,
    private readonly timeUTC: string,
    private readonly timers: DailyTimerDriver = systemDailyTimerDriver,
  ) {
    if (!/^(?:[01]\d|2[0-3]):[0-5]\d$/.test(timeUTC)) {
      throw new Error("Scan time must be a valid UTC time in HH:mm format");
    }
  }

  /** Begins scheduling daily scans if not already started. */
  start(): void {
    if (this.timeout !== undefined) return;
    this.scheduleNext();
  }

  /** Cancels the pending timer and waits for any in-flight scan to complete. */
  async stop(): Promise<void> {
    if (this.timeout !== undefined) {
      this.timers.clearTimeout(this.timeout);
      this.timeout = undefined;
    }
    await this.activeRun;
    await this.scanner.waitForIdle();
  }

  private scheduleNext(): void {
    const now = this.timers.now();
    const next = new Date(now.getTime());
    const hours = Number(this.timeUTC.slice(0, 2));
    const minutes = Number(this.timeUTC.slice(3, 5));
    next.setUTCHours(hours, minutes, 0, 0);
    if (next.getTime() <= now.getTime()) next.setUTCDate(next.getUTCDate() + 1);

    this.timeout = this.timers.setTimeout(() => {
      this.timeout = undefined;
      this.runScan();
      this.scheduleNext();
    }, next.getTime() - now.getTime());
  }

  private runScan(): void {
    if (this.activeRun) return;
    const scan = this.scanner.scan().catch((error: unknown) => {
      console.error("Scheduled scan failed", error);
    });
    this.activeRun = scan;
    void scan.finally(() => {
      if (this.activeRun === scan) this.activeRun = undefined;
    });
  }
}
