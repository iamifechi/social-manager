import assert from "node:assert/strict";
import test from "node:test";
import { isShortCandidate, metadataSchema, normalizeMetadataForVideo } from "./metadata.js";
import { testMetadata, testVideo } from "../test-utils/fixtures.js";

test("accepts valid YouTube metadata", () => {
  assert.deepEqual(metadataSchema.parse(testMetadata), testMetadata);
});

test("normalizes common AI chapter timestamp formats while rejecting invalid seconds", () => {
  const parsed = metadataSchema.parse({
    ...testMetadata,
    chapters: [
      { timestamp: "5:30", title: "Single-digit minute" },
      { timestamp: "[12:04.500]", title: "Bracketed with ms" },
      { timestamp: "1:02:03", title: "Single-digit hour" },
      { timestamp: "65:10", title: "Minutes >= 60" },
    ],
  });
  assert.deepEqual(parsed.chapters, [
    { timestamp: "05:30", title: "Single-digit minute" },
    { timestamp: "12:04", title: "Bracketed with ms" },
    { timestamp: "01:02:03", title: "Single-digit hour" },
    { timestamp: "01:05:10", title: "Minutes >= 60" },
  ]);
});

test("rejects invalid title lengths, chapter times, hashtags, and excess tag length", () => {
  assert.equal(metadataSchema.safeParse({ ...testMetadata, title: "" }).success, false);
  assert.equal(
    metadataSchema.safeParse({
      ...testMetadata,
      chapters: [{ timestamp: "1:99", title: "Invalid time" }],
    }).success,
    false,
  );
  assert.equal(
    metadataSchema.safeParse({ ...testMetadata, hashtags: ["missing-hash"] }).success,
    false,
  );
  assert.equal(
    metadataSchema.safeParse({ ...testMetadata, tags: ["x".repeat(501)] }).success,
    false,
  );
});

test("preserves original video title and strips chapters for videos shorter than 10 minutes", () => {
  const shortVideo = {
    ...testVideo,
    title: "Faith - Grace Series Part 2 - John Doe - 2026-12-01",
    durationSeconds: 599,
  };
  const exactTenMinVideo = {
    ...testVideo,
    title: "Faith - Grace Series Part 3 - John Doe - 2026-12-02",
    durationSeconds: 600,
  };

  const normalizedShort = normalizeMetadataForVideo(testMetadata, shortVideo);
  assert.equal(normalizedShort.title, shortVideo.title);
  assert.deepEqual(normalizedShort.chapters, []);

  const normalizedLong = normalizeMetadataForVideo(testMetadata, exactTenMinVideo);
  assert.equal(normalizedLong.title, exactTenMinVideo.title);
  assert.deepEqual(normalizedLong.chapters, testMetadata.chapters);

  assert.equal(isShortCandidate({ ...testVideo, durationSeconds: 45 }), true);
  assert.equal(isShortCandidate({ ...testVideo, url: "https://www.youtube.com/shorts/abc123", durationSeconds: 90 }), true);
  assert.equal(isShortCandidate({ ...testVideo, durationSeconds: 120 }), false);
});
