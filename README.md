# YouTube Metadata Agent

Scans a configured YouTube channel for public videos with blank descriptions,
drafts metadata with a configurable AI adapter, and waits for an authorized
Telegram user to approve or edit the draft.

- With `AGENT_PROVIDER=gemini`, Gemini analyzes the public YouTube video URL
  directly via the Interactions API without calling YouTube's caption download
  endpoints, and surfaces recoverable failures as Telegram error cards with up to
  three manual retries.
- With `AGENT_PROVIDER=openai` or `custom`, the service downloads an available
  SRT caption track and sends the compacted transcript to the configured agent.
- Videos shorter than 10 minutes (`< 600` seconds) omit generated chapters.

## Setup

1. Use Node.js 22 or newer and install dependencies with `pnpm install`.
2. Copy `.env.example` to `.env` and configure the Telegram bot, channel ID, and
   Google OAuth credentials. Keep `.env` private.
3. Generate an OAuth refresh token with `pnpm get-refresh-token`, then set
   `GOOGLE_REFRESH_TOKEN` in `.env`. Enable YouTube Data API v3 and authorize
   the Google account that manages the channel. The account must have access to
   the video's caption tracks.
4. Configure one agent:
   - `openai`: set `OPENAI_API_KEY` (or `OPENAI_BASE_URL` for an
     OpenAI-compatible provider such as OpenRouter, Groq, or Ollama).
   - `gemini`: set `GEMINI_API_KEY` (and a `GEMINI_MODEL` that supports YouTube URL input).
   - `custom`: set `CUSTOM_AGENT_URL`; optionally set `CUSTOM_AGENT_TOKEN`.
5. Set `TELEGRAM_CHAT_ID` to the numeric chat ID authorized to receive cards and
   approve metadata. The bot ignores updates from all other chats.

`/agent` reports the active adapter; `/agent openai`, `/agent gemini`, or
`/agent custom` switches it at runtime. Provider-specific model defaults are
available in `.env.example`; `AGENT_MODEL` overrides the model for any adapter
that accepts one.

AI requests are paced by `AI_RPM_LIMIT` (default `15` requests/minute) and
automatically retry transient `429` rate-limit responses up to `AI_MAX_RETRIES`
times (default `2`) using `Retry-After` or exponential backoff.

## Run

- `pnpm dev` runs the service with `tsx`.
- `pnpm build` compiles strict TypeScript into `dist/`.
- `pnpm typecheck` type-checks application code and tests.
- `pnpm test` runs unit and local-HTTP integration tests without live credentials.
- `pnpm start` runs the compiled service.
- The service scans once daily at `SCAN_TIME_UTC` (UTC, `HH:mm` format;
  defaults to `09:00`). It waits for the next scheduled time after startup;
  it does not scan immediately or catch up on a missed run.
- `/scan` starts an independent manual scan and does not change the daily
  schedule.
- `/find [all|public|unlisted|private] <query>` searches channel uploads by
  title, video ID, or YouTube URL (including non-public videos) and lets you
  open any result as an editable card with a **Visibility** toggle (`Public` /
  `Unlisted` / `Private`).
- **Webhook mode:** Set `TELEGRAM_WEBHOOK_URL` (e.g. `https://example.com/webhook`)
  to register a Telegram webhook instead of long-polling. The built-in HTTP
  server listens on `HOST:PORT` (default `0.0.0.0:3000`) and exposes:
  - `POST <TELEGRAM_WEBHOOK_PATH>` (default `/webhook`, optionally verified via
    `TELEGRAM_WEBHOOK_SECRET`) for Telegram updates
  - `GET|POST /scan` (optionally protected by `SCAN_WEBHOOK_SECRET` Bearer
    auth) for external cron/webhook scan triggers
  - `GET /health` for readiness checks

YouTube caption API calls (used by `openai` and `custom`) consume significant
quota. If Google reports exhausted quota, the current scan stops instead of
attempting transcripts for the remaining videos. Check the YouTube Data API v3
quota page in Google Cloud Console; wait for the daily reset or request a quota
increase before retrying. Using `AGENT_PROVIDER=gemini` avoids caption API calls
altogether.

Drafts and active edit prompts are held in memory. Restarting the process loses
pending drafts; replace `DraftStore` with a persistent implementation if drafts
must survive deployments. Publishing only occurs after pressing **Publish** on
the Telegram approval card.

## Custom agent contract

The configured webhook receives a JSON `POST` containing `video`, compact
timestamped `transcript`, and the shared `prompt`. If configured, the token is
sent as a bearer token. Respond with the metadata object directly or as a
`{"metadata": ...}` property. Every response is validated against the same
strict Zod schema used by the built-in adapters.
# social-manager
