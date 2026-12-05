import type { AppConfig } from "../config/env.js";
import type { AgentProvider, MetadataAgent } from "./agent.interface.js";
import { CustomAdapter } from "./custom.adapter.js";
import { GeminiAdapter } from "./gemini.adapter.js";
import { OpenAIAdapter } from "./openai.adapter.js";

const providers: AgentProvider[] = ["openai", "gemini", "custom"];

/**
 * Instantiates metadata agents for the configured provider and supports
 * runtime switching via Telegram's `/agent` command.
 */
export class AgentFactory {
  private provider: AgentProvider;

  constructor(private readonly config: AppConfig) {
    this.provider = config.AGENT_PROVIDER;
  }

  /** Returns the currently active provider name. */
  get currentProvider(): AgentProvider {
    return this.provider;
  }

  /** Validates and switches the active provider for subsequent scans. */
  setProvider(provider: string): AgentProvider {
    this.provider = this.resolveProvider(provider);
    return this.provider;
  }

  /** Creates a new adapter instance for the given (or currently active) provider. */
  create(provider: string = this.provider): MetadataAgent {
    switch (this.resolveProvider(provider)) {
      case "openai":
        return new OpenAIAdapter(this.config);
      case "gemini":
        return new GeminiAdapter(this.config);
      case "custom":
        return new CustomAdapter(this.config);
    }
  }

  private resolveProvider(provider: string): AgentProvider {
    if (provider === "openai" || provider === "gemini" || provider === "custom") {
      return provider;
    }
    throw new Error(`Unsupported agent "${provider}". Choose: ${providers.join(", ")}`);
  }
}
