import { timingSafeEqual } from "node:crypto";
import { createServer, type IncomingMessage, type ServerResponse } from "node:http";

/** Dependencies required by {@link createWebhookRouter}. */
export interface WebhookRouterOptions {
  /** Telegram webhook request handler returned by `TelegramService.createWebhookHandler()`. */
  telegramWebhook: (request: IncomingMessage, response: ServerResponse) => Promise<void>;
  /** Callback invoked when the `/scan` webhook is triggered. */
  onScan: () => Promise<void>;
  /** URL pathname that receives Telegram webhook updates (defaults to `/webhook`). */
  webhookPath?: string;
  /** Optional Bearer secret required on `/scan` requests. */
  scanWebhookSecret?: string;
}

/** HTTP server lifecycle wrapper for webhook mode. */
export interface WebhookServer {
  /** Starts listening on the configured host and port and returns the bound port. */
  start(): Promise<number>;
  /** Stops accepting new connections and waits for active requests to close. */
  stop(): Promise<void>;
}

function sendJson(response: ServerResponse, status: number, body: unknown): void {
  if (response.headersSent) return;
  response.statusCode = status;
  response.setHeader("content-type", "application/json");
  response.end(JSON.stringify(body));
}

function isAuthorizedBearer(header: string | undefined, expectedSecret: string): boolean {
  if (!header?.startsWith("Bearer ")) return false;
  const provided = Buffer.from(header.slice("Bearer ".length).trim(), "utf8");
  const expected = Buffer.from(expectedSecret, "utf8");
  if (provided.length !== expected.length) return false;
  return timingSafeEqual(provided, expected);
}

/**
 * Creates a Node HTTP request handler exposing:
 * - `GET /health`: readiness probe
 * - `POST <webhookPath>`: Telegram Bot API webhook receiver
 * - `GET|POST /scan`: external cron/webhook scan trigger (optionally Bearer-authenticated)
 */
export function createWebhookRouter(
  options: WebhookRouterOptions,
): (request: IncomingMessage, response: ServerResponse) => Promise<void> {
  const webhookPath = options.webhookPath ?? "/webhook";

  return async (request: IncomingMessage, response: ServerResponse): Promise<void> => {
    const pathname = new URL(request.url ?? "/", "http://localhost").pathname;
    const method = (request.method ?? "GET").toUpperCase();

    if (method === "GET" && pathname === "/health") {
      sendJson(response, 200, { ok: true });
      return;
    }

    if (method === "POST" && pathname === webhookPath) {
      await options.telegramWebhook(request, response);
      return;
    }

    if ((method === "POST" || method === "GET") && pathname === "/scan") {
      if (
        options.scanWebhookSecret
        && !isAuthorizedBearer(request.headers.authorization, options.scanWebhookSecret)
      ) {
        sendJson(response, 401, { ok: false, error: "Unauthorized" });
        return;
      }
      try {
        await options.onScan();
        sendJson(response, 200, { ok: true });
      } catch (error) {
        sendJson(response, 500, {
          ok: false,
          error: error instanceof Error ? error.message : "Scan failed",
        });
      }
      return;
    }

    sendJson(response, 404, { error: "Not found" });
  };
}

/**
 * Wraps a Node HTTP request handler into a start/stop server bound to `host:port`.
 */
export function createHttpServer(
  handler: (request: IncomingMessage, response: ServerResponse) => Promise<void>,
  options: { host: string; port: number },
): WebhookServer {
  const server = createServer((request, response) => {
    void handler(request, response).catch((error: unknown) => {
      console.error("Unhandled HTTP webhook error", error);
      sendJson(response, 500, { ok: false, error: "Internal server error" });
    });
  });

  return {
    async start(): Promise<number> {
      await new Promise<void>((resolve, reject) => {
        server.once("error", reject);
        server.listen(options.port, options.host, resolve);
      });
      const address = server.address();
      if (!address || typeof address === "string") {
        throw new Error("Could not determine HTTP webhook server port");
      }
      console.info(`HTTP webhook server listening on http://${options.host}:${address.port}`);
      return address.port;
    },
    async stop(): Promise<void> {
      if (!server.listening) return;
      await new Promise<void>((resolve, reject) => {
        server.close((error) => (error ? reject(error) : resolve()));
      });
    },
  };
}
