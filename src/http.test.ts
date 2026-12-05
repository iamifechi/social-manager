import assert from "node:assert/strict";
import test from "node:test";
import { createHttpServer, createWebhookRouter } from "./http.js";

test("webhook router serves /health, authenticates /scan, and routes Telegram /webhook", async (context) => {
  let scanCalls = 0;
  let telegramWebhookCalls = 0;

  const handler = createWebhookRouter({
    webhookPath: "/telegram/hook",
    scanWebhookSecret: "cron-secret",
    onScan: async () => {
      scanCalls += 1;
    },
    telegramWebhook: async (_request, response) => {
      telegramWebhookCalls += 1;
      response.statusCode = 200;
      response.end("ok");
    },
  });

  const server = createHttpServer(handler, { host: "127.0.0.1", port: 0 });
  const port = await server.start();
  context.after(() => server.stop());
  const baseUrl = `http://127.0.0.1:${port}`;

  const health = await fetch(`${baseUrl}/health`);
  assert.equal(health.status, 200);
  assert.deepEqual(await health.json(), { ok: true });

  const unauthorizedScan = await fetch(`${baseUrl}/scan`, { method: "POST" });
  assert.equal(unauthorizedScan.status, 401);
  assert.equal(scanCalls, 0);

  const authorizedScan = await fetch(`${baseUrl}/scan`, {
    method: "POST",
    headers: { authorization: "Bearer cron-secret" },
  });
  assert.equal(authorizedScan.status, 200);
  assert.equal(scanCalls, 1);

  const hookResponse = await fetch(`${baseUrl}/telegram/hook`, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ update_id: 1 }),
  });
  assert.equal(hookResponse.status, 200);
  assert.equal(telegramWebhookCalls, 1);

  const notFound = await fetch(`${baseUrl}/unknown`);
  assert.equal(notFound.status, 404);
});
