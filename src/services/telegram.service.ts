import type { IncomingMessage, ServerResponse } from "node:http";
import { Bot, GrammyError, InlineKeyboard, webhookCallback, type Context } from "grammy";
import { z } from "zod";
import {
  MetadataGenerationError,
  sanitizeErrorMessage,
} from "../agents/agent.interface.js";
import type { AgentFactory } from "../agents/agent.factory.js";
import type { VideoMetadata } from "../types/metadata.js";
import {
  isShortCandidate,
  metadataSchema,
  MIN_CHAPTER_VIDEO_DURATION_SECONDS,
  normalizeMetadataForVideo,
  privacyStatusSchema,
  type MetadataDraft,
  type MetadataErrorInfo,
  type VideoCandidate,
  type VideoErrorState,
  type VideoPrivacyStatus,
} from "../types/metadata.js";
import { parseDescriptionToMetadata } from "../templates/description.js";
import type { DraftStore } from "../store/draft.store.js";
import type { YouTubeService } from "./youtube.service.js";

const MAX_RETRY_ATTEMPTS = 3;

// Validate callback data before using draft IDs or editable field names.
const callbackSchema = z.discriminatedUnion("action", [
  z.object({ action: z.literal("approve"), draftId: z.string().uuid() }),
  z.object({ action: z.literal("cancel"), draftId: z.string().uuid() }),
  z.object({
    action: z.literal("edit"),
    draftId: z.string().uuid(),
    field: z.enum(["title", "summary", "chapters", "hashtags", "tags"]),
  }),
  z.object({ action: z.literal("vis"), draftId: z.string().uuid() }),
  z.object({ action: z.literal("visback"), draftId: z.string().uuid() }),
  z.object({
    action: z.literal("setvis"),
    draftId: z.string().uuid(),
    privacyStatus: privacyStatusSchema,
  }),
  z.object({ action: z.literal("open"), videoId: z.string().min(1) }),
  z.object({ action: z.literal("retry"), errorId: z.string().uuid() }),
  z.object({ action: z.literal("dismiss"), errorId: z.string().uuid() }),
]);

type EditableField = "title" | "summary" | "chapters" | "hashtags" | "tags";

interface EditPrompt {
  draftId: string;
  field: EditableField;
  promptMessageId: number;
  cardMessageId: number;
}

/** Configuration for running {@link TelegramService} in webhook mode. */
export interface TelegramWebhookOptions {
  /** Public HTTPS URL registered with Telegram `setWebhook`. */
  url?: string;
  /** Optional secret token sent in `X-Telegram-Bot-Api-Secret-Token` and verified on incoming requests. */
  secretToken?: string;
}

/**
 * Telegram bot service for reviewing, editing, retrying, and publishing
 * generated YouTube metadata drafts within a single authorized chat.
 */
export class TelegramService {
  readonly bot: Bot;
  // A chat can have only one active reply-based edit prompt at a time.
  private readonly editPrompts = new Map<string, EditPrompt>();
  // Prevent double-clicks from triggering concurrent YouTube updates.
  private readonly publishingDrafts = new Set<string>();
  // Prevent duplicate concurrent retries for the same error card.
  private readonly retryingErrors = new Set<string>();
  private pollingActive = false;

  constructor(
    token: string,
    private readonly chatId: string,
    private readonly drafts: DraftStore,
    private readonly youtube: YouTubeService,
    private readonly agents: AgentFactory,
    private readonly onScan: () => Promise<void>,
    apiRoot?: string,
    private readonly onRetry?: (video: VideoCandidate) => Promise<VideoMetadata>,
    private readonly webhookOptions?: TelegramWebhookOptions,
  ) {
    this.bot = new Bot(token, {
      client: apiRoot ? { apiRoot } : {},
    });
    this.registerHandlers();
  }

  /**
   * Registers bot commands and either configures Telegram's webhook (`TELEGRAM_WEBHOOK_URL`)
   * or falls back to long-polling when no webhook URL is configured.
   */
  async start(): Promise<void> {
    await this.bot.api.setMyCommands([
      { command: "scan", description: "Scan the channel for missing descriptions" },
      { command: "find", description: "Search channel videos by title, ID, or visibility" },
      { command: "agent", description: "Show or switch metadata agent" },
    ]);

    if (this.webhookOptions?.url) {
      await this.bot.init();
      await this.bot.api.setWebhook(this.webhookOptions.url, {
        ...(this.webhookOptions.secretToken
          ? { secret_token: this.webhookOptions.secretToken }
          : {}),
      });
      console.info(`Telegram webhook registered at ${this.webhookOptions.url}`);
      return;
    }

    this.pollingActive = true;
    void this.bot.start({
      onStart: () => console.info("Telegram bot polling started"),
    }).catch((error: unknown) => {
      this.pollingActive = false;
      console.error("Telegram polling stopped unexpectedly", error);
    });
  }

  /** Returns a Node HTTP handler for incoming Telegram webhook requests. */
  createWebhookHandler(): (request: IncomingMessage, response: ServerResponse) => Promise<void> {
    let handler: ((request: IncomingMessage, response: ServerResponse) => Promise<void>) | undefined;
    return async (request, response) => {
      if (!handler) {
        handler = webhookCallback(this.bot, "http", {
          ...(this.webhookOptions?.secretToken
            ? { secretToken: this.webhookOptions.secretToken }
            : {}),
        });
      }
      return handler(request, response);
    };
  }

  /** Stops Telegram bot polling during graceful shutdown. */
  async stop(): Promise<void> {
    if (!this.pollingActive) return;
    this.pollingActive = false;
    await this.bot.stop();
  }

  /**
   * Persists a new metadata draft and delivers its interactive approval card.
   * Removes the draft if Telegram delivery fails so the video can be retried later.
   */
  async sendDraft(video: VideoCandidate, metadata: VideoMetadata): Promise<void> {
    const draft: MetadataDraft = {
      id: crypto.randomUUID(),
      video,
      metadata,
      createdAt: new Date().toISOString(),
    };
    await this.drafts.save(draft);
    try {
      await this.bot.api.sendMessage(
        this.chatId,
        this.renderDraft(draft),
        this.cardMessageOptions(draft.video, this.keyboard(draft)),
      );
    } catch (error) {
      // Remove drafts whose approval card could not be delivered.
      await this.drafts.remove(draft.id);
      throw error;
    }
  }

  /**
   * Persists or updates a video failure state and sends an error card with
   * a bounded manual Retry button (when retryable) and a Dismiss button.
   */
  async sendErrorCard(video: VideoCandidate, error: MetadataErrorInfo): Promise<void> {
    const existing = await this.drafts.findErrorByVideoId(video.id);
    const nextRetryAt = error.retryAfterSeconds
      ? new Date(Date.now() + error.retryAfterSeconds * 1000).toISOString()
      : undefined;
    const state: VideoErrorState = {
      id: existing?.id ?? crypto.randomUUID(),
      video,
      error,
      attempts: existing?.attempts ?? 0,
      maxAttempts: existing?.maxAttempts ?? MAX_RETRY_ATTEMPTS,
      ...(nextRetryAt ? { nextRetryAt } : {}),
      ...(existing?.messageId !== undefined ? { messageId: existing.messageId } : {}),
      updatedAt: new Date().toISOString(),
    };
    await this.drafts.saveError(state);
    try {
      const sent = await this.bot.api.sendMessage(
        this.chatId,
        this.renderErrorCard(state),
        this.cardMessageOptions(state.video, this.errorKeyboard(state)),
      );
      state.messageId = sent.message_id;
      await this.drafts.saveError(state);
    } catch (sendError) {
      if (!existing) await this.drafts.removeError(state.id);
      throw sendError;
    }
  }

  private registerHandlers(): void {
    this.bot.catch((botError) => {
      if (isExpiredCallbackError(botError.error)) {
        console.warn("Ignored expired Telegram callback query");
        return;
      }
      console.error("Unhandled Telegram bot error", botError.error);
    });

    // Restrict commands, edits, and approvals to the configured Telegram chat.
    this.bot.use(async (ctx, next) => {
      if (String(ctx.chat?.id ?? "") !== this.chatId) {
        if (ctx.callbackQuery) await this.answerCallback(ctx, "Not authorized");
        return;
      }
      await next();
    });

    this.bot.command("scan", async (ctx) => {
      await ctx.reply("Scanning the channel for videos missing descriptions…");
      try {
        await this.onScan();
      } catch (error) {
        console.error("Telegram-requested scan failed", error);
        await ctx.reply(`Scan failed: ${errorMessage(error)}`);
      }
    });

    this.bot.command("find", async (ctx) => {
      const rawArgs = (ctx.message?.text ?? "").replace(/^\/find(?:@\S+)?\s*/i, "").trim();
      if (!rawArgs) {
        await ctx.reply(
          "Usage: /find [all|public|unlisted|private] <title, video ID, or URL>\nExamples:\n/find grace series\n/find private\n/find unlisted keynote",
        );
        return;
      }

      const [firstToken = "", ...restTokens] = rawArgs.split(/\s+/);
      const lowerFirst = firstToken.toLowerCase();
      const hasVisibilityFilter =
        lowerFirst === "all"
        || lowerFirst === "public"
        || lowerFirst === "unlisted"
        || lowerFirst === "private";
      const visibility: "all" | VideoPrivacyStatus = hasVisibilityFilter
        ? (lowerFirst as "all" | VideoPrivacyStatus)
        : "all";
      const query = hasVisibilityFilter ? restTokens.join(" ") : rawArgs;

      try {
        const results = await this.youtube.searchChannelVideos({ query, visibility, limit: 8 });
        if (results.length === 0) {
          await ctx.reply(`No videos found (${visibility}) matching "${query || "*"}".`);
          return;
        }
        const keyboard = new InlineKeyboard();
        const lines = [`<b>Found ${results.length} video(s)</b> <i>(filter: ${visibility})</i>\n`];
        for (const { candidate } of results) {
          const typeIcon = isShortCandidate(candidate) ? "⚡" : "🎬";
          const visIcon = privacyIcon(candidate.privacyStatus);
          lines.push(`${typeIcon} ${visIcon} ${escapeHtml(candidate.title)} (<code>${escapeHtml(candidate.id)}</code>)`);
          const label = `${typeIcon} ${visIcon} ${candidate.title.slice(0, 40)}`;
          keyboard.text(label, `open:${candidate.id}`).row();
        }
        await ctx.reply(lines.join("\n"), {
          parse_mode: "HTML",
          reply_markup: keyboard,
        });
      } catch (error) {
        console.error("Video search failed", error);
        await ctx.reply(`Search failed: ${errorMessage(error)}`);
      }
    });

    this.bot.command("agent", async (ctx) => {
      const [, requestedProvider] = (ctx.message?.text ?? "").trim().split(/\s+/, 2);
      if (!requestedProvider) {
        await ctx.reply(`Current agent: ${this.agents.currentProvider}. Switch with /agent openai, /agent gemini, or /agent custom.`);
        return;
      }
      try {
        const agent = this.agents.create(requestedProvider);
        const provider = this.agents.setProvider(agent.provider);
        await ctx.reply(`Metadata agent switched to ${provider}.`);
      } catch (error) {
        await ctx.reply(`Could not switch agent: ${errorMessage(error)}`);
      }
    });

    this.bot.on("callback_query:data", async (ctx) => this.handleCallback(ctx));
    this.bot.on("message:text", async (ctx) => this.handleEditReply(ctx));
  }

  private async handleCallback(ctx: Context): Promise<void> {
    const callbackData = ctx.callbackQuery?.data;
    if (!callbackData) {
      await this.answerCallback(ctx, "This action is invalid or expired.");
      return;
    }
    const [action, targetId, arg] = callbackData.split(":");
    const parsedInput = action === "retry" || action === "dismiss"
      ? { action, errorId: targetId }
      : action === "open"
      ? { action, videoId: targetId }
      : action === "setvis"
      ? { action, draftId: targetId, privacyStatus: arg }
      : {
        action,
        draftId: targetId,
        ...(arg ? { field: arg } : {}),
      };
    const callback = callbackSchema.safeParse(parsedInput);
    if (!callback.success) {
      await this.answerCallback(ctx, "This action is invalid or expired.");
      return;
    }

    if (callback.data.action === "open") {
      await this.handleOpenVideo(ctx, callback.data.videoId);
      return;
    }

    if (callback.data.action === "retry" || callback.data.action === "dismiss") {
      await this.handleErrorCallback(ctx, callback.data);
      return;
    }

    const draft = await this.drafts.get(callback.data.draftId);
    if (!draft) {
      await this.answerCallback(ctx, "This draft has expired.");
      return;
    }
    if (callback.data.action === "cancel") {
      await this.drafts.remove(draft.id);
      await ctx.editMessageText("Draft discarded.");
      await this.answerCallback(ctx);
      return;
    }
    if (callback.data.action === "edit") {
      const cardMessageId = ctx.callbackQuery?.message?.message_id;
      if (cardMessageId === undefined) {
        await this.answerCallback(ctx, "Could not locate the draft card.");
        return;
      }
      const prompt = await ctx.reply(
        editInstructions(callback.data.field),
        { reply_to_message_id: cardMessageId },
      );
      this.editPrompts.set(String(ctx.chat?.id), {
        draftId: draft.id,
        field: callback.data.field,
        promptMessageId: prompt.message_id,
        cardMessageId,
      });
      await this.answerCallback(ctx);
      return;
    }
    if (callback.data.action === "vis") {
      await ctx.editMessageReplyMarkup({ reply_markup: this.visibilityKeyboard(draft) });
      await this.answerCallback(ctx);
      return;
    }
    if (callback.data.action === "visback") {
      await ctx.editMessageReplyMarkup({ reply_markup: this.keyboard(draft) });
      await this.answerCallback(ctx);
      return;
    }
    if (callback.data.action === "setvis") {
      draft.privacyStatus = callback.data.privacyStatus;
      await this.drafts.save(draft);
      await ctx.editMessageText(
        this.renderDraft(draft),
        this.cardMessageOptions(draft.video, this.keyboard(draft)),
      );
      await this.answerCallback(ctx, `Visibility set to ${callback.data.privacyStatus}.`);
      return;
    }

    // Publishing is only reachable through the explicit approval button.
    if (this.publishingDrafts.has(draft.id)) {
      await this.answerCallback(ctx, "This draft is already being published.");
      return;
    }
    this.publishingDrafts.add(draft.id);
    await this.answerCallback(ctx, "Publishing approved metadata…");
    try {
      await this.youtube.updateVideoMetadata(
        draft.video.id,
        draft.metadata,
        draft.privacyStatus ? { privacyStatus: draft.privacyStatus } : undefined,
      );
      await this.drafts.remove(draft.id);
    } catch (error) {
      console.error(`YouTube update failed for video ${draft.video.id}`, error);
      await ctx.reply(`YouTube update failed: ${errorMessage(error)}. The draft is still available to retry.`);
      return;
    } finally {
      this.publishingDrafts.delete(draft.id);
    }
    try {
      await ctx.editMessageText(`Published metadata for "${draft.metadata.title}".`);
    } catch (error) {
      console.error(`Could not update the approval card for published video ${draft.video.id}`, error);
      await ctx.reply(`Metadata was published for "${draft.metadata.title}", but the approval card could not be updated.`);
    }
  }

  private async handleEditReply(ctx: Context): Promise<void> {
    const chatId = String(ctx.chat?.id ?? "");
    const pending = this.editPrompts.get(chatId);
    if (!pending || ctx.message?.reply_to_message?.message_id !== pending.promptMessageId) return;

    const text = ctx.message?.text;
    if (!text) return;
    const draft = await this.drafts.get(pending.draftId);
    if (!draft) {
      this.editPrompts.delete(chatId);
      await ctx.reply("That draft is no longer available.");
      return;
    }

    const updated = applyFieldEdit(draft.metadata, pending.field, text);
    const parsed = metadataSchema.safeParse(updated);
    if (!parsed.success) {
      await ctx.reply(`That value is invalid: ${parsed.error.issues.map((issue) => issue.message).join("; ")}. Reply again to the edit prompt.`);
      return;
    }

    // Save edits to the draft only; the user must still approve before publishing.
    draft.metadata = parsed.data;
    await this.drafts.save(draft);
    this.editPrompts.delete(chatId);
    try {
      await this.bot.api.editMessageText(
        this.chatId,
        pending.cardMessageId,
        this.renderDraft(draft),
        this.cardMessageOptions(draft.video, this.keyboard(draft)),
      );
    } catch (error) {
      console.error(`Could not refresh the approval card for draft ${draft.id}`, error);
      await ctx.reply("Draft updated. Use its original approval card to publish.");
    }
    await ctx.reply(`${pending.field} updated.`);
  }

  private cardMessageOptions(video: VideoCandidate, replyMarkup: InlineKeyboard) {
    return {
      parse_mode: "HTML" as const,
      reply_markup: replyMarkup,
      link_preview_options: {
        is_disabled: false,
        url: video.thumbnailUrl ?? video.url,
        prefer_large_media: true,
        show_above_text: true,
      },
    };
  }

  private keyboard(draft: MetadataDraft): InlineKeyboard {
    const isShort = isShortCandidate(draft.video);
    const supportsChapters = !isShort && (
      draft.video.durationSeconds === undefined
      || draft.video.durationSeconds >= MIN_CHAPTER_VIDEO_DURATION_SECONDS
    );
    const kb = new InlineKeyboard()
      .text("✅ Publish", `approve:${draft.id}`)
      .text("🗑 Discard", `cancel:${draft.id}`)
      .row()
      .text("✏️ Title", `edit:${draft.id}:title`)
      .text("✏️ Summary", `edit:${draft.id}:summary`)
      .row();

    if (supportsChapters) {
      kb.text("✏️ Chapters", `edit:${draft.id}:chapters`);
    }
    return kb
      .text("✏️ Hashtags", `edit:${draft.id}:hashtags`)
      .text("✏️ Tags", `edit:${draft.id}:tags`)
      .row()
      .text("👁 Visibility", `vis:${draft.id}`);
  }

  private visibilityKeyboard(draft: MetadataDraft): InlineKeyboard {
    const current = draft.privacyStatus ?? draft.video.privacyStatus;
    const mark = (status: VideoPrivacyStatus, label: string) =>
      current === status ? `• ${label}` : label;
    return new InlineKeyboard()
      .text(mark("public", "🌐 Public"), `setvis:${draft.id}:public`)
      .text(mark("unlisted", "🔗 Unlisted"), `setvis:${draft.id}:unlisted`)
      .text(mark("private", "🔒 Private"), `setvis:${draft.id}:private`)
      .row()
      .text("⬅️ Back", `visback:${draft.id}`);
  }

  private async handleOpenVideo(ctx: Context, videoId: string): Promise<void> {
    try {
      const record = await this.youtube.getVideoById(videoId);
      if (!record) {
        await this.answerCallback(ctx, "Video not found on channel.");
        return;
      }
      const existingDraft = await this.drafts.findByVideoId(record.candidate.id);
      const draft: MetadataDraft = existingDraft ?? {
        id: crypto.randomUUID(),
        video: record.candidate,
        metadata: parseDescriptionToMetadata(
          record.candidate.title,
          record.candidate.description,
          record.tags,
        ),
        createdAt: new Date().toISOString(),
        ...(record.candidate.privacyStatus
          ? { privacyStatus: record.candidate.privacyStatus }
          : {}),
      };
      await this.drafts.save(draft);
      await this.bot.api.sendMessage(
        this.chatId,
        this.renderDraft(draft),
        this.cardMessageOptions(draft.video, this.keyboard(draft)),
      );
      await this.answerCallback(ctx);
    } catch (error) {
      console.error(`Could not open video ${videoId}`, error);
      await this.answerCallback(ctx, `Failed to load video: ${errorMessage(error)}`);
    }
  }

  private renderDraft(draft: MetadataDraft): string {
    const { metadata, video } = draft;
    const isShort = isShortCandidate(video);
    const duration = formatDurationBadge(video.durationSeconds);
    const badge = isShort ? "⚡ <b>YOUTUBE SHORT • REVIEW</b>" : "🎬 <b>YOUTUBE VIDEO • REVIEW</b>";
    const header = duration ? `${badge}  <i>(${duration})</i>` : badge;
    const watchLabel = isShort ? "Watch Short on YouTube" : "Watch Video on YouTube";

    const showChapters = !isShort && (
      video.durationSeconds === undefined
      || video.durationSeconds >= MIN_CHAPTER_VIDEO_DURATION_SECONDS
      || metadata.chapters.length > 0
    );
    const chaptersText = metadata.chapters.length
      ? metadata.chapters.map((chapter) => `${chapter.timestamp} ${chapter.title}`).join("\n")
      : "(none)";

    const renderWithSummary = (summaryText: string): string => {
      const sections = [
        `${header}\n<a href="${escapeHtml(video.url)}">${watchLabel}</a> • <code>${escapeHtml(video.id)}</code>`,
        `<b>Title</b>\n${escapeHtml(metadata.title)}`,
        `<b>Caption</b>\n<blockquote expandable>${escapeHtml(summaryText)}</blockquote>`,
      ];
      if (showChapters) {
        sections.push(`<b>Chapters</b>\n<pre>${escapeHtml(chaptersText)}</pre>`);
      }
      sections.push(`<b>Hashtags</b>\n${escapeHtml(metadata.hashtags.join(" ") || "(none)")}`);
      sections.push(`<b>Tags</b>\n<code>${escapeHtml(metadata.tags.join(", ") || "(none)")}</code>`);
      const visibility = draft.privacyStatus ?? video.privacyStatus;
      if (visibility) {
        sections.push(`<b>Visibility</b>\n${formatPrivacyLabel(visibility)}`);
      }
      return sections.join("\n\n");
    };

    const full = renderWithSummary(metadata.summary);
    if (full.length <= 4000) return full;

    // Trim summary before HTML assembly so tags are never sliced mid-element.
    const overflow = full.length - 4000 + 20;
    const trimmedSummary = metadata.summary.length > overflow
      ? `${metadata.summary.slice(0, metadata.summary.length - overflow)}…`
      : metadata.summary.slice(0, 200);
    return renderWithSummary(trimmedSummary);
  }

  private async handleErrorCallback(
    ctx: Context,
    callback: { action: "retry" | "dismiss"; errorId: string },
  ): Promise<void> {
    const state = await this.drafts.getError(callback.errorId);
    if (!state) {
      await this.answerCallback(ctx, "This error card has expired.");
      return;
    }

    if (callback.action === "dismiss") {
      await this.drafts.removeError(state.id);
      await this.deleteOrEditCard(ctx, `Dismissed metadata error for "${state.video.title}".`);
      await this.answerCallback(ctx);
      return;
    }

    if (this.retryingErrors.has(state.id)) {
      await this.answerCallback(ctx, "Retry is already in progress.");
      return;
    }
    if (!state.error.retryable || state.attempts >= state.maxAttempts) {
      await this.answerCallback(ctx, "No retries remaining for this video.");
      return;
    }
    if (state.nextRetryAt && Date.parse(state.nextRetryAt) > Date.now()) {
      await this.answerCallback(ctx, `Retry available after ${state.nextRetryAt}.`);
      return;
    }

    this.retryingErrors.add(state.id);
    state.attempts += 1;
    state.updatedAt = new Date().toISOString();
    delete state.nextRetryAt;
    await this.drafts.saveError(state);
    await this.answerCallback(ctx, "Retrying metadata generation…");

    try {
      const metadata = await this.retryVideo(state.video);
      await this.drafts.removeError(state.id);
      const draft: MetadataDraft = {
        id: crypto.randomUUID(),
        video: state.video,
        metadata,
        createdAt: new Date().toISOString(),
      };
      await this.drafts.save(draft);
      try {
        await ctx.editMessageText(
          this.renderDraft(draft),
          this.cardMessageOptions(draft.video, this.keyboard(draft)),
        );
      } catch (editError) {
        await this.drafts.remove(draft.id);
        throw editError;
      }
    } catch (error) {
      state.error = toMetadataErrorInfo(error);
      if (state.error.retryAfterSeconds) {
        state.nextRetryAt = new Date(Date.now() + state.error.retryAfterSeconds * 1000).toISOString();
      }
      state.updatedAt = new Date().toISOString();
      await this.drafts.saveError(state);
      try {
        await ctx.editMessageText(
          this.renderErrorCard(state),
          this.cardMessageOptions(state.video, this.errorKeyboard(state)),
        );
      } catch (editError) {
        console.error(`Could not refresh error card for video ${state.video.id}`, editError);
      }
    } finally {
      this.retryingErrors.delete(state.id);
    }
  }

  private async retryVideo(video: VideoCandidate): Promise<VideoMetadata> {
    if (this.onRetry) {
      return normalizeMetadataForVideo(await this.onRetry(video), video);
    }
    const agent = this.agents.create();
    if (!agent.generateFromUrl) {
      throw new MetadataGenerationError({
        code: "generation_failed",
        message: `Agent "${agent.provider}" does not support direct URL retries.`,
        retryable: false,
      });
    }
    return normalizeMetadataForVideo(await agent.generateFromUrl(video), video);
  }

  private errorKeyboard(state: VideoErrorState): InlineKeyboard {
    const keyboard = new InlineKeyboard();
    if (state.error.retryable && state.attempts < state.maxAttempts) {
      keyboard.text("🔄 Retry", `retry:${state.id}`);
    }
    return keyboard.text("✖️ Dismiss", `dismiss:${state.id}`);
  }

  private renderErrorCard(state: VideoErrorState): string {
    const isShort = isShortCandidate(state.video);
    const duration = formatDurationBadge(state.video.durationSeconds);
    const badge = isShort ? "⚡ <b>YOUTUBE SHORT • ERROR</b>" : "🎬 <b>YOUTUBE VIDEO • ERROR</b>";
    const header = duration ? `${badge}  <i>(${duration})</i>` : badge;
    const remaining = Math.max(0, state.maxAttempts - state.attempts);
    const retryLine = !state.error.retryable
      ? "Retry: Not available for this error."
      : remaining === 0
      ? "Retry: Limit reached (0 of 3 remaining)."
      : state.nextRetryAt
      ? `Retry: Available after ${state.nextRetryAt} (${remaining} of ${state.maxAttempts} remaining).`
      : `Retry: ${remaining} of ${state.maxAttempts} remaining.`;

    const lines = [
      `${header}\n<a href="${escapeHtml(state.video.url)}">Watch on YouTube</a>`,
      `<b>Title</b>\n${escapeHtml(state.video.title)}`,
      `<blockquote><b>${escapeHtml(state.error.code)}</b>: ${escapeHtml(state.error.message)}</blockquote>`,
      `<i>${escapeHtml(retryLine)}</i>`,
    ];
    const text = lines.join("\n\n");
    return text.length > 4000 ? `${text.slice(0, 3990)}…` : text;
  }

  private async deleteOrEditCard(ctx: Context, fallbackText: string): Promise<void> {
    try {
      await ctx.deleteMessage();
    } catch {
      // Telegram restricts bot message deletion after 48 hours; fall back to editing.
      await ctx.editMessageText(fallbackText);
    }
  }

  private async answerCallback(ctx: Context, text?: string): Promise<void> {
    try {
      await ctx.answerCallbackQuery(text ? { text } : undefined);
    } catch (error) {
      if (isExpiredCallbackError(error)) {
        console.warn("Ignored expired Telegram callback query");
        return;
      }
      throw error;
    }
  }
}

function isExpiredCallbackError(error: unknown): boolean {
  if (!(error instanceof GrammyError)) return false;
  return error.error_code === 400
    && /query is too old|query id is invalid/i.test(error.description);
}

function toMetadataErrorInfo(error: unknown): MetadataErrorInfo {
  if (error instanceof MetadataGenerationError) return error.info;
  return {
    code: "generation_failed",
    message: sanitizeErrorMessage(
      error instanceof Error ? error.message : "",
      "Metadata generation failed.",
    ),
    retryable: true,
  };
}

function editInstructions(field: EditableField): string {
  const examples: Record<EditableField, string> = {
    title: "Reply to this message with the new title.",
    summary: "Reply to this message with the new description summary.",
    chapters: "Reply with one chapter per line, formatted as MM:SS | Chapter title. Reply with - to clear all chapters.",
    hashtags: "Reply with hashtags separated by spaces or commas. Reply with - to clear them.",
    tags: "Reply with tags separated by commas. Reply with - to clear them.",
  };
  return examples[field];
}

function applyFieldEdit(metadata: VideoMetadata, field: EditableField, input: string): VideoMetadata {
  // Telegram cannot send an empty text message, so "-" clears array fields.
  switch (field) {
    case "title":
      return { ...metadata, title: input.trim() };
    case "summary":
      return { ...metadata, summary: input.trim() };
    case "chapters":
      return {
        ...metadata,
        chapters: input.trim() === "-" ? [] : input.split(/\r?\n/).filter(Boolean).map((line) => {
          const separator = line.indexOf("|");
          return separator < 0
            ? { timestamp: "", title: line.trim() }
            : { timestamp: line.slice(0, separator).trim(), title: line.slice(separator + 1).trim() };
        }),
      };
    case "hashtags":
      return {
        ...metadata,
        hashtags: input.trim() === "-"
          ? []
          : input.split(/[,\s]+/).map((value) => value.trim()).filter(Boolean),
      };
    case "tags":
      return {
        ...metadata,
        tags: input.trim() === "-"
          ? []
          : input.split(",").map((value) => value.trim()).filter(Boolean),
      };
  }
}

function errorMessage(error: unknown): string {
  return error instanceof Error ? error.message : "unknown error";
}

function escapeHtml(text: string): string {
  return text
    .replaceAll("&", "&amp;")
    .replaceAll("<", "&lt;")
    .replaceAll(">", "&gt;")
    .replaceAll('"', "&quot;");
}

function formatDurationBadge(durationSeconds: number | undefined): string | undefined {
  if (durationSeconds === undefined || !Number.isFinite(durationSeconds) || durationSeconds < 0) {
    return undefined;
  }
  const total = Math.floor(durationSeconds);
  const hours = Math.floor(total / 3600);
  const minutes = Math.floor((total % 3600) / 60);
  const seconds = total % 60;
  if (hours > 0) return `${hours}h ${minutes}m ${seconds}s`;
  if (minutes > 0) return `${minutes}m ${seconds}s`;
  return `${seconds}s`;
}

function privacyIcon(status: VideoPrivacyStatus | undefined): string {
  switch (status) {
    case "public":
      return "🌐";
    case "unlisted":
      return "🔗";
    case "private":
      return "🔒";
    default:
      return "❔";
  }
}

function formatPrivacyLabel(status: VideoPrivacyStatus): string {
  switch (status) {
    case "public":
      return "🌐 Public";
    case "unlisted":
      return "🔗 Unlisted";
    case "private":
      return "🔒 Private";
  }
}
