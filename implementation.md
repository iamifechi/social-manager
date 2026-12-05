# Gemini YouTube URL Metadata Workflow

## Goal

Generate reviewable metadata for public channel videos with blank descriptions without downloading caption tracks through the YouTube Data API. Use the existing YouTube OAuth integration to find videos and their details, then use Gemini's YouTube URL video input to analyze each candidate.

This document describes the intended implementation. It does not change application code.

## Workflow

1. **Discover uploads.** Use the configured channel's uploads playlist and YouTube Data API to page through uploads and retrieve video metadata in batches. Validate each external response.
2. **Select candidates.** Keep videos whose current description is blank. Include the ID, title, current description, `publishedAt`, canonical URL (`https://www.youtube.com/watch?v={id}`), and best available thumbnail URL in the candidate.
3. **Request metadata from Gemini.** Send the candidate URL as a video input together with a text prompt requesting accurate title, description summary, timestamped chapters, hashtags, and tags. Do not call `captions.list` or `captions.download`.
4. **Validate the result.** Parse a discriminated JSON result with Zod. Accept success only when its `metadata` matches the existing `VideoMetadata` schema. Convert a declared agent error or provider/API failure into a typed internal error.
5. **Continue the approval flow on success.** Store the validated metadata draft and send the existing Telegram approval card. Publishing remains gated on the user's explicit approval.
6. **Send an error card on failure.** Include the video title, link, thumbnail when available, a concise safe error reason, and a Retry button only when the failure is recoverable and retry attempts remain. Dismissing an error should not publish or update the video.

## Gemini request and model requirements

Gemini's documented YouTube URL input uses the **Interactions API**, with a video input whose `uri` is the public YouTube URL. The current service's Gemini adapter uses the `generateContent` endpoint and sends transcript text, so URL processing requires changing that request contract and validating the Interactions API response shape.

Use a Gemini model that currently supports YouTube URL input. Do not assume the existing `GEMINI_MODEL` default supports this feature; verify model availability and project access during setup. Configure `AGENT_PROVIDER=gemini`, `GEMINI_API_KEY`, and a supported `GEMINI_MODEL`.

The Gemini URL input feature is documented as preview; pricing and rate limits may change. It supports **public** YouTube videos, not private or unlisted videos. Confirm current limitations before deployment:

- [Gemini video understanding: YouTube URLs](https://aistudio.google.com/docs/video-understanding#youtube)

## Agent result contract

Use a discriminated response so the application can distinguish generated metadata from a retrieval/generation failure:

```json
{
  "status": "success",
  "metadata": {
    "title": "Generated title",
    "summary": "Generated description text",
    "chapters": [{ "timestamp": "00:00", "title": "Introduction" }],
    "hashtags": ["#Example"],
    "tags": ["example topic"]
  }
}
```

```json
{
  "status": "error",
  "error": {
    "code": "transcript_unavailable",
    "message": "A transcript or usable video content was not available."
  }
}
```

The success metadata must continue to satisfy the existing strict schema. The backend, not the model, classifies retryability. Treat model-declared errors as untrusted input: validate their shape and code, sanitize the message before displaying it, and do not expose credentials, raw provider payloads, or stack traces in Telegram.

Suggested error codes:

- `transcript_unavailable`: the model could not access transcript or usable speech content.
- `video_unavailable`: the URL is inaccessible, removed, or not public.
- `unsupported_video`: the provider cannot process this URL or media.
- `generation_failed`: the provider returned an unusable or invalid result.

Provider-level timeouts, rate limits, and HTTP failures should be represented as typed application errors rather than relying on model-generated error text.

## Telegram error and retry behavior

- Keep success cards, editing, approval, and publishing behavior unchanged.
- Render failure cards with the video title, public URL, thumbnail (if available), and concise error details.
- Offer **Retry** only for recoverable failures and only up to three manual retry attempts per video. Do not retry automatically.
- Do not offer an immediate retry for confirmed permanent access failures or exhausted provider quota. If a provider supplies a retry-after time, show it and defer retry availability until then.
- Prevent duplicate concurrent retries for the same video. Track the failure and attempt count so repeated callbacks cannot bypass the limit. The current draft store is in-memory, so this state will not survive a process restart unless the store is made persistent.
- A retry reuses the same video candidate and updates the existing error card on failure; on success, replace it with the normal approval card.

## Quota and operational boundaries

This removes the application's YouTube caption-list/download calls, which are the expensive part of transcript retrieval in the current flow. It does **not** make all YouTube API usage free: channel, upload-playlist, and video metadata requests still consume the configured YouTube Data API project's quota.

Gemini usage has separate pricing, quotas, and rate limits. Gemini's public URL processing limits can change independently of YouTube Data API quota. `/scan` and the scheduled scan still inspect channel uploads; avoid repeated manual scans when either provider reports quota exhaustion.

There is no fallback to the YouTube captions API in this workflow. A failed URL-based retrieval produces an error card instead.

## Implementation checklist

- Extend the video candidate and validated YouTube response shape with canonical URL and thumbnail URL.
- Add a Gemini URL-generation method using the supported Interactions API and validate its response.
- Add the success/error result schema and map provider/retrieval errors to stable internal codes and retryability.
- Add stored error/retry state and Telegram error-card callbacks with authorization, duplicate protection, and the three-retry limit.
- Preserve the existing approval-only publishing path.
- Add deterministic tests for YouTube candidate details, Gemini request/response parsing, permanent and recoverable failures, retry limits, duplicate retries, and success transitioning to approval.
- Verify manually with a public video and a configured Gemini model that supports YouTube URL input; do not require live credentials in automated tests.
