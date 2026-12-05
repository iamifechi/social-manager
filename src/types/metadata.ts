import { z } from "zod";

function normalizeChapterTimestamp(value: unknown): unknown {
  if (typeof value !== "string") return value;
  const trimmed = value.trim().replace(/^\[(.+)\]$/, "$1").trim();
  const withoutMs = trimmed.replace(/[.,]\d+$/, "");
  const parts = withoutMs.split(":");
  if (parts.length === 2 && /^\d{1,3}$/.test(parts[0]!) && /^[0-5]\d$/.test(parts[1]!)) {
    const totalMinutes = Number(parts[0]);
    if (totalMinutes >= 60) {
      const hours = Math.floor(totalMinutes / 60);
      const minutes = totalMinutes % 60;
      return `${String(hours).padStart(2, "0")}:${String(minutes).padStart(2, "0")}:${parts[1]}`;
    }
    return `${String(totalMinutes).padStart(2, "0")}:${parts[1]}`;
  }
  if (parts.length === 3 && /^\d{1,2}$/.test(parts[0]!) && /^[0-5]\d$/.test(parts[1]!) && /^[0-5]\d$/.test(parts[2]!)) {
    return `${parts[0]!.padStart(2, "0")}:${parts[1]}:${parts[2]}`;
  }
  return withoutMs;
}

const chapterSchema = z.object({
  timestamp: z.preprocess(
    normalizeChapterTimestamp,
    z.string().regex(/^(?:\d{1,2}:)?[0-5]\d:[0-5]\d$/, "Expected MM:SS or HH:MM:SS"),
  ),
  title: z.string().trim().min(1).max(100),
}).strict();

/** Strict schema for AI-generated and user-edited YouTube video metadata. */
export const metadataSchema = z.object({
  title: z.string().trim().min(1).max(100),
  summary: z.string().trim().min(1).max(4500),
  chapters: z.array(chapterSchema).max(100),
  hashtags: z.array(z.string().regex(/^#[\p{L}\p{N}_]+$/u)).max(15),
  tags: z.array(z.string().trim().min(1).max(100)).max(30),
}).strict().superRefine((metadata, context) => {
  // YouTube counts comma separators toward the 500-character total tag budget.
  const totalTagLength = metadata.tags.reduce((sum, tag) => sum + tag.length, 0)
    + Math.max(0, metadata.tags.length - 1);
  if (totalTagLength > 500) {
    context.addIssue({
      code: z.ZodIssueCode.custom,
      path: ["tags"],
      message: "Combined tags must not exceed 500 characters",
    });
  }
});

export type VideoMetadata = z.infer<typeof metadataSchema>;

/** Error codes that an AI agent may explicitly report in a discriminated response. */
export const agentErrorCodeSchema = z.enum([
  "transcript_unavailable",
  "video_unavailable",
  "unsupported_video",
  "generation_failed",
]);

export type AgentErrorCode = z.infer<typeof agentErrorCodeSchema>;

/** Discriminated response contract separating valid metadata from model-reported errors. */
export const agentResultSchema = z.discriminatedUnion("status", [
  z.object({
    status: z.literal("success"),
    metadata: metadataSchema,
  }).strict(),
  z.object({
    status: z.literal("error"),
    error: z.object({
      code: agentErrorCodeSchema,
      message: z.string().trim().min(1).max(500),
    }).strict(),
  }).strict(),
]);

export type AgentResult = z.infer<typeof agentResultSchema>;

export type MetadataErrorCode =
  | AgentErrorCode
  | "rate_limited"
  | "quota_exhausted"
  | "timeout"
  | "provider_error";

/** Normalized error payload classified by the backend for retryability and display. */
export interface MetadataErrorInfo {
  code: MetadataErrorCode;
  message: string;
  retryable: boolean;
  retryAfterSeconds?: number;
}

/** Builds the canonical public watch URL for a YouTube video ID. */
export function canonicalYouTubeUrl(videoId: string): string {
  return `https://www.youtube.com/watch?v=${encodeURIComponent(videoId)}`;
}

/** Allowed YouTube video visibility statuses. */
export const privacyStatusSchema = z.enum(["public", "unlisted", "private"]);

export type VideoPrivacyStatus = z.infer<typeof privacyStatusSchema>;

/** Public YouTube video with a blank description queued for metadata generation. */
export interface VideoCandidate {
  id: string;
  title: string;
  description: string;
  url: string;
  publishedAt?: string;
  thumbnailUrl?: string;
  /** Video duration in seconds parsed from YouTube `contentDetails.duration`. */
  durationSeconds?: number;
  /** Current YouTube visibility status (`public`, `unlisted`, or `private`). */
  privacyStatus?: VideoPrivacyStatus;
}

/** Minimum video duration (10 minutes) required before AI-generated chapters are included. */
export const MIN_CHAPTER_VIDEO_DURATION_SECONDS = 600;

/** Maximum duration (60 seconds) used to classify a video candidate as a YouTube Short. */
export const SHORT_MAX_DURATION_SECONDS = 60;

/** Returns true when a candidate is a YouTube Short based on its URL or duration (<= 60s). */
export function isShortCandidate(video: VideoCandidate): boolean {
  return video.url.includes("/shorts/")
    || (video.durationSeconds !== undefined && video.durationSeconds <= SHORT_MAX_DURATION_SECONDS);
}

/**
 * Normalizes AI-generated metadata against the source video:
 * - Preserves the original video title unless explicitly edited later in Telegram.
 * - Strips AI-generated chapters when a video's known duration is under 10 minutes.
 */
export function normalizeMetadataForVideo(
  metadata: VideoMetadata,
  video: VideoCandidate,
): VideoMetadata {
  const preservedTitle = video.title.trim().slice(0, 100);
  const nextTitle = preservedTitle.length > 0 ? preservedTitle : metadata.title;
  const nextChapters = (
    video.durationSeconds !== undefined
    && video.durationSeconds < MIN_CHAPTER_VIDEO_DURATION_SECONDS
  )
    ? []
    : metadata.chapters;

  if (nextTitle === metadata.title && nextChapters === metadata.chapters) {
    return metadata;
  }
  return {
    ...metadata,
    title: nextTitle,
    chapters: nextChapters,
  };
}

/** Pending metadata draft awaiting user approval or editing in Telegram. */
export interface MetadataDraft {
  id: string;
  video: VideoCandidate;
  metadata: VideoMetadata;
  createdAt: string;
  /** Optional target visibility status to apply when publishing. */
  privacyStatus?: VideoPrivacyStatus;
}

/** Persisted failure and manual-retry state for a Telegram error card. */
export interface VideoErrorState {
  id: string;
  video: VideoCandidate;
  error: MetadataErrorInfo;
  attempts: number;
  maxAttempts: number;
  nextRetryAt?: string;
  messageId?: number;
  updatedAt: string;
}
