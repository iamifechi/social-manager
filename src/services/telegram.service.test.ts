import assert from "node:assert/strict";
import test, { type TestContext } from "node:test";
import type { Update } from "grammy/types";
import { AgentFactory } from "../agents/agent.factory.js";
import { MetadataGenerationError } from "../agents/agent.interface.js";
import type { VideoCandidate, VideoMetadata } from "../types/metadata.js";
import type { YouTubeService } from "./youtube.service.js";
import { YouTubeService as RealYouTubeService } from "./youtube.service.js";
import { TelegramService } from "./telegram.service.js";
import { MemoryDraftStore } from "../store/draft.store.js";
import { createLocalHttpServer, readJsonBody, sendJson } from "../test-utils/http-server.js";
import { testConfig, testDraft, testMetadata, testVideo } from "../test-utils/fixtures.js";

interface ApiCall {
  method: string;
  body: Record<string, unknown>;
}

interface TelegramFixture {
  service: TelegramService;
  drafts: MemoryDraftStore;
  telegramCalls: ApiCall[];
  youtubeCalls: ApiCall[];
  scanCalls: number;
  getNextMessageId(): number;
}

async function setup(
  context: TestContext,
  options: {
    youtubePutStatus?: number;
    youtube?: YouTubeService;
    scanError?: Error;
    onRetry?: (video: VideoCandidate) => Promise<VideoMetadata>;
  } = {},
): Promise<TelegramFixture> {
  const telegramCalls: ApiCall[] = [];
  const youtubeCalls: ApiCall[] = [];
  let nextMessageId = 100;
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
        chat: { id: body.chat_id ?? 12345, type: "private" },
        text: body.text ?? "",
      }
      : true;
    sendJson(response, 200, { ok: true, result });
  });
  context.after(() => telegramServer.close());

  const youtubeServer = await createLocalHttpServer(async (request, response) => {
    const body = request.method === "GET" ? undefined : await readJsonBody(request);
    const method = (request.url ?? "").split("?")[0]?.split("/").at(-1) ?? "";
    youtubeCalls.push({ method: `${request.method} ${method}`, body: (body ?? {}) as Record<string, unknown> });
    if (request.method === "GET") {
      sendJson(response, 200, {
        items: [{
          id: "video-1",
          snippet: { title: "Original", description: "", categoryId: "22" },
        }],
      });
      return;
    }
    if (options.youtubePutStatus && options.youtubePutStatus !== 200) {
      sendJson(response, options.youtubePutStatus, { error: { message: "YouTube unavailable" } });
      return;
    }
    const update = body as { id: string; snippet: { title: string; description: string } };
    sendJson(response, 200, { id: update.id, snippet: update.snippet });
  });
  context.after(() => youtubeServer.close());

  const config = testConfig({
    OPENAI_API_KEY: "local-key",
    GEMINI_API_KEY: "local-key",
    CUSTOM_AGENT_URL: "https://agent.example.test",
  });
  const drafts = new MemoryDraftStore();
  let scanCalls = 0;
  const youtube = options.youtube ?? new RealYouTubeService(config, {
    apiRoot: youtubeServer.url,
    auth: "local-test-key",
  });
  const service = new TelegramService(
    config.TELEGRAM_BOT_TOKEN,
    config.TELEGRAM_CHAT_ID,
    drafts,
    youtube,
    new AgentFactory(config),
    async () => {
      scanCalls += 1;
      if (options.scanError) throw options.scanError;
    },
    telegramServer.url,
    options.onRetry,
  );
  await service.bot.init();
  return {
    service,
    drafts,
    telegramCalls,
    youtubeCalls,
    get scanCalls() { return scanCalls; },
    getNextMessageId: () => nextMessageId,
  };
}

function messageUpdate(updateId: number, chatId: number, text: string, replyTo?: number) {
  const command = text.split(/\s+/, 1)[0] ?? "";
  return {
    update_id: updateId,
    message: {
      message_id: updateId,
      date: 1,
      chat: { id: chatId, type: "private" as const, first_name: "Test" },
      from: { id: chatId, is_bot: false, first_name: "Test" },
      text,
      ...(text.startsWith("/") ? {
        entities: [{ type: "bot_command" as const, offset: 0, length: command.length }],
      } : {}),
      ...(replyTo === undefined ? {} : {
        reply_to_message: {
          message_id: replyTo,
          date: 1,
          chat: { id: chatId, type: "private" as const, first_name: "Test" },
          reply_to_message: undefined,
        },
      }),
    },
  } as Update;
}

function callbackUpdate(updateId: number, draftId: string, data: string, chatId = 12345) {
  return {
    update_id: updateId,
    callback_query: {
      id: `callback-${updateId}`,
      from: { id: chatId, is_bot: false, first_name: "Test" },
      chat_instance: "test-chat",
      message: {
        message_id: 50,
        date: 1,
        chat: { id: chatId, type: "private" as const, first_name: "Test" },
        text: "Approval card",
      },
      data: data.replace("$draft", draftId),
    },
  } as Update;
}

test("sends a review card with approval and edit controls and persists the draft", async (context) => {
  const fixture = await setup(context);
  await fixture.service.sendDraft(testVideo, testMetadata);

  const draft = await fixture.drafts.findByVideoId(testVideo.id);
  const send = fixture.telegramCalls.find((call) => call.method === "sendMessage");
  assert.ok(draft);
  assert.equal(send?.body.chat_id, "12345");
  assert.match(String(send?.body.text), /Reviewed title/);
  const markup = send?.body.reply_markup as {
    inline_keyboard: Array<Array<{ text: string; callback_data: string }>>;
  };
  assert.equal(markup.inline_keyboard.flat().some((button) => button.callback_data === `approve:${draft.id}`), true);
  assert.equal(markup.inline_keyboard.flat().some((button) => button.callback_data === `edit:${draft.id}:tags`), true);
});

test("removes a draft if Telegram cannot deliver its card", async (context) => {
  const fixture = await setup(context);
  fixture.service.bot.api.config.use(async (previous, method, payload, signal) => {
    if (method === "sendMessage") throw new Error("Telegram delivery failed");
    return previous(method, payload, signal);
  });

  await assert.rejects(fixture.service.sendDraft(testVideo, testMetadata), /Telegram delivery failed/);
  assert.equal(await fixture.drafts.findByVideoId(testVideo.id), undefined);
});

test("authorizes commands by chat and handles /scan and /agent", async (context) => {
  const fixture = await setup(context);
  await fixture.service.bot.handleUpdate(messageUpdate(1, 99999, "/scan"));
  assert.equal(fixture.scanCalls, 0);

  await fixture.service.bot.handleUpdate(messageUpdate(2, 12345, "/scan"));
  assert.equal(fixture.scanCalls, 1);
  await fixture.service.bot.handleUpdate(messageUpdate(3, 12345, "/agent"));
  assert.match(
    String(fixture.telegramCalls.find((call) => call.body.text?.toString().includes("Current agent"))?.body.text),
    /openai/,
  );
  await fixture.service.bot.handleUpdate(messageUpdate(4, 12345, "/agent gemini"));
  assert.match(
    String(fixture.telegramCalls.at(-1)?.body.text),
    /switched to gemini/,
  );
  await fixture.service.bot.handleUpdate(messageUpdate(5, 12345, "/agent unknown"));
  assert.match(String(fixture.telegramCalls.at(-1)?.body.text), /Unsupported agent/);
});

test("publishes the supported command list when the bot starts", async (context) => {
  const fixture = await setup(context);
  let pollingStarted = false;
  context.mock.method(fixture.service.bot, "start", async () => {
    pollingStarted = true;
  });

  await fixture.service.start();

  const commands = fixture.telegramCalls.find((call) => call.method === "setMyCommands")?.body.commands;
  assert.deepEqual(commands, [
    { command: "scan", description: "Scan the channel for missing descriptions" },
    { command: "find", description: "Search channel videos by title, ID, or visibility" },
    { command: "agent", description: "Show or switch metadata agent" },
  ]);
  assert.equal(pollingStarted, true);
});

test("reports scan failures to the authorized chat", async (context) => {
  const fixture = await setup(context, { scanError: new Error("YouTube unavailable") });
  context.mock.method(console, "error", () => {});

  await fixture.service.bot.handleUpdate(messageUpdate(1, 12345, "/scan"));

  assert.match(String(fixture.telegramCalls.at(-1)?.body.text), /Scan failed: YouTube unavailable/);
});

test("approval updates YouTube and replaces the card with a success message", async (context) => {
  const fixture = await setup(context);
  const draft = testDraft();
  await fixture.drafts.save(draft);
  await fixture.service.bot.handleUpdate(
    callbackUpdate(1, draft.id, "approve:$draft"),
  );

  assert.deepEqual(fixture.youtubeCalls.map((call) => call.method), ["GET videos", "PUT videos"]);
  assert.equal(await fixture.drafts.get(draft.id), undefined);
  assert.match(String(fixture.telegramCalls.at(-1)?.body.text), /Published metadata/);
});

test("failed publishing retains the draft and reports the failure", async (context) => {
  const fixture = await setup(context, { youtubePutStatus: 503 });
  const draft = testDraft();
  await fixture.drafts.save(draft);
  context.mock.method(console, "error", () => {});

  await fixture.service.bot.handleUpdate(callbackUpdate(1, draft.id, "approve:$draft"));

  assert.ok(await fixture.drafts.get(draft.id));
  assert.match(String(fixture.telegramCalls.at(-1)?.body.text), /still available to retry/);
});

test("invalid callback data and expired drafts do not update YouTube", async (context) => {
  const fixture = await setup(context);
  await fixture.service.bot.handleUpdate(callbackUpdate(1, "bad-id", "approve:$draft"));
  await fixture.service.bot.handleUpdate(
    callbackUpdate(2, "00000000-0000-4000-8000-000000000099", "approve:$draft"),
  );
  assert.equal(fixture.youtubeCalls.length, 0);
});

test("reply-based edits update the draft and card without publishing", async (context) => {
  const fixture = await setup(context);
  const draft = testDraft();
  await fixture.drafts.save(draft);
  await fixture.service.bot.handleUpdate(callbackUpdate(1, draft.id, "edit:$draft:title"));
  const prompt = fixture.telegramCalls.find((call) => call.method === "sendMessage");
  assert.ok(prompt);
  const promptMessageId = fixture.getNextMessageId();

  await fixture.service.bot.handleUpdate(messageUpdate(2, 12345, "New reviewed title", promptMessageId));

  assert.equal((await fixture.drafts.get(draft.id))?.metadata.title, "New reviewed title");
  assert.equal(fixture.youtubeCalls.length, 0);
  const edit = fixture.telegramCalls.find((call) => call.method === "editMessageText");
  assert.match(String(edit?.body.text), /New reviewed title/);
});

test("invalid edit replies leave the prompt active for correction", async (context) => {
  const fixture = await setup(context);
  const draft = testDraft();
  await fixture.drafts.save(draft);
  await fixture.service.bot.handleUpdate(callbackUpdate(1, draft.id, "edit:$draft:title"));
  const promptMessageId = fixture.getNextMessageId();

  await fixture.service.bot.handleUpdate(messageUpdate(2, 12345, " ", promptMessageId));
  await fixture.service.bot.handleUpdate(messageUpdate(3, 12345, "A corrected title", promptMessageId));

  assert.equal((await fixture.drafts.get(draft.id))?.metadata.title, "A corrected title");
});

test("edits all metadata fields and supports clearing optional arrays", async (context) => {
  const fixture = await setup(context);
  const draft = testDraft();
  await fixture.drafts.save(draft);

  const edits: Array<[string, string]> = [
    ["title", "Updated title"],
    ["summary", "Updated summary"],
    ["chapters", "00:00 | Opening\n01:30 | Main topic"],
    ["hashtags", "#New #Hashtags"],
    ["tags", "first tag, second tag"],
  ];
  let updateId = 10;
  for (const [field, text] of edits) {
    await fixture.service.bot.handleUpdate(callbackUpdate(updateId++, draft.id, `edit:$draft:${field}`));
    const promptMessageId = fixture.getNextMessageId();
    await fixture.service.bot.handleUpdate(messageUpdate(updateId++, 12345, text, promptMessageId));
  }

  const edited = await fixture.drafts.get(draft.id);
  assert.ok(edited);
  assert.equal(edited.metadata.title, "Updated title");
  assert.equal(edited.metadata.summary, "Updated summary");
  assert.deepEqual(edited.metadata.chapters, [
    { timestamp: "00:00", title: "Opening" },
    { timestamp: "01:30", title: "Main topic" },
  ]);
  assert.deepEqual(edited.metadata.hashtags, ["#New", "#Hashtags"]);
  assert.deepEqual(edited.metadata.tags, ["first tag", "second tag"]);

  for (const field of ["chapters", "hashtags", "tags"]) {
    await fixture.service.bot.handleUpdate(callbackUpdate(updateId++, draft.id, `edit:$draft:${field}`));
    const promptMessageId = fixture.getNextMessageId();
    await fixture.service.bot.handleUpdate(messageUpdate(updateId++, 12345, "-", promptMessageId));
  }
  const cleared = await fixture.drafts.get(draft.id);
  assert.deepEqual(cleared?.metadata.chapters, []);
  assert.deepEqual(cleared?.metadata.hashtags, []);
  assert.deepEqual(cleared?.metadata.tags, []);
});

test("discards drafts and acknowledges stale callbacks", async (context) => {
  const fixture = await setup(context);
  const draft = testDraft();
  await fixture.drafts.save(draft);
  await fixture.service.bot.handleUpdate(callbackUpdate(1, draft.id, "cancel:$draft"));

  assert.equal(await fixture.drafts.get(draft.id), undefined);
  assert.match(String(fixture.telegramCalls.find((call) => call.method === "editMessageText")?.body.text), /discarded/);
});

test("ignores approval callbacks from unconfigured chats", async (context) => {
  const fixture = await setup(context);
  const draft = testDraft();
  await fixture.drafts.save(draft);

  await fixture.service.bot.handleUpdate(
    callbackUpdate(1, draft.id, "approve:$draft", 99999),
  );

  assert.equal(fixture.youtubeCalls.length, 0);
  assert.ok(await fixture.drafts.get(draft.id));
  assert.equal(
    fixture.telegramCalls.some((call) => call.method === "answerCallbackQuery"),
    true,
  );
});

test("guards concurrent approval callbacks from duplicate YouTube updates", async (context) => {
  let enteredUpdate: () => void = () => {};
  let releaseUpdate: () => void = () => {};
  const updateEntered = new Promise<void>((resolve) => { enteredUpdate = resolve; });
  const updateGate = new Promise<void>((resolve) => { releaseUpdate = resolve; });
  class BlockingYouTube extends RealYouTubeService {
    calls = 0;

    override async updateVideoMetadata(): Promise<void> {
      this.calls += 1;
      enteredUpdate();
      await updateGate;
    }
  }
  const blockingYoutube = new BlockingYouTube(testConfig());
  const fixture = await setup(context, { youtube: blockingYoutube });
  const draft = testDraft();
  await fixture.drafts.save(draft);

  const first = fixture.service.bot.handleUpdate(callbackUpdate(1, draft.id, "approve:$draft"));
  await updateEntered;
  await fixture.service.bot.handleUpdate(callbackUpdate(2, draft.id, "approve:$draft"));
  releaseUpdate();
  await first;

  assert.equal(blockingYoutube.calls, 1);
});

test("renders permanent error card without Retry and dismisses without updating YouTube", async (context) => {
  const fixture = await setup(context);
  const video: VideoCandidate = {
    ...testVideo,
    thumbnailUrl: "https://i.ytimg.com/vi/video-1/maxresdefault.jpg",
  };
  await fixture.service.sendErrorCard(video, {
    code: "video_unavailable",
    message: "The video is private.",
    retryable: false,
  });

  const sent = fixture.telegramCalls.find((call) => call.method === "sendMessage");
  assert.ok(sent);
  assert.equal(sent.body.parse_mode, "HTML");
  assert.match(String(sent.body.text), /https:\/\/www\.youtube\.com\/watch\?v=video-1/);
  assert.equal(
    (sent.body.link_preview_options as { url?: string; show_above_text?: boolean })?.url,
    "https://i.ytimg.com/vi/video-1/maxresdefault.jpg",
  );
  assert.match(String(sent.body.text), /video_unavailable/);
  const buttons = JSON.stringify(sent.body.reply_markup);
  assert.doesNotMatch(buttons, /retry:/);
  assert.match(buttons, /dismiss:/);

  const errorState = await fixture.drafts.findErrorByVideoId(video.id);
  assert.ok(errorState);

  await fixture.service.bot.handleUpdate(
    callbackUpdate(1, errorState.id, `dismiss:${errorState.id}`),
  );
  assert.equal(await fixture.drafts.getError(errorState.id), undefined);
  assert.equal(fixture.telegramCalls.some((call) => call.method === "deleteMessage"), true);
  assert.equal(fixture.youtubeCalls.length, 0);
});

test("enforces 3-retry limit on recoverable errors and removes Retry button when exhausted", async (context) => {
  context.mock.method(console, "error", () => {});
  let retryCalls = 0;
  const fixture = await setup(context, {
    onRetry: async () => {
      retryCalls += 1;
      throw new MetadataGenerationError({
        code: "generation_failed",
        message: "Still failing",
        retryable: true,
      });
    },
  });

  await fixture.service.sendErrorCard(testVideo, {
    code: "transcript_unavailable",
    message: "No transcript yet",
    retryable: true,
  });
  const errorState = await fixture.drafts.findErrorByVideoId(testVideo.id);
  assert.ok(errorState);

  for (let i = 1; i <= 4; i += 1) {
    await fixture.service.bot.handleUpdate(
      callbackUpdate(i, errorState.id, `retry:${errorState.id}`),
    );
  }

  assert.equal(retryCalls, 3);
  const updated = await fixture.drafts.getError(errorState.id);
  assert.equal(updated?.attempts, 3);
  const lastEdit = [...fixture.telegramCalls].reverse().find((call) => call.method === "editMessageText");
  assert.ok(lastEdit);
  assert.match(String(lastEdit.body.text), /0 of 3 remaining/);
  assert.doesNotMatch(JSON.stringify(lastEdit.body.reply_markup), /retry:/);
});

test("guards duplicate concurrent retries and defers retry-after windows", async (context) => {
  let enteredRetry: () => void = () => {};
  let releaseRetry: () => void = () => {};
  const retryEntered = new Promise<void>((resolve) => { enteredRetry = resolve; });
  const retryGate = new Promise<void>((resolve) => { releaseRetry = resolve; });
  let retryCalls = 0;
  const fixture = await setup(context, {
    onRetry: async () => {
      retryCalls += 1;
      enteredRetry();
      await retryGate;
      throw new MetadataGenerationError({
        code: "rate_limited",
        message: "Rate limited",
        retryable: true,
        retryAfterSeconds: 60,
      });
    },
  });

  await fixture.service.sendErrorCard(testVideo, {
    code: "generation_failed",
    message: "Temporary failure",
    retryable: true,
  });
  const errorState = await fixture.drafts.findErrorByVideoId(testVideo.id);
  assert.ok(errorState);

  const first = fixture.service.bot.handleUpdate(callbackUpdate(1, errorState.id, `retry:${errorState.id}`));
  await retryEntered;
  // Duplicate concurrent callback while in-flight
  await fixture.service.bot.handleUpdate(callbackUpdate(2, errorState.id, `retry:${errorState.id}`));
  releaseRetry();
  await first;

  assert.equal(retryCalls, 1);

  // Subsequent callback during retryAfter window is deferred without incrementing attempts
  await fixture.service.bot.handleUpdate(callbackUpdate(3, errorState.id, `retry:${errorState.id}`));
  assert.equal(retryCalls, 1);
  assert.equal((await fixture.drafts.getError(errorState.id))?.attempts, 1);
});

test("successful retry transitions error card to approval card and allows publishing", async (context) => {
  const fixture = await setup(context, {
    onRetry: async () => testMetadata,
  });

  await fixture.service.sendErrorCard(testVideo, {
    code: "generation_failed",
    message: "Temporary failure",
    retryable: true,
  });
  const errorState = await fixture.drafts.findErrorByVideoId(testVideo.id);
  assert.ok(errorState);

  await fixture.service.bot.handleUpdate(
    callbackUpdate(1, errorState.id, `retry:${errorState.id}`),
  );

  assert.equal(await fixture.drafts.getError(errorState.id), undefined);
  const draft = await fixture.drafts.findByVideoId(testVideo.id);
  assert.ok(draft);
  const editCall = [...fixture.telegramCalls].reverse().find((call) => call.method === "editMessageText");
  assert.ok(editCall);
  assert.equal(editCall.body.parse_mode, "HTML");
  assert.match(String(editCall.body.text), /YOUTUBE VIDEO • REVIEW/);
  assert.match(JSON.stringify(editCall.body.reply_markup), /approve:/);

  await fixture.service.bot.handleUpdate(
    callbackUpdate(2, draft.id, `approve:${draft.id}`),
  );
  assert.equal(fixture.youtubeCalls.some((call) => call.method.startsWith("PUT")), true);
  assert.equal(await fixture.drafts.get(draft.id), undefined);
});

test("registers Telegram webhook on start and handles webhook HTTP updates with secret token", async (context) => {
  const telegramCalls: Array<{ method: string; body: Record<string, unknown> }> = [];
  const telegramServer = await createLocalHttpServer(async (request, response) => {
    const body = await readJsonBody(request) as Record<string, unknown>;
    const method = (request.url ?? "").split("/").at(-1) ?? "";
    telegramCalls.push({ method, body });
    const result = method === "getMe"
      ? { id: 1, is_bot: true, first_name: "Test bot", username: "test_bot" }
      : true;
    sendJson(response, 200, { ok: true, result });
  });
  context.after(() => telegramServer.close());

  const config = testConfig();
  let scanCalls = 0;
  const service = new TelegramService(
    config.TELEGRAM_BOT_TOKEN,
    config.TELEGRAM_CHAT_ID,
    new MemoryDraftStore(),
    new RealYouTubeService(config, { apiRoot: telegramServer.url, auth: "key" }),
    new AgentFactory(config),
    async () => { scanCalls += 1; },
    telegramServer.url,
    undefined,
    { url: "https://bot.example.test/webhook", secretToken: "hook-secret" },
  );

  await service.start();
  const setWebhookCall = telegramCalls.find((call) => call.method === "setWebhook");
  assert.ok(setWebhookCall);
  assert.equal(setWebhookCall.body.url, "https://bot.example.test/webhook");
  assert.equal(setWebhookCall.body.secret_token, "hook-secret");

  const webhookServer = await createLocalHttpServer(async (request, response) => {
    await service.createWebhookHandler()(request, response);
  });
  context.after(() => webhookServer.close());

  const rejected = await fetch(webhookServer.url, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify(messageUpdate(1, 12345, "/scan")),
  });
  assert.equal(rejected.status, 401);
  assert.equal(scanCalls, 0);

  const accepted = await fetch(webhookServer.url, {
    method: "POST",
    headers: {
      "content-type": "application/json",
      "x-telegram-bot-api-secret-token": "hook-secret",
    },
    body: JSON.stringify(messageUpdate(2, 12345, "/scan")),
  });
  assert.equal(accepted.status, 200);
  assert.equal(scanCalls, 1);

  await service.stop();
});

test("polling start does not throw when createWebhookHandler is created without webhook mode", async (context) => {
  const telegramServer = await createLocalHttpServer(async (request, response) => {
    const method = (request.url ?? "").split("/").at(-1) ?? "";
    const result = method === "getMe"
      ? { id: 1, is_bot: true, first_name: "Test bot", username: "test_bot" }
      : method === "getUpdates"
      ? []
      : true;
    sendJson(response, 200, { ok: true, result });
  });
  context.after(() => telegramServer.close());

  const config = testConfig();
  const service = new TelegramService(
    config.TELEGRAM_BOT_TOKEN,
    config.TELEGRAM_CHAT_ID,
    new MemoryDraftStore(),
    new RealYouTubeService(config, { apiRoot: telegramServer.url, auth: "key" }),
    new AgentFactory(config),
    async () => {},
    telegramServer.url,
  );
  context.mock.method(console, "info", () => {});

  // Creating the lazy handler must not mark the bot as webhook-started.
  service.createWebhookHandler();
  await service.start();
  await service.stop();
});

test("ignores expired answerCallbackQuery errors without crashing the bot", async (context) => {
  const telegramServer = await createLocalHttpServer(async (request, response) => {
    const method = (request.url ?? "").split("/").at(-1) ?? "";
    if (method === "answerCallbackQuery") {
      sendJson(response, 400, {
        ok: false,
        error_code: 400,
        description: "Bad Request: query is too old and response timeout expired or query ID is invalid",
      });
      return;
    }
    const result = method === "getMe"
      ? { id: 1, is_bot: true, first_name: "Test bot", username: "test_bot" }
      : { message_id: 101, date: 1, chat: { id: 12345, type: "private" }, text: "ok" };
    sendJson(response, 200, { ok: true, result });
  });
  context.after(() => telegramServer.close());

  const config = testConfig();
  const drafts = new MemoryDraftStore();
  const service = new TelegramService(
    config.TELEGRAM_BOT_TOKEN,
    config.TELEGRAM_CHAT_ID,
    drafts,
    new RealYouTubeService(config, { apiRoot: telegramServer.url, auth: "key" }),
    new AgentFactory(config),
    async () => {},
    telegramServer.url,
  );
  await service.bot.init();
  context.mock.method(console, "warn", () => {});

  const draft = testDraft();
  await drafts.save(draft);

  await service.bot.handleUpdate(callbackUpdate(1, draft.id, `cancel:${draft.id}`));
  assert.equal(await drafts.get(draft.id), undefined);
});

test("distinguishes Shorts from long videos with HTML styling, thumbnail previews, and chapter controls", async (context) => {
  const fixture = await setup(context);
  const shortVideo: VideoCandidate = {
    ...testVideo,
    id: "short-1",
    title: "Topic - Series Part 1 - Speaker <Live> - 2026-12-05",
    url: "https://www.youtube.com/watch?v=short-1",
    thumbnailUrl: "https://i.ytimg.com/vi/short-1/maxresdefault.jpg",
    durationSeconds: 45,
  };
  await fixture.service.sendDraft(shortVideo, { ...testMetadata, title: shortVideo.title, chapters: [] });

  const shortCall = fixture.telegramCalls.find((call) => call.method === "sendMessage");
  assert.ok(shortCall);
  assert.equal(shortCall.body.parse_mode, "HTML");
  assert.match(String(shortCall.body.text), /YOUTUBE SHORT • REVIEW/);
  assert.match(String(shortCall.body.text), /\(45s\)/);
  assert.match(String(shortCall.body.text), /Speaker &lt;Live&gt;/);
  assert.doesNotMatch(String(shortCall.body.text), /<b>Chapters<\/b>/);
  assert.doesNotMatch(JSON.stringify(shortCall.body.reply_markup), /:chapters/);
  assert.equal(
    (shortCall.body.link_preview_options as { url?: string; prefer_large_media?: boolean })?.url,
    "https://i.ytimg.com/vi/short-1/maxresdefault.jpg",
  );

  const longVideo: VideoCandidate = {
    ...testVideo,
    id: "long-1",
    url: "https://www.youtube.com/watch?v=long-1",
    durationSeconds: 900,
  };
  await fixture.service.sendDraft(longVideo, testMetadata);
  const longCall = fixture.telegramCalls.filter((call) => call.method === "sendMessage").at(-1);
  assert.ok(longCall);
  assert.equal(
    (longCall.body.link_preview_options as { url?: string })?.url,
    "https://www.youtube.com/watch?v=long-1",
  );
  assert.match(String(longCall.body.text), /YOUTUBE VIDEO • REVIEW/);
  assert.match(String(longCall.body.text), /\(15m 0s\)/);
  assert.match(String(longCall.body.text), /<b>Chapters<\/b>/);
  assert.match(JSON.stringify(longCall.body.reply_markup), /:chapters/);
});

test("/find retrieves non-public videos, opens an editable card, updates visibility, and publishes", async (context) => {
  const youtubeServer = await createLocalHttpServer(async (request, response) => {
    const url = new URL(request.url ?? "/", "http://localhost");
    if (request.method === "GET" && url.pathname.endsWith("/channels")) {
      sendJson(response, 200, {
        items: [{ contentDetails: { relatedPlaylists: { uploads: "uploads-1" } } }],
      });
      return;
    }
    if (request.method === "GET" && url.pathname.endsWith("/playlistItems")) {
      sendJson(response, 200, {
        items: [{ snippet: { resourceId: { videoId: "priv-1" } } }],
      });
      return;
    }
    if (request.method === "GET" && url.pathname.endsWith("/videos")) {
      sendJson(response, 200, {
        items: [{
          id: "priv-1",
          snippet: {
            title: "Topic - Series - Speaker - 2026-12-05",
            description: "Existing summary.",
            categoryId: "22",
            tags: ["topic"],
          },
          status: { privacyStatus: "private", embeddable: true },
          contentDetails: { duration: "PT12M0S" },
        }],
      });
      return;
    }
    if (request.method === "PUT" && url.pathname.endsWith("/videos")) {
      const update = await readJsonBody(request) as {
        id: string;
        snippet: { title: string; description: string };
        status?: { privacyStatus?: string };
      };
      sendJson(response, 200, { id: update.id, snippet: update.snippet, status: update.status });
      return;
    }
    sendJson(response, 404, { error: "not found" });
  });
  context.after(() => youtubeServer.close());

  const config = testConfig();
  const youtube = new RealYouTubeService(config, { apiRoot: youtubeServer.url, auth: "local-test-key" });
  const fixture = await setup(context, { youtube });

  await fixture.service.bot.handleUpdate(messageUpdate(1, 12345, "/find private Topic"));
  const searchReply = fixture.telegramCalls.find((call) => call.method === "sendMessage");
  assert.ok(searchReply);
  assert.match(String(searchReply.body.text), /Found 1 video/);
  assert.match(JSON.stringify(searchReply.body.reply_markup), /open:priv-1/);

  await fixture.service.bot.handleUpdate(callbackUpdate(2, "priv-1", "open:priv-1"));
  const draft = await fixture.drafts.findByVideoId("priv-1");
  assert.ok(draft);
  assert.equal(draft.privacyStatus, "private");
  const openedCard = [...fixture.telegramCalls].reverse().find((call) => call.method === "sendMessage");
  assert.ok(openedCard);
  assert.match(String(openedCard.body.text), /🔒 Private/);
  assert.match(JSON.stringify(openedCard.body.reply_markup), /vis:/);

  await fixture.service.bot.handleUpdate(callbackUpdate(3, draft.id, `vis:${draft.id}`));
  await fixture.service.bot.handleUpdate(callbackUpdate(4, draft.id, `setvis:${draft.id}:public`));
  assert.equal((await fixture.drafts.get(draft.id))?.privacyStatus, "public");

  await fixture.service.bot.handleUpdate(callbackUpdate(5, draft.id, `approve:${draft.id}`));
  assert.equal(await fixture.drafts.get(draft.id), undefined);
  const edited = [...fixture.telegramCalls].reverse().find((call) => call.method === "editMessageText");
  assert.match(String(edited?.body.text), /Published metadata/);
});
