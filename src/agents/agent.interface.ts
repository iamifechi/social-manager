import {
  agentResultSchema,
  metadataSchema,
  MIN_CHAPTER_VIDEO_DURATION_SECONDS,
  type AgentErrorCode,
  type AgentResult,
  type MetadataErrorInfo,
  type VideoCandidate,
  type VideoMetadata,
} from "../types/metadata.js";

/** Supported AI metadata provider identifiers. */
export type AgentProvider = "openai" | "gemini" | "custom";

/** Common contract implemented by all metadata-generation adapters. */
export interface MetadataAgent {
  readonly provider: AgentProvider;
  /** Generates metadata from a video candidate and its compacted SRT transcript. */
  generate(video: VideoCandidate, srtTranscript: string): Promise<VideoMetadata>;
  /** Optional direct-URL generation path (e.g., Gemini Interactions API) that skips caption downloads. */
  generateFromUrl?(video: VideoCandidate): Promise<VideoMetadata>;
}

/** Typed application error carrying sanitized, retryability-classified failure metadata. */
export class MetadataGenerationError extends Error {
  readonly info: MetadataErrorInfo;

  constructor(info: MetadataErrorInfo, options?: { cause?: unknown }) {
    super(info.message, options);
    this.name = "MetadataGenerationError";
    this.info = info;
  }
}

export const METADATA_PROMPT = `You are a social media manager writing for the speaker's official YouTube channel. Produce accurate, searchable metadata using only details supported by the video transcript. Do not invent names, claims, links, or events.

Tone & rules:
- Write "summary" in a professional yet approachable, conversational voice—like a social media manager sharing a short, engaging excerpt of what the speaker shared in the video (not overly formal or stiff).
- Preserve the exact supplied video title unchanged in "title" (titles typically follow [TOPIC] - [SERIES] [PART NUMBER] - [SPEAKER] - [DATE]).
- Chapters must use transcript timestamps in chronological order. If there is not enough evidence for a chapter or hashtag, omit it.

Return one JSON object with exactly these fields:
{
  "title": "exact supplied video title (max 100 characters)",
  "summary": "engaging excerpt of what the speaker shared (max 4500 characters)",
  "chapters": [{"timestamp": "MM:SS", "title": "chapter title"}],
  "hashtags": ["#RelevantHashtag"],
  "tags": ["search phrase"]
}

Return JSON only.`;

function chapterDurationInstruction(video: VideoCandidate): string {
  if (video.durationSeconds !== undefined && video.durationSeconds < MIN_CHAPTER_VIDEO_DURATION_SECONDS) {
    return "\n\nThis video is shorter than 10 minutes; return an empty array [] for \"chapters\".";
  }
  return "";
}

/** Builds the prompt for transcript-based metadata adapters (`openai`, `custom`, legacy `gemini`). */
export function buildAgentPrompt(video: VideoCandidate, transcript: string): string {
  return `${METADATA_PROMPT}${chapterDurationInstruction(video)}

Video title: ${video.title}
Video ID: ${video.id}

Timestamped transcript:
${transcript}`;
}

/** Builds the prompt for URL-based video analysis using the discriminated success/error schema. */
export function buildVideoUrlPrompt(video: VideoCandidate): string {
  return `You are a social media manager writing for the speaker's official YouTube channel. Analyze the supplied YouTube video and produce accurate, searchable metadata using only details supported by the video itself. Do not invent names, claims, links, or events.

Video title: ${video.title}
Video ID: ${video.id}
Video URL: ${video.url}

Tone & rules:
- Write "summary" in a professional yet approachable, conversational voice—like a social media manager sharing a short, engaging excerpt of what the speaker shared in the video (not overly formal or stiff).
- Preserve the exact supplied video title unchanged in "title" (titles typically follow [TOPIC] - [SERIES] [PART NUMBER] - [SPEAKER] - [DATE]).
- Chapters must use video timestamps in chronological order.

Return JSON only matching one of these two shapes:
1) On success:
{
  "status": "success",
  "metadata": {
    "title": "exact supplied video title (max 100 characters)",
    "summary": "engaging excerpt of what the speaker shared (max 4500 characters)",
    "chapters": [{"timestamp": "MM:SS", "title": "chapter title"}],
    "hashtags": ["#RelevantHashtag"],
    "tags": ["search phrase"]
  }
}

2) If the video cannot be analyzed:
{
  "status": "error",
  "error": {
    "code": "transcript_unavailable" | "video_unavailable" | "unsupported_video" | "generation_failed",
    "message": "concise explanation"
  }
}

Return JSON only.${chapterDurationInstruction(video)}`;
}

/** Parses numeric or HTTP-date `Retry-After` headers into positive wait seconds. */
export function parseRetryAfterSeconds(header: string | null | undefined): number | undefined {
  if (!header) return undefined;
  const trimmed = header.trim();
  if (/^\d+$/.test(trimmed)) {
    const seconds = Number(trimmed);
    return seconds > 0 ? seconds : undefined;
  }
  const targetMs = Date.parse(trimmed);
  if (!Number.isFinite(targetMs)) return undefined;
  const diffSeconds = Math.ceil((targetMs - Date.now()) / 1000);
  return diffSeconds > 0 ? diffSeconds : undefined;
}

/** Redacts API keys/tokens and normalizes whitespace so error messages are safe for Telegram display. */
export function sanitizeErrorMessage(message: string, fallback: string): string {
  const cleaned = message
    .replace(/([?&](?:key|token|access_token|api_key)=)[^&\s]+/gi, "$1[REDACTED]")
    .replace(/\bBearer\s+[A-Za-z0-9._-]+/gi, "Bearer [REDACTED]")
    .replace(/[\r\n\t]+/g, " ")
    .replace(/\s+/g, " ")
    .trim();
  if (!cleaned) return fallback;
  return cleaned.length > 240 ? `${cleaned.slice(0, 237)}...` : cleaned;
}

/** Maps a model-declared error code to backend-enforced retryability and a sanitized message. */
export function mapDeclaredAgentError(code: AgentErrorCode, rawMessage: string): MetadataErrorInfo {
  const defaults: Record<AgentErrorCode, { message: string; retryable: boolean }> = {
    transcript_unavailable: {
      message: "A transcript or usable speech content was not available for this video.",
      retryable: true,
    },
    video_unavailable: {
      message: "The video is inaccessible, removed, or not public.",
      retryable: false,
    },
    unsupported_video: {
      message: "The AI provider cannot process this video URL or media format.",
      retryable: false,
    },
    generation_failed: {
      message: "The AI provider could not generate valid metadata for this video.",
      retryable: true,
    },
  };
  const spec = defaults[code];
  return {
    code,
    message: sanitizeErrorMessage(rawMessage, spec.message),
    retryable: spec.retryable,
  };
}

/** Parses a discriminated `AgentResult` JSON payload, stripping optional Markdown code fences. */
export function parseAgentResult(value: unknown): AgentResult {
  if (typeof value === "string") {
    const json = value
      .trim()
      .replace(/^```(?:json)?\s*/i, "")
      .replace(/\s*```$/, "");
    try {
      return agentResultSchema.parse(JSON.parse(json) as unknown);
    } catch (error) {
      if (error instanceof SyntaxError) {
        throw new Error("Agent returned invalid JSON", { cause: error });
      }
      throw error;
    }
  }
  return agentResultSchema.parse(value);
}

/**
 * Converts raw SRT caption text into compact `[HH:MM:SS] text` lines,
 * stripping cue numbers, end timestamps, and inline HTML tags.
 */
export function compactSrt(srt: string): string {
  const blocks = srt.replace(/^\uFEFF/, "").split(/\r?\n\s*\r?\n/);
  const lines: string[] = [];

  for (const block of blocks) {
    const blockLines = block.split(/\r?\n/).map((line) => line.trim()).filter(Boolean);
    const timeLineIndex = blockLines.findIndex((line) =>
      /^\d{2}:\d{2}:\d{2}[,.]\d{3}\s+-->\s+\d{2}:\d{2}:\d{2}[,.]\d{3}/.test(line),
    );
    if (timeLineIndex < 0) continue;

    const start = blockLines[timeLineIndex]?.match(/^(\d{2}:\d{2}:\d{2})/)?.[1];
    const text = blockLines
      .slice(timeLineIndex + 1)
      .join(" ")
      .replace(/<[^>]*>/g, "")
      .replace(/\s+/g, " ")
      .trim();
    if (start && text) lines.push(`[${start}] ${text}`);
  }

  if (lines.length === 0) {
    throw new Error("The downloaded caption track did not contain valid SRT cues");
  }
  return lines.join("\n");
}

/** Parses and validates a raw metadata JSON string or object against {@link metadataSchema}. */
export function parseMetadataResponse(value: unknown): VideoMetadata {
  if (typeof value === "string") {
    const json = value
      .trim()
      .replace(/^```(?:json)?\s*/i, "")
      .replace(/\s*```$/, "");
    try {
      return metadataSchema.parse(JSON.parse(json) as unknown);
    } catch (error) {
      if (error instanceof SyntaxError) {
        throw new Error("Agent returned invalid JSON", { cause: error });
      }
      throw error;
    }
  }
  return metadataSchema.parse(value);
}
