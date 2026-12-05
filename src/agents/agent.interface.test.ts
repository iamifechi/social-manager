import assert from "node:assert/strict";
import test from "node:test";
import {
  buildAgentPrompt,
  buildVideoUrlPrompt,
  compactSrt,
  parseMetadataResponse,
} from "./agent.interface.js";
import { testVideo } from "../test-utils/fixtures.js";

test("compacts SRT cues while preserving timestamps and readable text", () => {
  const transcript = compactSrt("\uFEFF1\r\n00:00:01,000 --> 00:00:03,000\r\nHello <i>there</i>!\r\n");
  assert.equal(transcript, "[00:00:01] Hello there!");
});

test("rejects caption data without valid timestamped SRT cues", () => {
  assert.throws(() => compactSrt("No captions here"), /valid SRT cues/);
});

test("builds a prompt containing video context and the compacted transcript", () => {
  const prompt = buildAgentPrompt(testVideo, "[00:00:01] Spoken words");
  assert.match(prompt, /Original video title/);
  assert.match(prompt, /\[00:00:01\] Spoken words/);
  assert.match(prompt, /Return JSON only/);
});

test("parses fenced agent JSON and enforces the metadata schema", () => {
  const metadata = parseMetadataResponse(`\`\`\`json
{"title":"A title","summary":"A summary","chapters":[],"hashtags":["#Example"],"tags":["example"]}
\`\`\``);
  assert.equal(metadata.title, "A title");
  assert.throws(
    () => parseMetadataResponse('{"title":"missing fields"}'),
    /Required/,
  );
  assert.throws(() => parseMetadataResponse("not JSON"), /invalid JSON/i);
});

test("instructs the model to omit chapters for videos shorter than 10 minutes", () => {
  const shortVideo = { ...testVideo, durationSeconds: 599 };
  const longVideo = { ...testVideo, durationSeconds: 600 };

  assert.match(buildAgentPrompt(shortVideo, "transcript"), /shorter than 10 minutes.*\[\]/);
  assert.match(buildVideoUrlPrompt(shortVideo), /shorter than 10 minutes.*\[\]/);
  assert.doesNotMatch(buildAgentPrompt(longVideo, "transcript"), /shorter than 10 minutes/);
  assert.doesNotMatch(buildVideoUrlPrompt(longVideo), /shorter than 10 minutes/);
});

test("prompts include speaker channel social-manager tone and title-preservation rule", () => {
  const agentPrompt = buildAgentPrompt(testVideo, "transcript");
  const urlPrompt = buildVideoUrlPrompt(testVideo);
  for (const prompt of [agentPrompt, urlPrompt]) {
    assert.match(prompt, /social media manager/i);
    assert.match(prompt, /Preserve the exact supplied video title unchanged/i);
  }
});
