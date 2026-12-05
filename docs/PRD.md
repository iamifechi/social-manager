---
project: "social-manager"
version: "1.0.0"
default_weight: 3
---

# Social Manager (YouTube Metadata Agent) — Product Requirements Document

## Overview

`social-manager` is a Node.js (>= 22) TypeScript service that monitors a configured YouTube channel for public videos with blank descriptions, generates structured metadata (title, summary, timestamped chapters, hashtags, and tags) using a configurable AI adapter, and delivers an interactive approval card to an authorized Telegram chat. Metadata is only published to YouTube after explicit user approval in Telegram.

---

# Milestone 1: Core YouTube-to-Telegram Metadata Pipeline (Implemented)

## [REQ-001] Project Setup & Environment Configuration

- **Weight:** 2
- **Priority:** P0
- **Depends On:** None
- **Description:** Initialize the TypeScript/Node.js (>= 22) service with `pnpm` scripts (`dev`, `build`, `typecheck`, `test`, `start`, `get-refresh-token`) and strict Zod-validated environment configuration in `src/config/env.ts`.
- **Acceptance Criteria:**
  - [x] Strict TypeScript build (`pnpm build`) and type-check (`pnpm typecheck`) configured
  - [x] Environment variables validated on startup via `loadConfig()` (`TELEGRAM_BOT_TOKEN`, `TELEGRAM_CHAT_ID`, `GOOGLE_CLIENT_ID`, `GOOGLE_CLIENT_SECRET`, `GOOGLE_REDIRECT_URI`, `GOOGLE_REFRESH_TOKEN`, `YOUTUBE_CHANNEL_ID`)
  - [x] Optional/defaulted settings validated (`SCAN_TIME_UTC` defaulting to `09:00`, `SCAN_BATCH_SIZE` `1..100` defaulting to `10`, `AI_RPM_LIMIT` `1..1000` defaulting to `15`, `AI_MAX_RETRIES` `0..5` defaulting to `2`, `AGENT_PROVIDER` defaulting to `openai`, webhook/HTTP settings `TELEGRAM_WEBHOOK_URL`, `TELEGRAM_WEBHOOK_SECRET`, `TELEGRAM_WEBHOOK_PATH`, `SCAN_WEBHOOK_SECRET`, `HOST`, `PORT`, and provider keys/URLs/models)
  - [x] `pnpm get-refresh-token` CLI helper available to obtain `GOOGLE_REFRESH_TOKEN` via Google OAuth2

## [REQ-002] YouTube Channel Discovery & Caption Retrieval

- **Weight:** 3
- **Priority:** P0
- **Depends On:** REQ-001
- **Description:** Authenticate with the YouTube Data API v3 using OAuth2 refresh tokens, discover public videos on the configured channel whose descriptions are blank, download an available SRT caption track, and publish approved metadata updates.
- **Acceptance Criteria:**
  - [x] `YouTubeService.findVideosMissingDescriptions()` resolves the channel's `uploads` playlist, paginates through all `playlistItems`, and fetches `snippet`, `status`, and `contentDetails` in batches of up to 50
  - [x] Only videos with `privacyStatus === "public"` and a blank/whitespace-only description are returned as scan candidates
  - [x] `searchChannelVideos()` and `getVideoById()` support searching and retrieving `public`, `unlisted`, and `private` channel uploads by title, ID, or URL
  - [x] External YouTube API responses are validated with Zod schemas
  - [x] `downloadSrtTranscript()` downloads an available caption track as SRT and converts `quotaExceeded` / `dailyLimitExceeded` errors into `YouTubeQuotaExceededError`
  - [x] Publishing updates the video's `snippet` (`title`, `description`, `tags`, preserving existing `categoryId`) and optional `status.privacyStatus` only when invoked after approval

## [REQ-003] Metadata Schema & Description Formatting

- **Weight:** 2
- **Priority:** P0
- **Depends On:** REQ-001
- **Description:** Enforce strict structural and length limits on AI-generated and user-edited metadata, and format the final YouTube description deterministically.
- **Acceptance Criteria:**
  - [x] `metadataSchema` validates `title` (1–100 chars), `summary` (1–4500 chars), `chapters` (normalizing common timestamp formats via `normalizeChapterTimestamp()` to `MM:SS` or `HH:MM:SS`, up to 100 entries), `hashtags` (up to 15 `#...` tokens), and `tags` (up to 30 tags, combined comma-joined length <= 500 chars)
  - [x] `formatDescription()` renders `summary`, optional `Chapters` section, and optional `hashtags` line separated by blank lines; `parseDescriptionToMetadata()` parses existing descriptions back into editable drafts
  - [x] `formatDescription()` throws if the formatted description exceeds YouTube's 5,000-character limit
  - [x] `normalizeMetadataForVideo()` preserves original video titles (`[TOPIC] - [SERIES] [PART NUMBER] - [SPEAKER] - [DATE]`) unless edited in Telegram, and omits chapters for videos shorter than 10 minutes (`durationSeconds < 600`)

## [REQ-004] Pluggable AI Metadata Agents

- **Weight:** 3
- **Priority:** P0
- **Depends On:** REQ-003
- **Description:** Support multiple AI providers behind a unified `MetadataAgent` interface (`openai`, `gemini`, `custom`) with compact SRT transcript preprocessing and runtime provider switching.
- **Acceptance Criteria:**
  - [x] `compactSrt()` strips SRT indices/markup and formats cues as `[HH:MM:SS] text`, throwing if no valid cues exist
  - [x] `METADATA_PROMPT` and `buildVideoUrlPrompt()` instruct the model to write in a warm, conversational social-media-manager voice for the speaker's channel while preserving the supplied title
  - [x] `OpenAIAdapter` supports `OPENAI_API_KEY`, `OPENAI_MODEL` (default `gpt-4o-mini`), and `OPENAI_BASE_URL` for OpenAI-compatible providers
  - [x] `GeminiAdapter` supports `GEMINI_API_KEY` and `GEMINI_MODEL` (default `gemini-2.0-flash`)
  - [x] `CustomAdapter` sends a JSON `POST` (`{ video, transcript, prompt }`) with optional Bearer token to `CUSTOM_AGENT_URL` and accepts either the metadata object or `{ metadata }`
  - [x] `AgentFactory` supports runtime switching between `openai`, `gemini`, and `custom` and `AGENT_MODEL` overrides
  - [x] All agent responses are parsed and validated against `metadataSchema` via `parseMetadataResponse()`
  - [x] `RateLimiter` paces AI requests per `AI_RPM_LIMIT`, retries transient `429` responses up to `AI_MAX_RETRIES` times with `Retry-After` / exponential backoff, and all adapters classify HTTP `429` into `MetadataGenerationError` (`rate_limited`)

## [REQ-005] Scheduled & Manual Scan Pipeline

- **Weight:** 3
- **Priority:** P0
- **Depends On:** REQ-002, REQ-004
- **Description:** Coordinate daily scheduled scans and on-demand manual scans without overlapping executions, respecting batch limits, pending drafts, and YouTube quota exhaustion.
- **Acceptance Criteria:**
  - [x] `ScanScheduler` schedules a daily run at `SCAN_TIME_UTC` (`HH:mm` UTC) without scanning immediately on startup or catching up on missed runs
  - [x] `MetadataScanService.scan()` prevents concurrent scans (`activeScan` single-flight guard)
  - [x] Candidates with an existing pending draft in `DraftStore` are skipped
  - [x] Each scan processes at most `SCAN_BATCH_SIZE` new candidates
  - [x] `YouTubeQuotaExceededError` aborts the current scan immediately rather than attempting remaining videos; `quota_exhausted` and exhausted `rate_limited` AI errors stop the remaining batch after surfacing an error card; other per-video errors are logged without crashing the service

## [REQ-006] Telegram Review, Editing & Approval Workflow

- **Weight:** 5
- **Priority:** P0
- **Depends On:** REQ-002, REQ-003, REQ-004, REQ-005
- **Description:** Provide a `grammy`-based Telegram bot interface restricted to `TELEGRAM_CHAT_ID` for triggering scans, switching agents, reviewing draft cards, editing individual fields, and explicitly publishing or discarding drafts.
- **Acceptance Criteria:**
  - [x] Middleware ignores all messages and rejects callback queries from chats other than `TELEGRAM_CHAT_ID`
  - [x] `/scan` triggers an independent manual scan without altering the daily schedule; `/find [all|public|unlisted|private] <query>` searches channel uploads and opens any video as an editable draft card
  - [x] `/agent` reports the active provider; `/agent <openai|gemini|custom>` switches it at runtime
  - [x] Styled HTML approval cards distinguish Shorts (`⚡`) from long videos (`🎬`), render thumbnail link previews, and provide inline buttons for **Publish**, **Discard**, **Visibility** (`public`/`unlisted`/`private`), and **Edit** (`title`, `summary`, `chapters` when applicable, `hashtags`, `tags`)
  - [x] Reply-based editing validates user input against `metadataSchema` and updates the stored draft and Telegram card
  - [x] Pressing **Publish** updates the YouTube video (and optional `privacyStatus`) once (guarded against double-clicks), removes the draft from `MemoryDraftStore`, and updates the card; pressing **Discard** discards the draft without touching YouTube; **Dismiss** on error cards deletes the message (falling back to editing after 48h)
  - [x] Supports Telegram webhook mode (`TELEGRAM_WEBHOOK_URL` + `createWebhookRouter` `/webhook`, `/scan`, `/health`) as well as long-polling fallback, with `bot.catch()` and expired callback query resilience

## [REQ-007] Automated Test Suite (No Live Credentials)

- **Weight:** 3
- **Priority:** P1
- **Depends On:** REQ-001, REQ-002, REQ-003, REQ-004, REQ-005, REQ-006
- **Description:** Provide deterministic unit and local-HTTP integration tests covering config parsing, schema validation, SRT compaction, agent adapters, draft store, scan/scheduler behavior, YouTube service, and Telegram bot interactions.
- **Acceptance Criteria:**
  - [x] `pnpm test` runs `tsx --test src/**/*.test.ts` using local HTTP test servers and fixtures without requiring live API credentials
  - [x] Integration tests cover end-to-end scan-to-Telegram-to-publish flows

---

# Milestone 2: Gemini YouTube URL Metadata Workflow (Implemented)

> See [implementation.md](../implementation.md) for the detailed technical design.

## [REQ-008] Candidate Enrichment Without Caption Downloads

- **Weight:** 2
- **Priority:** P1
- **Depends On:** REQ-002
- **Description:** Extend `VideoCandidate` and YouTube response validation with each video's canonical URL (`https://www.youtube.com/watch?v={id}`) and best available thumbnail URL, removing `captions.list` / `captions.download` calls from the Gemini URL workflow.
- **Acceptance Criteria:**
  - [x] `VideoCandidate` includes canonical YouTube URL, optional thumbnail URL, and optional `durationSeconds` parsed from `contentDetails.duration`
  - [x] Discovery flow does not call `captions.list` or `captions.download`

## [REQ-009] Gemini Interactions API Video URL Input & Discriminated Result Contract

- **Weight:** 5
- **Priority:** P1
- **Depends On:** REQ-004, REQ-008
- **Description:** Update the Gemini adapter to submit public YouTube URLs via Gemini's Interactions API and validate a discriminated `{ status: "success", metadata }` / `{ status: "error", error: { code, message } }` response, mapping provider failures to typed internal errors and retryability.
- **Acceptance Criteria:**
  - [x] Gemini adapter sends the public YouTube URL as a video input to the Interactions API using a supported model
  - [x] Responses are parsed with a discriminated Zod schema (`success` vs `error` with codes `transcript_unavailable`, `video_unavailable`, `unsupported_video`, `generation_failed`)
  - [x] Backend classifies retryability and sanitizes error messages without exposing credentials or raw payloads

## [REQ-010] Telegram Error Cards & Bounded Manual Retries

- **Weight:** 3
- **Priority:** P1
- **Depends On:** REQ-006, REQ-009
- **Description:** Send Telegram error cards when URL-based metadata generation fails, allowing up to three manual retries for recoverable errors while preserving approval-only publishing.
- **Acceptance Criteria:**
  - [x] Error cards display video title, public URL, thumbnail (when available), and a concise safe error reason
  - [x] **Retry** button is shown only for recoverable failures and capped at 3 manual attempts per video (no automatic retries)
  - [x] Concurrent duplicate retry callbacks for the same video are prevented
  - [x] Successful retry replaces the error card with the standard approval card
  - [x] Deterministic unit/integration tests cover permanent vs recoverable failures, retry limits, duplicate retry protection, and recovery to approval
