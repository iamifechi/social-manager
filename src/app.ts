import type { IncomingMessage, ServerResponse } from "node:http";
import type { AppConfig } from "./config/env.js";
import { AgentFactory } from "./agents/agent.factory.js";
import { MetadataGenerationError } from "./agents/agent.interface.js";
import { RateLimiter } from "./agents/rate-limiter.js";
import { createHttpServer, createWebhookRouter } from "./http.js";
import { MemoryDraftStore } from "./store/draft.store.js";
import { MetadataScanService, ScanScheduler } from "./services/scan.service.js";
import { TelegramService } from "./services/telegram.service.js";
import { YouTubeService } from "./services/youtube.service.js";

/** Lifecycle handle for the running social-manager service. */
export interface Application {
  /** Starts Telegram (webhook or polling), the HTTP webhook server (when enabled), and the daily scan scheduler. */
  start(): Promise<void>;
  /** Gracefully stops Telegram, the HTTP webhook server, and waits for any active scan to finish. */
  stop(): Promise<void>;
  /** Node HTTP request handler for `/webhook`, `/scan`, and `/health` (useful for serverless adapters). */
  handler: (request: IncomingMessage, response: ServerResponse) => Promise<void>;
}

/**
 * Composition root that wires YouTube, AI agents, in-memory draft storage,
 * Telegram bot handlers, the batch scan service, and the daily UTC scheduler.
 */
export function createApplication(config: AppConfig): Application {
  const youtube = new YouTubeService(config);
  const agents = new AgentFactory(config);
  const drafts = new MemoryDraftStore();
  const rateLimiter = new RateLimiter({
    rpmLimit: config.AI_RPM_LIMIT,
    maxRetries: config.AI_MAX_RETRIES,
  });
  // Declared before TelegramService so the /scan callback can reference the scanner instance.
  let scanner: MetadataScanService;

  const telegram = new TelegramService(
    config.TELEGRAM_BOT_TOKEN,
    config.TELEGRAM_CHAT_ID,
    drafts,
    youtube,
    agents,
    async (): Promise<void> => scanner.scan(),
    undefined,
    async (video) => {
      const agent = agents.create();
      if (!agent.generateFromUrl) {
        throw new MetadataGenerationError({
          code: "generation_failed",
          message: `Agent "${agent.provider}" does not support direct URL retries.`,
          retryable: false,
        });
      }
      const generateUrl = agent.generateFromUrl.bind(agent);
      return rateLimiter.execute(() => generateUrl(video));
    },
    {
      ...(config.TELEGRAM_WEBHOOK_URL ? { url: config.TELEGRAM_WEBHOOK_URL } : {}),
      ...(config.TELEGRAM_WEBHOOK_SECRET ? { secretToken: config.TELEGRAM_WEBHOOK_SECRET } : {}),
    },
  );

  scanner = new MetadataScanService(
    youtube,
    agents,
    drafts,
    telegram,
    config.SCAN_BATCH_SIZE,
    rateLimiter,
  );
  const scheduler = new ScanScheduler(scanner, config.SCAN_TIME_UTC);
  const handler = createWebhookRouter({
    telegramWebhook: config.TELEGRAM_WEBHOOK_URL
      ? telegram.createWebhookHandler()
      : async (_request, response) => {
        response.statusCode = 404;
        response.setHeader("content-type", "application/json");
        response.end(JSON.stringify({ error: "Telegram webhook mode is not enabled" }));
      },
    onScan: () => scanner.scan(),
    webhookPath: config.TELEGRAM_WEBHOOK_PATH,
    ...(config.SCAN_WEBHOOK_SECRET ? { scanWebhookSecret: config.SCAN_WEBHOOK_SECRET } : {}),
  });
  const httpServer = config.TELEGRAM_WEBHOOK_URL
    ? createHttpServer(handler, { host: config.HOST, port: config.PORT })
    : undefined;

  return {
    handler,
    async start() {
      if (httpServer) await httpServer.start();
      await telegram.start();
      scheduler.start();
    },
    async stop() {
      await Promise.all([
        telegram.stop(),
        scheduler.stop(),
        httpServer ? httpServer.stop() : Promise.resolve(),
      ]);
    },
  };
}
