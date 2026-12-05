import OpenAI, { APIError, type ClientOptions } from "openai";
import type { AppConfig } from "../config/env.js";
import {
  buildAgentPrompt,
  MetadataGenerationError,
  parseMetadataResponse,
  parseRetryAfterSeconds,
  type MetadataAgent,
} from "./agent.interface.js";
import type { VideoCandidate, VideoMetadata } from "../types/metadata.js";
import { z } from "zod";

const completionResponseSchema = z.object({
  choices: z.array(z.object({
    message: z.object({
      content: z.string().nullable(),
    }).passthrough(),
  }).passthrough()),
}).passthrough();

/**
 * Metadata adapter for OpenAI and OpenAI-compatible chat-completion endpoints
 * (e.g. OpenRouter, Groq, or local Ollama via `OPENAI_BASE_URL`).
 */
export class OpenAIAdapter implements MetadataAgent {
  readonly provider = "openai" as const;
  private readonly client: OpenAI;

  constructor(
    private readonly config: AppConfig,
    fetcher?: ClientOptions["fetch"],
  ) {
    if (!config.OPENAI_API_KEY && !config.OPENAI_BASE_URL) {
      throw new Error("Set OPENAI_API_KEY or OPENAI_BASE_URL for the OpenAI-compatible agent");
    }
    this.client = new OpenAI({
      // Local OpenAI-compatible servers (such as Ollama) often ignore the API key but the SDK requires a non-empty string.
      apiKey: config.OPENAI_API_KEY ?? "ollama",
      timeout: 60_000,
      ...(fetcher ? { fetch: fetcher } : {}),
      ...(config.OPENAI_BASE_URL ? { baseURL: config.OPENAI_BASE_URL } : {}),
    });
  }

  /** Requests JSON-formatted metadata from the configured chat-completions model. */
  async generate(video: VideoCandidate, srtTranscript: string): Promise<VideoMetadata> {
    let response: unknown;
    try {
      response = await this.client.chat.completions.create({
        model: this.config.AGENT_MODEL ?? this.config.OPENAI_MODEL,
        response_format: { type: "json_object" },
        messages: [
          { role: "system", content: "Return valid JSON matching the requested YouTube metadata schema." },
          { role: "user", content: buildAgentPrompt(video, srtTranscript) },
        ],
      });
    } catch (error) {
      if (error instanceof APIError && error.status === 429) {
        const retryAfterSeconds = parseRetryAfterSeconds(error.headers?.get("retry-after"));
        throw new MetadataGenerationError({
          code: "rate_limited",
          message: retryAfterSeconds
            ? `OpenAI rate limit reached. Retry after ${retryAfterSeconds}s.`
            : "OpenAI rate limit reached. Please retry shortly.",
          retryable: true,
          ...(retryAfterSeconds ? { retryAfterSeconds } : {}),
        }, { cause: error });
      }
      throw error;
    }
    const parsedResponse = completionResponseSchema.parse(response);
    const content = parsedResponse.choices[0]?.message.content;
    if (!content) throw new Error("OpenAI-compatible agent returned an empty response");
    return parseMetadataResponse(content);
  }
}
