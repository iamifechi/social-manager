import assert from "node:assert/strict";
import test from "node:test";
import { formatDescription, parseDescriptionToMetadata } from "./description.js";
import { metadataSchema } from "../types/metadata.js";
import { testMetadata } from "../test-utils/fixtures.js";

test("formats summary, chapters, and hashtags for YouTube", () => {
  const metadata = metadataSchema.parse({
    title: "A title",
    summary: "A summary",
    chapters: [{ timestamp: "00:00", title: "Introduction" }],
    hashtags: ["#Example"],
    tags: ["example"],
  });
  assert.equal(
    formatDescription(metadata),
    "A summary\n\nChapters\n00:00 Introduction\n\n#Example",
  );
});

test("omits empty optional sections and enforces YouTube's description limit", () => {
  assert.equal(
    formatDescription({ ...testMetadata, chapters: [], hashtags: [] }),
    "Reviewed summary.",
  );
  assert.throws(
    () => formatDescription({ ...testMetadata, summary: "x".repeat(5001) }),
    /5,000-character limit/,
  );
});

test("parses existing YouTube descriptions back into editable metadata", () => {
  const formatted = formatDescription(testMetadata);
  const parsed = parseDescriptionToMetadata(testMetadata.title, formatted, testMetadata.tags);
  assert.deepEqual(parsed, testMetadata);

  const blank = parseDescriptionToMetadata("Video Title", "", ["tag1"]);
  assert.equal(blank.title, "Video Title");
  assert.equal(blank.summary, "(no description yet)");
  assert.deepEqual(blank.tags, ["tag1"]);
});
