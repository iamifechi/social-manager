import type { AppConfig } from "../config/env.js";
import {
  buildAgentPrompt,
  buildVideoUrlPrompt,
  mapDeclaredAgentError,
  MetadataGenerationError,
  parseAgentResult,
  parseMetadataResponse,
  parseRetryAfterSeconds,
  sanitizeErrorMessage,
  type MetadataAgent,
} from "./agent.interface.js";
import type { MetadataErrorInfo, VideoCandidate, VideoMetadata } from "../types/metadata.js";
import { z } from "zod";

const geminiResponseSchema = z.object({
  candidates: z.array(z.object({
    content: z.object({
      parts: z.array(z.object({ text: z.string().optional() }).passthrough()),
    }).passthrough(),
  }).passthrough()).optional(),
}).passthrough();

const interactionContentBlockSchema = z.object({
  type: z.string().optional(),
  text: z.string().optional(),
}).passthrough();

const interactionsResponseSchema = z.object({
  status: z.string().optional(),
  output_text: z.string().optional(),
  steps: z.array(z.object({
    type: z.string().optional(),
    content: z.array(interactionContentBlockSchema).optional(),
  }).passthrough()).optional(),
  outputs: z.array(interactionContentBlockSchema).optional(),
}).passthrough();

const providerErrorBodySchema = z.object({
  error: z.object({
    code: z.union([z.number(), z.string()]).optional(),
    status: z.string().optional(),
    message: z.string().optional(),
  }).passthrough().optional(),
}).passthrough();

/**
 * Metadata adapter for Google Gemini supporting both transcript-based `generateContent`
 * and direct YouTube URL analysis via the Interactions API.
 */
export class GeminiAdapter implements MetadataAgent {
  readonly provider = "gemini" as const;
  private readonly apiKey: string;

  constructor(
    private readonly config: AppConfig,
    private readonly fetcher: typeof fetch = fetch,
  ) {
    if (!config.GEMINI_API_KEY) throw new Error("GEMINI_API_KEY is required for the Gemini agent");
    this.apiKey = config.GEMINI_API_KEY;
  }

  /** Generates metadata from a compacted SRT transcript via `models/:generateContent`. */
  async generate(video: VideoCandidate, srtTranscript: string): Promise<VideoMetadata> {
    const model = encodeURIComponent(this.config.AGENT_MODEL ?? this.config.GEMINI_MODEL);
    const url = `https://generativelanguage.googleapis.com/v1beta/models/${model}:generateContent?key=${encodeURIComponent(this.apiKey)}`;
    const response = await this.fetcher(url, {
      method: "POST",
      headers: { "content-type": "application/json" },
      signal: AbortSignal.timeout(60_000),
      body: JSON.stringify({
        contents: [{ parts: [{ text: buildAgentPrompt(video, srtTranscript) }] }],
        generationConfig: { responseMimeType: "application/json" },
      }),
    });
    if (!response.ok) {
      throw new Error(`Gemini request failed with HTTP ${response.status}: ${(await response.text()).slice(0, 500)}`);
    }
    const payload = geminiResponseSchema.parse(await response.json());
    const content = payload.candidates?.[0]?.content.parts
      .map((part) => part.text ?? "")
      .join("")
      .trim();
    if (!content) throw new Error("Gemini returned an empty response");
    return parseMetadataResponse(content);
  }

  /**
   * Analyzes a public YouTube video directly by URL via Gemini's Interactions API,
   * validating the discriminated result and throwing {@link MetadataGenerationError} on failure.
   */
  async generateFromUrl(video: VideoCandidate): Promise<VideoMetadata> {
    const model = this.config.AGENT_MODEL ?? this.config.GEMINI_MODEL;
    const url = "https://generativelanguage.googleapis.com/v1beta/interactions";

    let response: Response;
    try {
      response = await this.fetcher(url, {
        method: "POST",
        headers: {
          "content-type": "application/json",
          "x-goog-api-key": this.apiKey,
        },
        signal: AbortSignal.timeout(120_000),
        body: JSON.stringify({
          model,
          input: [
            { type: "text", text: buildVideoUrlPrompt(video) },
            { type: "video", uri: video.url },
          ],
        }),
      });
    } catch (error) {
      throw classifyNetworkError(error);
    }

    if (!response.ok) {
      const rawBody = await response.text().catch(() => "");
      throw new MetadataGenerationError(
        classifyHttpError(response.status, rawBody, response.headers.get("retry-after")),
      );
    }

    let rawJson: unknown;
    try {
      rawJson = await response.json();
    } catch (error) {
      throw new MetadataGenerationError({
        code: "generation_failed",
        message: "Gemini returned an unreadable response payload.",
        retryable: true,
      }, { cause: error });
    }

    const parsedPayload = interactionsResponseSchema.safeParse(rawJson);
    if (!parsedPayload.success) {
      throw new MetadataGenerationError({
        code: "generation_failed",
        message: "Gemini returned an unexpected response structure.",
        retryable: true,
      });
    }

    const content = extractInteractionText(parsedPayload.data);
    if (!content) {
      throw new MetadataGenerationError({
        code: "generation_failed",
        message: "Gemini returned an empty response for this video.",
        retryable: true,
      });
    }

    let result;
    try {
      result = parseAgentResult(content);
    } catch (error) {
      throw new MetadataGenerationError({
        code: "generation_failed",
        message: "Gemini returned invalid metadata JSON.",
        retryable: true,
      }, { cause: error });
    }

    if (result.status === "error") {
      throw new MetadataGenerationError(
        mapDeclaredAgentError(result.error.code, result.error.message),
      );
    }
    return result.metadata;
  }
}

// Extracts text from Interactions API `steps` (`model_output`), `outputs`, or `output_text`.
function extractInteractionText(payload: z.infer<typeof interactionsResponseSchema>): string {
  if (payload.steps && payload.steps.length > 0) {
    const stepText = payload.steps
      .filter((step) => step.type === undefined || step.type === "model_output")
      .flatMap((step) => step.content ?? [])
      .filter((block) => block.type === undefined || block.type === "text")
      .map((block) => block.text ?? "")
      .join("")
      .trim();
    if (stepText) return stepText;
  }
  if (payload.outputs && payload.outputs.length > 0) {
    const outputText = payload.outputs
      .filter((block) => block.type === undefined || block.type === "text")
      .map((block) => block.text ?? "")
      .join("")
      .trim();
    if (outputText) return outputText;
  }
  return payload.output_text?.trim() ?? "";
}

function classifyHttpError(
  status: number,
  rawBody: string,
  retryAfterHeader: string | null,
): MetadataErrorInfo {
  const retryAfterSeconds = parseRetryAfterSeconds(retryAfterHeader);
  let providerMessage = "";
  let providerStatus = "";
  try {
    const parsed = providerErrorBodySchema.safeParse(JSON.parse(rawBody));
    if (parsed.success && parsed.data.error) {
      providerMessage = parsed.data.error.message ?? "";
      providerStatus = parsed.data.error.status ?? "";
    }
  } catch {
    providerMessage = rawBody;
  }
  const normalized = `${providerStatus} ${providerMessage}`.toLowerCase();

  if (status === 429 || normalized.includes("rate limit") || normalized.includes("resource_exhausted")) {
    const isDailyQuota = normalized.includes("quota") && !retryAfterSeconds;
    if (isDailyQuota) {
      return {
        code: "quota_exhausted",
        message: "Gemini quota is exhausted. Wait for quota reset before retrying.",
        retryable: false,
      };
    }
    return {
      code: "rate_limited",
      message: retryAfterSeconds
        ? `Gemini rate limit reached. Retry after ${retryAfterSeconds}s.`
        : "Gemini rate limit reached. Please retry shortly.",
      retryable: true,
      ...(retryAfterSeconds ? { retryAfterSeconds } : {}),
    };
  }

  if (status === 401 || status === 403) {
    if (normalized.includes("quota")) {
      return {
        code: "quota_exhausted",
        message: "Gemini quota is exhausted. Wait for quota reset before retrying.",
        retryable: false,
        ...(retryAfterSeconds ? { retryAfterSeconds } : {}),
      };
    }
    return {
      code: "provider_error",
      message: "Gemini rejected the request due to authorization or project access.",
      retryable: false,
    };
  }

  if (status === 400 || status === 404 || status === 422) {
    if (normalized.includes("private") || normalized.includes("unavailable") || normalized.includes("not found")) {
      return {
        code: "video_unavailable",
        message: "The video is inaccessible, removed, or not public.",
        retryable: false,
      };
    }
    return {
      code: "unsupported_video",
      message: sanitizeErrorMessage(
        providerMessage,
        "Gemini could not process this YouTube video URL.",
      ),
      retryable: false,
    };
  }

  if (status >= 500) {
    return {
      code: "provider_error",
      message: `Gemini service error (HTTP ${status}).`,
      retryable: true,
      ...(retryAfterSeconds ? { retryAfterSeconds } : {}),
    };
  }

  return {
    code: "provider_error",
    message: `Gemini request failed (HTTP ${status}).`,
    retryable: false,
  };
}

function classifyNetworkError(error: unknown): MetadataGenerationError {
  if (error instanceof MetadataGenerationError) return error;
  const isTimeout = error instanceof Error && (error.name === "TimeoutError" || error.name === "AbortError");
  if (isTimeout) {
    return new MetadataGenerationError({
      code: "timeout",
      message: "Gemini timed out while analyzing the video.",
      retryable: true,
    }, { cause: error });
  }
  return new MetadataGenerationError({
    code: "provider_error",
    message: "Could not reach the Gemini API.",
    retryable: true,
  }, { cause: error });
}
