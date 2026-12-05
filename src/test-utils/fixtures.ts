import { loadConfig, type AppConfig } from "../config/env.js";
import type { MetadataDraft, VideoCandidate, VideoMetadata } from "../types/metadata.js";

export const configEnvironment: NodeJS.ProcessEnv = {
  TELEGRAM_BOT_TOKEN: "test-telegram-token",
  TELEGRAM_CHAT_ID: "12345",
  GOOGLE_CLIENT_ID: "test-client-id",
  GOOGLE_CLIENT_SECRET: "test-client-secret",
  GOOGLE_REDIRECT_URI: "http://localhost:3000/oauth2callback",
  GOOGLE_REFRESH_TOKEN: "test-refresh-token",
  YOUTUBE_CHANNEL_ID: "UC_test_channel",
};

export function testConfig(overrides: Partial<AppConfig> = {}): AppConfig {
  const parsed = loadConfig({
    ...configEnvironment,
    ...(overrides.AGENT_PROVIDER ? { AGENT_PROVIDER: overrides.AGENT_PROVIDER } : {}),
    ...(overrides.AGENT_MODEL ? { AGENT_MODEL: overrides.AGENT_MODEL } : {}),
    ...(overrides.OPENAI_API_KEY ? { OPENAI_API_KEY: overrides.OPENAI_API_KEY } : {}),
    ...(overrides.OPENAI_BASE_URL ? { OPENAI_BASE_URL: overrides.OPENAI_BASE_URL } : {}),
    ...(overrides.GEMINI_API_KEY ? { GEMINI_API_KEY: overrides.GEMINI_API_KEY } : {}),
    ...(overrides.CUSTOM_AGENT_URL ? { CUSTOM_AGENT_URL: overrides.CUSTOM_AGENT_URL } : {}),
    ...(overrides.CUSTOM_AGENT_TOKEN ? { CUSTOM_AGENT_TOKEN: overrides.CUSTOM_AGENT_TOKEN } : {}),
    ...(overrides.CUSTOM_AGENT_MODEL ? { CUSTOM_AGENT_MODEL: overrides.CUSTOM_AGENT_MODEL } : {}),
  });
  return { ...parsed, ...overrides };
}

export const testVideo: VideoCandidate = {
  id: "video-1",
  title: "Original video title",
  description: "",
  url: "https://www.youtube.com/watch?v=video-1",
};

export const testMetadata: VideoMetadata = {
  title: "Reviewed title",
  summary: "Reviewed summary.",
  chapters: [{ timestamp: "00:00", title: "Introduction" }],
  hashtags: ["#Example"],
  tags: ["example tag"],
};

export function testDraft(id = "00000000-0000-4000-8000-000000000001"): MetadataDraft {
  return {
    id,
    video: structuredClone(testVideo),
    metadata: structuredClone(testMetadata),
    createdAt: "2026-01-01T00:00:00.000Z",
  };
}
