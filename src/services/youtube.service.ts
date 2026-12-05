import { google, youtube_v3 } from "googleapis";
import { z } from "zod";
import {
  canonicalYouTubeUrl,
  privacyStatusSchema,
  type VideoCandidate,
  type VideoMetadata,
  type VideoPrivacyStatus,
} from "../types/metadata.js";
import type { AppConfig } from "../config/env.js";
import { formatDescription } from "../templates/description.js";

const channelResponseSchema = z.object({
  items: z.array(z.object({
    contentDetails: z.object({
      relatedPlaylists: z.object({ uploads: z.string().min(1) }).passthrough(),
    }).passthrough(),
  }).passthrough()).min(1),
}).passthrough();

const playlistResponseSchema = z.object({
  items: z.array(z.object({
    snippet: z.object({
      resourceId: z.object({ videoId: z.string().min(1) }).passthrough(),
    }).passthrough(),
  }).passthrough()),
  nextPageToken: z.string().optional(),
}).passthrough();

const thumbnailSchema = z.object({
  url: z.string().url().optional(),
}).passthrough();

const thumbnailsSchema = z.object({
  maxres: thumbnailSchema.optional(),
  standard: thumbnailSchema.optional(),
  high: thumbnailSchema.optional(),
  medium: thumbnailSchema.optional(),
  default: thumbnailSchema.optional(),
}).passthrough();

const videosResponseSchema = z.object({
  items: z.array(z.object({
    id: z.string().min(1),
    snippet: z.object({
      title: z.string(),
      description: z.string().optional().nullable(),
      publishedAt: z.string().optional(),
      categoryId: z.string().optional(),
      tags: z.array(z.string()).optional(),
      thumbnails: thumbnailsSchema.optional(),
    }).passthrough(),
    status: z.object({
      privacyStatus: z.string().optional(),
    }).passthrough().optional(),
    contentDetails: z.object({
      duration: z.string().optional(),
    }).passthrough().optional(),
  }).passthrough()),
}).passthrough();

const videoResourceSchema = z.object({
  id: z.string().min(1),
  snippet: z.object({
    title: z.string(),
    description: z.string().optional().nullable(),
  }).passthrough(),
}).passthrough();

const captionsResponseSchema = z.object({
  items: z.array(z.object({
    id: z.string().min(1),
    snippet: z.object({
      language: z.string().optional(),
    }).passthrough(),
  }).passthrough()),
}).passthrough();

const googleApiErrorSchema = z.object({
  response: z.object({
    data: z.object({
      error: z.object({
        errors: z.array(z.object({ reason: z.string() }).passthrough()).optional(),
      }).passthrough(),
    }).passthrough(),
  }).passthrough(),
}).passthrough();

/** Raised when Google reports that the YouTube Data API daily quota is exhausted. */
export class YouTubeQuotaExceededError extends Error {
  constructor(cause: unknown) {
    super(
      "YouTube Data API quota is exhausted. Stop scans until quota resets or is increased.",
      { cause },
    );
    this.name = "YouTubeQuotaExceededError";
  }
}

function bestThumbnailUrl(
  thumbnails: z.infer<typeof thumbnailsSchema> | undefined,
): string | undefined {
  if (!thumbnails) return undefined;
  return (
    thumbnails.maxres?.url
    ?? thumbnails.standard?.url
    ?? thumbnails.high?.url
    ?? thumbnails.medium?.url
    ?? thumbnails.default?.url
  );
}

/** Parses an ISO 8601 YouTube video duration (e.g. `PT9M59S`, `PT1H2M3S`) into seconds. */
export function parseIso8601DurationSeconds(duration: string | undefined): number | undefined {
  if (!duration) return undefined;
  const match = duration.match(/^P(?:(\d+)D)?T?(?:(\d+)H)?(?:(\d+)M)?(?:(\d+)S)?$/);
  if (!match) return undefined;
  const days = Number(match[1] ?? 0);
  const hours = Number(match[2] ?? 0);
  const minutes = Number(match[3] ?? 0);
  const seconds = Number(match[4] ?? 0);
  if (!match[1] && !match[2] && !match[3] && !match[4]) return undefined;
  return days * 86_400 + hours * 3_600 + minutes * 60 + seconds;
}

function isQuotaExceeded(error: unknown): boolean {
  const parsed = googleApiErrorSchema.safeParse(error);
  return parsed.success && parsed.data.response.data.error.errors?.some(
    ({ reason }) => reason === "quotaExceeded" || reason === "dailyLimitExceeded",
  ) === true;
}

/**
 * Client for YouTube Data API v3 operations: discovering public uploads missing
 * descriptions, downloading SRT captions, and publishing approved metadata updates.
 */
export class YouTubeService {
  private readonly api: youtube_v3.Youtube;

  constructor(
    config: AppConfig,
    options: { apiRoot?: string; auth?: youtube_v3.Options["auth"] } = {},
  ) {
    const auth = new google.auth.OAuth2(
      config.GOOGLE_CLIENT_ID,
      config.GOOGLE_CLIENT_SECRET,
      config.GOOGLE_REDIRECT_URI,
    );
    auth.setCredentials({ refresh_token: config.GOOGLE_REFRESH_TOKEN });
    this.api = google.youtube({
      version: "v3",
      auth: options.auth ?? auth,
      ...(options.apiRoot ? { rootUrl: options.apiRoot } : {}),
    });
    this.channelId = config.YOUTUBE_CHANNEL_ID;
  }

  private readonly channelId: string;

  /**
   * Lists all uploads on the configured channel and returns public videos whose
   * description is blank, sorted from most recently published to oldest.
   */
  async findVideosMissingDescriptions(): Promise<VideoCandidate[]> {
    const all = await this.listChannelVideos();
    return all
      .filter(({ candidate }) =>
        candidate.privacyStatus === "public" && candidate.description.trim() === "",
      )
      .map(({ candidate }) => candidate);
  }

  /**
   * Searches the configured channel's uploads by title, video ID, or YouTube URL,
   * optionally filtered by visibility (`all`, `public`, `unlisted`, or `private`).
   */
  async searchChannelVideos(options: {
    query: string;
    visibility?: "all" | VideoPrivacyStatus;
    limit?: number;
  }): Promise<Array<{ candidate: VideoCandidate; tags: string[] }>> {
    const visibility = options.visibility ?? "all";
    const limit = Math.max(1, options.limit ?? 8);
    const trimmed = options.query.trim();
    const extractedId = extractYouTubeVideoId(trimmed);
    const needle = trimmed.toLowerCase();

    const all = await this.listChannelVideos();
    const matches = all.filter(({ candidate }) => {
      if (visibility !== "all" && candidate.privacyStatus !== visibility) return false;
      if (!needle || needle === "*") return true;
      if (extractedId && candidate.id === extractedId) return true;
      return candidate.id.toLowerCase() === needle
        || candidate.title.toLowerCase().includes(needle);
    });
    return matches.slice(0, limit);
  }

  /**
   * Fetches a single video's details, existing tags, and visibility status by ID.
   */
  async getVideoById(
    videoId: string,
  ): Promise<{ candidate: VideoCandidate; tags: string[] } | undefined> {
    const response = await this.api.videos.list({
      part: ["snippet", "status", "contentDetails"],
      id: [videoId],
      maxResults: 1,
    });
    const item = videosResponseSchema.parse(response.data).items[0];
    return item ? toChannelVideoRecord(item) : undefined;
  }

  private async listChannelVideos(): Promise<Array<{ candidate: VideoCandidate; tags: string[] }>> {
    const channelResponse = await this.api.channels.list({
      part: ["contentDetails"],
      id: [this.channelId],
      maxResults: 1,
    });
    const channel = channelResponseSchema.parse(channelResponse.data);
    const uploadsId = channel.items[0]?.contentDetails.relatedPlaylists.uploads;
    if (!uploadsId) throw new Error(`Could not find uploads playlist for channel ${this.channelId}`);

    const videoIds: string[] = [];
    let pageToken: string | undefined;
    do {
      const page = await this.api.playlistItems.list({
        part: ["snippet"],
        playlistId: uploadsId,
        maxResults: 50,
        ...(pageToken ? { pageToken } : {}),
      });
      const parsed = playlistResponseSchema.parse(page.data);
      videoIds.push(...parsed.items.map((item) => item.snippet.resourceId.videoId));
      pageToken = parsed.nextPageToken;
    } while (pageToken);

    const records: Array<{ candidate: VideoCandidate; tags: string[] }> = [];
    for (let index = 0; index < videoIds.length; index += 50) {
      const response = await this.api.videos.list({
        part: ["snippet", "status", "contentDetails"],
        id: videoIds.slice(index, index + 50),
        maxResults: 50,
      });
      const parsed = videosResponseSchema.parse(response.data);
      for (const video of parsed.items) {
        records.push(toChannelVideoRecord(video));
      }
    }
    records.sort((a, b) => {
      const aTime = a.candidate.publishedAt ? Date.parse(a.candidate.publishedAt) : Number.NEGATIVE_INFINITY;
      const bTime = b.candidate.publishedAt ? Date.parse(b.candidate.publishedAt) : Number.NEGATIVE_INFINITY;
      const validA = Number.isFinite(aTime) ? aTime : Number.NEGATIVE_INFINITY;
      const validB = Number.isFinite(bTime) ? bTime : Number.NEGATIVE_INFINITY;
      return validB - validA;
    });
    return records;
  }

  /**
   * Downloads an available caption track in SRT format, preferring English tracks
   * and throwing {@link YouTubeQuotaExceededError} if Google quota is exhausted.
   */
  async downloadSrtTranscript(videoId: string): Promise<string> {
    const listing = await this.api.captions.list({ part: ["snippet"], videoId }).catch((error: unknown) => {
      if (isQuotaExceeded(error)) throw new YouTubeQuotaExceededError(error);
      throw error;
    });
    const captions = captionsResponseSchema.parse(listing.data).items;
    if (captions.length === 0) throw new Error(`No caption tracks found for video ${videoId}`);
    const ordered = [...captions].sort((a, b) =>
      Number(b.snippet.language?.startsWith("en") ?? false)
      - Number(a.snippet.language?.startsWith("en") ?? false),
    );

    let lastError: unknown;
    for (const caption of ordered) {
      try {
        const response = await this.api.captions.download(
          { id: caption.id, tfmt: "srt" },
          { responseType: "text" },
        );
        return z.string().trim().min(1, `Caption download for ${videoId} returned an empty SRT`)
          .parse(response.data);
      } catch (error) {
        if (isQuotaExceeded(error)) throw new YouTubeQuotaExceededError(error);
        lastError = error;
      }
    }
    throw new Error(`Unable to download an SRT caption track for video ${videoId}`, { cause: lastError });
  }

  /**
   * Publishes approved metadata (and optional visibility status) to YouTube while preserving
   * the video's existing category and other unrelated snippet/status fields, and verifies the response.
   */
  async updateVideoMetadata(
    videoId: string,
    metadata: VideoMetadata,
    options?: { privacyStatus?: VideoPrivacyStatus },
  ): Promise<void> {
    const targetPrivacyStatus = options?.privacyStatus;
    const includeStatus = targetPrivacyStatus !== undefined;
    const parts = includeStatus ? ["snippet", "status"] : ["snippet"];
    const currentResponse = await this.api.videos.list({
      part: parts,
      id: [videoId],
      maxResults: 1,
    });
    const parsedCurrent = videosResponseSchema.parse(currentResponse.data).items[0];
    const currentItem = currentResponse.data.items?.[0];
    const currentSnippet = currentItem?.snippet;
    if (!parsedCurrent || !currentSnippet?.categoryId) {
      throw new Error(`Could not load the current category for video ${videoId}`);
    }
    const description = formatDescription(metadata);
    const snippet: youtube_v3.Schema$VideoSnippet = {
      ...currentSnippet,
      title: metadata.title,
      description,
      tags: metadata.tags,
    };
    const requestBody: youtube_v3.Schema$Video = {
      id: videoId,
      snippet,
      ...(targetPrivacyStatus !== undefined
        ? {
          status: {
            ...(currentItem?.status ?? {}),
            privacyStatus: targetPrivacyStatus,
          },
        }
        : {}),
    };
    const response = await this.api.videos.update({
      part: parts,
      requestBody,
    });
    if (response.status < 200 || response.status >= 300) {
      throw new Error(`YouTube did not confirm the update for video ${videoId}`);
    }
    const updated = videoResourceSchema.parse(response.data);
    if (updated.id !== videoId || updated.snippet.title !== metadata.title || updated.snippet.description !== description) {
      throw new Error(`YouTube returned an unexpected update result for video ${videoId}`);
    }
  }
}

function toChannelVideoRecord(
  video: z.infer<typeof videosResponseSchema>["items"][number],
): { candidate: VideoCandidate; tags: string[] } {
  const description = video.snippet.description ?? "";
  const thumbnailUrl = bestThumbnailUrl(video.snippet.thumbnails);
  const durationSeconds = parseIso8601DurationSeconds(video.contentDetails?.duration);
  const parsedStatus = privacyStatusSchema.safeParse(video.status?.privacyStatus);
  return {
    candidate: {
      id: video.id,
      title: video.snippet.title,
      description,
      url: canonicalYouTubeUrl(video.id),
      ...(video.snippet.publishedAt ? { publishedAt: video.snippet.publishedAt } : {}),
      ...(thumbnailUrl ? { thumbnailUrl } : {}),
      ...(durationSeconds !== undefined ? { durationSeconds } : {}),
      ...(parsedStatus.success ? { privacyStatus: parsedStatus.data } : {}),
    },
    tags: video.snippet.tags ?? [],
  };
}

function extractYouTubeVideoId(input: string): string | undefined {
  if (!input) return undefined;
  try {
    const url = new URL(input);
    if (url.hostname === "youtu.be") {
      const id = url.pathname.replace(/^\/+/, "").split("/")[0];
      return id || undefined;
    }
    if (url.hostname.endsWith("youtube.com")) {
      const v = url.searchParams.get("v");
      if (v) return v;
      const shortsMatch = url.pathname.match(/^\/shorts\/([^/?#]+)/);
      if (shortsMatch?.[1]) return shortsMatch[1];
    }
  } catch {
    // Not a URL; treat as raw text/ID query.
  }
  return undefined;
}
