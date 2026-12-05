import type { VideoMetadata } from "../types/metadata.js";

/**
 * Formats approved metadata into a YouTube description (summary, optional Chapters
 * section, and optional hashtags) while enforcing YouTube's 5,000-character cap.
 */
export function formatDescription(metadata: VideoMetadata): string {
  const sections = [metadata.summary.trim()];
  if (metadata.chapters.length > 0) {
    sections.push([
      "Chapters",
      ...metadata.chapters.map(({ timestamp, title }) => `${timestamp} ${title}`),
    ].join("\n"));
  }
  if (metadata.hashtags.length > 0) sections.push(metadata.hashtags.join(" "));

  const description = sections.join("\n\n");
  if (description.length > 5000) {
    throw new Error("Formatted description exceeds YouTube's 5,000-character limit");
  }
  return description;
}

/**
 * Parses an existing YouTube video's title, description, and tags into an editable
 * {@link VideoMetadata} object (extracting `Chapters` and hashtag lines when present).
 */
export function parseDescriptionToMetadata(
  title: string,
  description: string,
  tags: string[] = [],
): VideoMetadata {
  const blocks = description
    .trim()
    .split(/\r?\n\s*\r?\n/)
    .map((block) => block.trim())
    .filter(Boolean);

  const chapters: VideoMetadata["chapters"] = [];
  let hashtags: string[] = [];
  const summaryBlocks: string[] = [];

  for (const block of blocks) {
    const lines = block.split(/\r?\n/).map((line) => line.trim()).filter(Boolean);
    if (lines[0]?.toLowerCase() === "chapters" && lines.length > 1) {
      let allMatched = true;
      const parsedChapters: VideoMetadata["chapters"] = [];
      for (const line of lines.slice(1)) {
        const match = line.match(/^((?:\d{1,2}:)?[0-5]\d:[0-5]\d)\s+(.+)$/);
        if (!match) {
          allMatched = false;
          break;
        }
        parsedChapters.push({ timestamp: match[1]!, title: match[2]!.trim().slice(0, 100) });
      }
      if (allMatched && parsedChapters.length > 0) {
        chapters.push(...parsedChapters.slice(0, 100));
        continue;
      }
    }

    if (
      lines.length === 1
      && lines[0]!.split(/\s+/).every((token) => /^#[\p{L}\p{N}_]+$/u.test(token))
    ) {
      hashtags = lines[0]!.split(/\s+/).slice(0, 15);
      continue;
    }

    summaryBlocks.push(block);
  }

  const rawSummary = summaryBlocks.join("\n\n").trim();
  return {
    title: title.trim().slice(0, 100) || "Untitled video",
    summary: (rawSummary || "(no description yet)").slice(0, 4500),
    chapters,
    hashtags,
    tags: tags.map((tag) => tag.trim()).filter(Boolean).slice(0, 30),
  };
}
