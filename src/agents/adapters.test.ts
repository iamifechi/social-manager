import assert from "node:assert/strict";
import test from "node:test";
import { AgentFactory } from "./agent.factory.js";
import { MetadataGenerationError } from "./agent.interface.js";
import { CustomAdapter } from "./custom.adapter.js";
import { GeminiAdapter } from "./gemini.adapter.js";
import { OpenAIAdapter } from "./openai.adapter.js";
import { createLocalHttpServer, readJsonBody, sendJson } from "../test-utils/http-server.js";
import { testConfig, testMetadata, testVideo } from "../test-utils/fixtures.js";

const encodedMetadata = JSON.stringify(testMetadata);

test("OpenAI-compatible adapter sends the prompt and validates completion JSON", async (context) => {
  const requests: Array<{ path: string; body: unknown; authorization: string | undefined }> = [];
  const server = await createLocalHttpServer(async (request, response) => {
    requests.push({
      path: request.url ?? "",
      body: await readJsonBody(request),
      authorization: request.headers.authorization,
    });
    sendJson(response, 200, {
      id: "completion-1",
      object: "chat.completion",
      created: 1,
      model: "test-model",
      choices: [{
        index: 0,
        message: { role: "assistant", content: encodedMetadata },
        finish_reason: "stop",
      }],
    });
  });
  context.after(() => server.close());

  const agent = new OpenAIAdapter(testConfig({
    OPENAI_API_KEY: "local-test-key",
    OPENAI_BASE_URL: `${server.url}/v1`,
  }));
  const result = await agent.generate(testVideo, "[00:00:01] Transcript");

  assert.deepEqual(result, testMetadata);
  assert.equal(requests[0]?.path, "/v1/chat/completions");
  assert.equal(requests[0]?.authorization, "Bearer local-test-key");
  assert.match(JSON.stringify(requests[0]?.body), /Transcript/);
});

test("OpenAI-compatible adapter rejects invalid model JSON and API failures", async (context) => {
  let responseStatus = 200;
  const server = await createLocalHttpServer(async (_request, response) => {
    if (responseStatus !== 200) {
      sendJson(response, responseStatus, { error: { message: "provider unavailable" } });
      return;
    }
    sendJson(response, 200, {
      choices: [{ message: { content: "not JSON" } }],
    });
  });
  context.after(() => server.close());
  const agent = new OpenAIAdapter(testConfig({
    OPENAI_API_KEY: "local-test-key",
    OPENAI_BASE_URL: `${server.url}/v1`,
  }));

  await assert.rejects(agent.generate(testVideo, "transcript"), /invalid JSON/i);
  responseStatus = 400;
  await assert.rejects(agent.generate(testVideo, "transcript"));
});

test("Gemini adapter posts to the configured model endpoint and validates its response", async (context) => {
  const requests: Array<{ path: string; body: unknown }> = [];
  const server = await createLocalHttpServer(async (request, response) => {
    requests.push({ path: request.url ?? "", body: await readJsonBody(request) });
    sendJson(response, 200, {
      candidates: [{ content: { parts: [{ text: encodedMetadata }] } }],
    });
  });
  context.after(() => server.close());
  const fetcher: typeof fetch = (input, init) => {
    const requestedUrl = input instanceof Request ? input.url : input.toString();
    const parsedUrl = new URL(requestedUrl);
    return fetch(new URL(`${parsedUrl.pathname}${parsedUrl.search}`, server.url), init);
  };
  const agent = new GeminiAdapter(testConfig({ GEMINI_API_KEY: "local-gemini-key" }), fetcher);

  assert.deepEqual(await agent.generate(testVideo, "transcript"), testMetadata);
  assert.equal(requests[0]?.path, "/v1beta/models/gemini-2.0-flash:generateContent?key=local-gemini-key");
  assert.match(JSON.stringify(requests[0]?.body), /transcript/);
});

test("Gemini adapter surfaces HTTP and malformed response errors", async (context) => {
  let mode: "error" | "malformed" = "error";
  const server = await createLocalHttpServer(async (_request, response) => {
    if (mode === "error") {
      sendJson(response, 503, { error: { message: "offline" } });
    } else {
      sendJson(response, 200, { candidates: "invalid" });
    }
  });
  context.after(() => server.close());
  const fetcher: typeof fetch = (input, init) => {
    const requestedUrl = input instanceof Request ? input.url : input.toString();
    const parsedUrl = new URL(requestedUrl);
    return fetch(new URL(`${parsedUrl.pathname}${parsedUrl.search}`, server.url), init);
  };
  const agent = new GeminiAdapter(testConfig({ GEMINI_API_KEY: "local-gemini-key" }), fetcher);

  await assert.rejects(agent.generate(testVideo, "transcript"), /HTTP 503/);
  mode = "malformed";
  await assert.rejects(agent.generate(testVideo, "transcript"));
});

test("custom adapter sends bearer auth and accepts direct or wrapped metadata", async (context) => {
  let responseBody: unknown = { metadata: testMetadata };
  let authorization: string | undefined;
  let requestBody: unknown;
  const server = await createLocalHttpServer(async (request, response) => {
    authorization = request.headers.authorization;
    requestBody = await readJsonBody(request);
    sendJson(response, 200, responseBody);
  });
  context.after(() => server.close());
  const agent = new CustomAdapter(testConfig({
    CUSTOM_AGENT_URL: `${server.url}/metadata`,
    CUSTOM_AGENT_TOKEN: "local-secret",
  }));

  assert.deepEqual(await agent.generate(testVideo, "transcript"), testMetadata);
  assert.equal(authorization, "Bearer local-secret");
  assert.match(JSON.stringify(requestBody), /transcript/);
  responseBody = testMetadata;
  assert.deepEqual(await agent.generate(testVideo, "transcript"), testMetadata);
});

test("custom adapter rejects upstream and schema errors", async (context) => {
  let status = 200;
  let body: unknown = { metadata: { title: "incomplete" } };
  const server = await createLocalHttpServer(async (_request, response) => sendJson(response, status, body));
  context.after(() => server.close());
  const agent = new CustomAdapter(testConfig({ CUSTOM_AGENT_URL: server.url }));

  await assert.rejects(agent.generate(testVideo, "transcript"), /Required/);
  status = 502;
  body = { message: "upstream down" };
  await assert.rejects(agent.generate(testVideo, "transcript"), /HTTP 502/);
  status = 429;
  await assert.rejects(
    agent.generate(testVideo, "transcript"),
    (err: unknown) => err instanceof MetadataGenerationError && err.info.code === "rate_limited" && err.info.retryable === true,
  );
});

test("agent factory validates providers and supports runtime switching", () => {
  const factory = new AgentFactory(testConfig({
    OPENAI_API_KEY: "configured",
    GEMINI_API_KEY: "configured",
    CUSTOM_AGENT_URL: "https://agent.example.test",
  }));
  assert.equal(factory.currentProvider, "openai");
  assert.equal(factory.create("gemini").provider, "gemini");
  assert.equal(factory.setProvider("custom"), "custom");
  assert.equal(factory.create().provider, "custom");
  assert.throws(() => factory.create("unknown"), /Unsupported agent/);
});

test("Gemini generateFromUrl posts to Interactions API and parses discriminated success result", async (context) => {
  const requests: Array<{ path: string; apiKey: string | null; body: unknown }> = [];
  const server = await createLocalHttpServer(async (request, response) => {
    requests.push({
      path: request.url ?? "",
      apiKey: typeof request.headers["x-goog-api-key"] === "string" ? request.headers["x-goog-api-key"] : null,
      body: await readJsonBody(request),
    });
    sendJson(response, 200, {
      id: "int-1",
      status: "completed",
      steps: [
        { type: "thought", signature: "sig" },
        {
          type: "model_output",
          content: [
            { type: "text", text: JSON.stringify({ status: "success", metadata: testMetadata }) },
          ],
        },
      ],
    });
  });
  context.after(() => server.close());
  const fetcher: typeof fetch = (input, init) => {
    const requestedUrl = input instanceof Request ? input.url : input.toString();
    const parsedUrl = new URL(requestedUrl);
    return fetch(new URL(`${parsedUrl.pathname}${parsedUrl.search}`, server.url), init);
  };
  const agent = new GeminiAdapter(testConfig({
    GEMINI_API_KEY: "local-gemini-key",
    GEMINI_MODEL: "gemini-3.5-flash",
  }), fetcher);

  const result = await agent.generateFromUrl(testVideo);
  assert.deepEqual(result, testMetadata);
  assert.equal(requests[0]?.path, "/v1beta/interactions");
  assert.equal(requests[0]?.apiKey, "local-gemini-key");
  assert.deepEqual(requests[0]?.body, {
    model: "gemini-3.5-flash",
    input: [
      { type: "text", text: (requests[0]?.body as { input: Array<{ text: string }> }).input[0]?.text },
      { type: "video", uri: testVideo.url },
    ],
  });
});

test("Gemini generateFromUrl maps declared errors, HTTP failures, and malformed JSON to MetadataGenerationError", async (context) => {
  let status = 200;
  let headers: Record<string, string> = {};
  let body: unknown = {};
  const server = await createLocalHttpServer(async (_request, response) => {
    for (const [key, value] of Object.entries(headers)) response.setHeader(key, value);
    sendJson(response, status, body);
  });
  context.after(() => server.close());
  const fetcher: typeof fetch = (input, init) => {
    const requestedUrl = input instanceof Request ? input.url : input.toString();
    const parsedUrl = new URL(requestedUrl);
    return fetch(new URL(`${parsedUrl.pathname}${parsedUrl.search}`, server.url), init);
  };
  const agent = new GeminiAdapter(testConfig({ GEMINI_API_KEY: "secret-key" }), fetcher);

  // Declared permanent error with sensitive query parameter redacted
  body = {
    outputs: [{
      type: "text",
      text: JSON.stringify({
        status: "error",
        error: { code: "video_unavailable", message: "Private video at https://x.test?key=secret-key" },
      }),
    }],
  };
  await assert.rejects(
    agent.generateFromUrl(testVideo),
    (err: unknown) => {
      assert.ok(err instanceof MetadataGenerationError);
      assert.equal(err.info.code, "video_unavailable");
      assert.equal(err.info.retryable, false);
      assert.doesNotMatch(err.info.message, /secret-key/);
      return true;
    },
  );

  // Declared recoverable error
  body = {
    output_text: JSON.stringify({
      status: "error",
      error: { code: "transcript_unavailable", message: "No speech detected" },
    }),
  };
  await assert.rejects(
    agent.generateFromUrl(testVideo),
    (err: unknown) => err instanceof MetadataGenerationError
      && err.info.code === "transcript_unavailable"
      && err.info.retryable === true,
  );

  // HTTP 429 rate limit with Retry-After
  status = 429;
  headers = { "retry-after": "45" };
  body = { error: { status: "RESOURCE_EXHAUSTED", message: "Too many requests" } };
  await assert.rejects(
    agent.generateFromUrl(testVideo),
    (err: unknown) => err instanceof MetadataGenerationError
      && err.info.code === "rate_limited"
      && err.info.retryable === true
      && err.info.retryAfterSeconds === 45,
  );

  // HTTP 403 quota exhausted (non-retryable)
  status = 403;
  headers = {};
  body = { error: { status: "PERMISSION_DENIED", message: "Daily quota exceeded" } };
  await assert.rejects(
    agent.generateFromUrl(testVideo),
    (err: unknown) => err instanceof MetadataGenerationError
      && err.info.code === "quota_exhausted"
      && err.info.retryable === false,
  );

  // HTTP 503 server error (retryable)
  status = 503;
  body = { error: { message: "Backend unavailable" } };
  await assert.rejects(
    agent.generateFromUrl(testVideo),
    (err: unknown) => err instanceof MetadataGenerationError
      && err.info.code === "provider_error"
      && err.info.retryable === true,
  );

  // Invalid JSON from model (retryable generation_failed)
  status = 200;
  body = { output_text: "not-valid-json" };
  await assert.rejects(
    agent.generateFromUrl(testVideo),
    (err: unknown) => err instanceof MetadataGenerationError
      && err.info.code === "generation_failed"
      && err.info.retryable === true,
  );
});
