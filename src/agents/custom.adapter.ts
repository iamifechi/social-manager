import { z } from "zod";
import type { AppConfig } from "../config/env.js";
import {
  buildAgentPrompt,
  MetadataGenerationError,
  parseMetadataResponse,
  parseRetryAfterSeconds,
  type MetadataAgent,
} from "./agent.interface.js";
import type { VideoCandidate, VideoMetadata } from "../types/metadata.js";

const webhookResponseSchema = z.object({
  metadata: z.unknown().optional(),
}).passthrough();

/**
 * Webhook metadata adapter that POSTs video context, transcript, and prompt
 * to a user-configured HTTP(S) endpoint with optional Bearer authentication.
 */
export class CustomAdapter implements MetadataAgent {
  readonly provider = "custom" as const;
  private readonly endpoint: string;

  constructor(
    private readonly config: AppConfig,
    private readonly fetcher: typeof fetch = fetch,
  ) {
    if (!config.CUSTOM_AGENT_URL) throw new Error("CUSTOM_AGENT_URL is required for the custom agent");
    this.endpoint = config.CUSTOM_AGENT_URL;
  }

  /** Sends video and transcript data to `CUSTOM_AGENT_URL` and validates the returned metadata. */
  async generate(video: VideoCandidate, srtTranscript: string): Promise<VideoMetadata> {
    const response = await this.fetcher(this.endpoint, {
      method: "POST",
      headers: {
        "content-type": "application/json",
        ...(this.config.CUSTOM_AGENT_TOKEN
          ? { authorization: `Bearer ${this.config.CUSTOM_AGENT_TOKEN}` }
          : {}),
      },
      signal: AbortSignal.timeout(60_000),
      body: JSON.stringify({
        video,
        transcript: srtTranscript,
        prompt: buildAgentPrompt(video, srtTranscript),
        ...(this.config.CUSTOM_AGENT_MODEL || this.config.AGENT_MODEL
          ? { model: this.config.CUSTOM_AGENT_MODEL ?? this.config.AGENT_MODEL }
          : {}),
      }),
    });
    if (!response.ok) {
      if (response.status === 429) {
        const retryAfterSeconds = parseRetryAfterSeconds(response.headers.get("retry-after"));
        throw new MetadataGenerationError({
          code: "rate_limited",
          message: retryAfterSeconds
            ? `Custom agent rate limit reached. Retry after ${retryAfterSeconds}s.`
            : "Custom agent rate limit reached. Please retry shortly.",
          retryable: true,
          ...(retryAfterSeconds ? { retryAfterSeconds } : {}),
        });
      }
      throw new Error(`Custom agent request failed with HTTP ${response.status}: ${(await response.text()).slice(0, 500)}`);
    }
    const payload = webhookResponseSchema.parse(await response.json());
    return parseMetadataResponse(payload.metadata ?? payload);
  }
}
