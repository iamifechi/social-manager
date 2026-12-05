import assert from "node:assert/strict";
import test from "node:test";
import { MemoryDraftStore } from "./draft.store.js";
import { testDraft, testVideo } from "../test-utils/fixtures.js";
import type { VideoErrorState } from "../types/metadata.js";

test("saves independent copies and finds pending drafts by video ID", async () => {
  const store = new MemoryDraftStore();
  const draft = testDraft();
  await store.save(draft);

  draft.metadata.title = "mutated input";
  const loaded = await store.get(draft.id);
  assert.equal(loaded?.metadata.title, "Reviewed title");

  if (!loaded) throw new Error("Expected saved draft");
  loaded.metadata.title = "mutated output";
  assert.equal((await store.findByVideoId("video-1"))?.metadata.title, "Reviewed title");
});

test("removes drafts and returns undefined for missing records", async () => {
  const store = new MemoryDraftStore();
  await store.save(testDraft());
  await store.remove(testDraft().id);
  assert.equal(await store.get(testDraft().id), undefined);
  assert.equal(await store.findByVideoId("video-1"), undefined);
});

test("saves, clones, finds, and removes video error states", async () => {
  const store = new MemoryDraftStore();
  const state: VideoErrorState = {
    id: "00000000-0000-4000-8000-000000000099",
    video: structuredClone(testVideo),
    error: { code: "generation_failed", message: "Temporary error", retryable: true },
    attempts: 1,
    maxAttempts: 3,
    updatedAt: "2026-01-01T00:00:00.000Z",
  };
  await store.saveError(state);
  state.attempts = 99;
  assert.equal((await store.getError(state.id))?.attempts, 1);
  assert.equal((await store.findErrorByVideoId(testVideo.id))?.id, state.id);
  await store.removeError(state.id);
  assert.equal(await store.getError(state.id), undefined);
  assert.equal(await store.findErrorByVideoId(testVideo.id), undefined);
});
