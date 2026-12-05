import type { MetadataDraft, VideoErrorState } from "../types/metadata.js";

/** Persistence interface for pending metadata drafts and failed-video retry states. */
export interface DraftStore {
  /** Creates or updates a pending metadata draft. */
  save(draft: MetadataDraft): Promise<void>;
  /** Retrieves a pending draft by its UUID. */
  get(id: string): Promise<MetadataDraft | undefined>;
  /** Finds a pending draft associated with a YouTube video ID. */
  findByVideoId(videoId: string): Promise<MetadataDraft | undefined>;
  /** Deletes a pending draft after publishing or cancellation. */
  remove(id: string): Promise<void>;
  /** Creates or updates an error/retry state for a failed video. */
  saveError(state: VideoErrorState): Promise<void>;
  /** Retrieves an error state by its UUID. */
  getError(id: string): Promise<VideoErrorState | undefined>;
  /** Finds an active error state associated with a YouTube video ID. */
  findErrorByVideoId(videoId: string): Promise<VideoErrorState | undefined>;
  /** Deletes an error state after recovery or dismissal. */
  removeError(id: string): Promise<void>;
}

/**
 * In-memory implementation of {@link DraftStore}.
 * Uses `structuredClone` on reads and writes so callers cannot mutate stored state by reference.
 */
export class MemoryDraftStore implements DraftStore {
  private readonly drafts = new Map<string, MetadataDraft>();
  private readonly errors = new Map<string, VideoErrorState>();

  async save(draft: MetadataDraft): Promise<void> {
    this.drafts.set(draft.id, structuredClone(draft));
  }

  async get(id: string): Promise<MetadataDraft | undefined> {
    const draft = this.drafts.get(id);
    return draft ? structuredClone(draft) : undefined;
  }

  async findByVideoId(videoId: string): Promise<MetadataDraft | undefined> {
    const draft = [...this.drafts.values()].find((item) => item.video.id === videoId);
    return draft ? structuredClone(draft) : undefined;
  }

  async remove(id: string): Promise<void> {
    this.drafts.delete(id);
  }

  async saveError(state: VideoErrorState): Promise<void> {
    this.errors.set(state.id, structuredClone(state));
  }

  async getError(id: string): Promise<VideoErrorState | undefined> {
    const state = this.errors.get(id);
    return state ? structuredClone(state) : undefined;
  }

  async findErrorByVideoId(videoId: string): Promise<VideoErrorState | undefined> {
    const state = [...this.errors.values()].find((item) => item.video.id === videoId);
    return state ? structuredClone(state) : undefined;
  }

  async removeError(id: string): Promise<void> {
    this.errors.delete(id);
  }
}
