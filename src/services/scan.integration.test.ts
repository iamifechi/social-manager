import assert from "node:assert/strict";
import test, { type TestContext } from "node:test";
import type { Update } from "grammy/types";
import { AgentFactory } from "../agents/agent.factory.js";
import { MemoryDraftStore } from "../store/draft.store.js";
import { MetadataScanService } from "./scan.service.js";
import { TelegramService } from "./telegram.service.js";
import { YouTubeService } from "./youtube.service.js";
import { createLocalHttpServer, readJsonBody, sendJson } from "../test-utils/http-server.js";
import { testConfig, testMetadata } from "../test-utils/fixtures.js";

test("scans, generates a local agent draft, sends a card, and publishes only after approval", async (context: TestContext) => {
  const youtubeCalls: Array<{ method: string; path: string; body: unknown }> = [];
  const youtubeServer = await createLocalHttpServer(async (request, response) => {
    const url = new URL(request.url ?? "/", "http://localhost");
    const body = request.method === "GET" ? undefined : await readJsonBody(request);
    youtubeCalls.push({
      method: request.method ?? "GET",
      path: url.pathname,
      body,
    });
    if (url.pathname.endsWith("/channels")) {
      sendJson(response, 200, {
        items: [{ contentDetails: { relatedPlaylists: { uploads: "uploads-1" } } }],
      });
    } else if (url.pathname.endsWith("/playlistItems")) {
      sendJson(response, 200, {
        items: [{ snippet: { resourceId: { videoId: "video-1" } } }],
      });
    } else if (url.pathname.endsWith("/captions")) {
      sendJson(response, 200, {
        items: [{ id: "caption-en", snippet: { language: "en" } }],
      });
    } else if (url.pathname.endsWith("/caption-en")) {
      response.statusCode = 200;
      response.setHeader("content-type", "text/plain");
      response.end("1\n00:00:01,000 --> 00:00:02,000\nHello from the video\n");
    } else if (url.pathname.endsWith("/videos") && request.method === "GET") {
      sendJson(response, 200, {
        items: [{
          id: "video-1",
          snippet: { title: "Original title", description: "", categoryId: "22" },
          status: { privacyStatus: "public" },
        }],
      });
    } else if (url.pathname.endsWith("/videos") && request.method === "PUT") {
      const update = body as { id: string; snippet: { title: string; description: string } };
      sendJson(response, 200, { id: update.id, snippet: update.snippet });
    } else {
      sendJson(response, 404, { error: "Unexpected YouTube endpoint" });
    }
  });
  context.after(() => youtubeServer.close());

  const agentRequests: unknown[] = [];
  const agentServer = await createLocalHttpServer(async (request, response) => {
    agentRequests.push(await readJsonBody(request));
    sendJson(response, 200, { metadata: testMetadata });
  });
  context.after(() => agentServer.close());

  const telegramCalls: Array<{ method: string; body: Record<string, unknown> }> = [];
  let nextMessageId = 700;
  const telegramServer = await createLocalHttpServer(async (request, response) => {
    const body = await readJsonBody(request) as Record<string, unknown>;
    const method = (request.url ?? "").split("/").at(-1) ?? "";
    telegramCalls.push({ method, body });
    const result = method === "getMe"
      ? { id: 1, is_bot: true, first_name: "Test bot", username: "test_bot" }
      : method === "sendMessage" || method === "editMessageText"
      ? {
        message_id: method === "sendMessage" ? ++nextMessageId : body.message_id,
        date: 1,
        chat: { id: body.chat_id ?? 12345, type: "private", first_name: "Reviewer" },
        text: body.text ?? "",
      }
      : true;
    sendJson(response, 200, { ok: true, result });
  });
  context.after(() => telegramServer.close());

  const config = testConfig({
    AGENT_PROVIDER: "custom",
    CUSTOM_AGENT_URL: `${agentServer.url}/generate`,
    CUSTOM_AGENT_TOKEN: "integration-token",
  });
  const youtube = new YouTubeService(config, {
    apiRoot: youtubeServer.url,
    auth: "local-test-key",
  });
  const agents = new AgentFactory(config);
  const drafts = new MemoryDraftStore();
  const telegram = new TelegramService(
    config.TELEGRAM_BOT_TOKEN,
    config.TELEGRAM_CHAT_ID,
    drafts,
    youtube,
    agents,
    async () => {},
    telegramServer.url,
  );
  await telegram.bot.init();
  const scanner = new MetadataScanService(youtube, agents, drafts, telegram);
  context.mock.method(console, "info", () => {});
  context.mock.method(console, "error", () => {});

  await scanner.scan();
  await scanner.scan();
  const draft = await drafts.findByVideoId("video-1");
  assert.ok(draft);
  assert.equal(agentRequests.length, 1);
  assert.match(JSON.stringify(agentRequests[0]), /Hello from the video/);
  assert.equal(telegramCalls.filter((call) => call.method === "sendMessage").length, 1);
  assert.equal(youtubeCalls.some((call) => call.method === "PUT"), false);

  const approvalUpdate = {
    update_id: 1,
    callback_query: {
      id: "approval-callback",
      from: { id: 12345, is_bot: false, first_name: "Reviewer" },
      chat_instance: "integration-chat",
      message: {
        message_id: nextMessageId,
        date: 1,
        chat: { id: 12345, type: "private" as const, first_name: "Reviewer" },
        text: "Approval card",
      },
      data: `approve:${draft.id}`,
    },
  } as Update;
  await telegram.bot.handleUpdate(approvalUpdate);

  assert.equal(await drafts.get(draft.id), undefined);
  const updateCall = youtubeCalls.find((call) => call.method === "PUT");
  assert.ok(updateCall);
  assert.match(JSON.stringify(updateCall.body), /Original title/);
  assert.match(JSON.stringify(updateCall.body), /#Example/);
  assert.match(String(telegramCalls.at(-1)?.body.text), /Published metadata/);
});
