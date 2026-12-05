import "dotenv/config";
import { z } from "zod";

// Treat empty or whitespace-only env strings as unset so Zod defaults apply cleanly.
const optionalValue = z.preprocess(
  (value: unknown) =>
    typeof value === "string" && value.trim() === "" ? undefined : value,
  z.string().optional(),
);

// Restrict custom/proxy endpoints to HTTP(S) URLs.
const optionalHttpUrl = optionalValue.pipe(
  z.string().url().refine(
    (value) => value.startsWith("http://") || value.startsWith("https://"),
    "must use HTTP or HTTPS",
  ).optional(),
);

const commonEnvSchema = z.object({
  GOOGLE_CLIENT_ID: z.string().min(1),
  GOOGLE_CLIENT_SECRET: z.string().min(1),
  GOOGLE_REDIRECT_URI: z.string().url(),
});

const envSchema = commonEnvSchema.extend({
  TELEGRAM_BOT_TOKEN: z.string().min(1),
  TELEGRAM_CHAT_ID: z.string().min(1),
  TELEGRAM_WEBHOOK_URL: optionalHttpUrl,
  TELEGRAM_WEBHOOK_SECRET: optionalValue,
  TELEGRAM_WEBHOOK_PATH: z.string().trim().min(1).default("/webhook")
    .transform((value) => (value.startsWith("/") ? value : `/${value}`)),
  SCAN_WEBHOOK_SECRET: optionalValue,
  HOST: z.string().min(1).default("0.0.0.0"),
  PORT: z.preprocess(
    (value: unknown) => (typeof value === "string" && value.trim() === "" ? undefined : value),
    z.coerce.number().int().min(0).max(65535).default(3000),
  ),
  GOOGLE_REFRESH_TOKEN: z.string().min(1),
  YOUTUBE_CHANNEL_ID: z.string().min(1),
  SCAN_TIME_UTC: z.string()
    .regex(/^(?:[01]\d|2[0-3]):[0-5]\d$/, "must be a valid UTC time in HH:mm format")
    .default("09:00"),
  SCAN_BATCH_SIZE: z.preprocess(
    (value: unknown) => (typeof value === "string" && value.trim() === "" ? undefined : value),
    z.coerce.number().int().min(1).max(100).default(10),
  ),
  AI_RPM_LIMIT: z.preprocess(
    (value: unknown) => (typeof value === "string" && value.trim() === "" ? undefined : value),
    z.coerce.number().int().min(1).max(1000).default(15),
  ),
  AI_MAX_RETRIES: z.preprocess(
    (value: unknown) => (typeof value === "string" && value.trim() === "" ? undefined : value),
    z.coerce.number().int().min(0).max(5).default(2),
  ),
  AGENT_PROVIDER: z.enum(["openai", "gemini", "custom"]).default("openai"),
  AGENT_MODEL: optionalValue,
  OPENAI_MODEL: z.string().min(1).default("gpt-4o-mini"),
  OPENAI_API_KEY: optionalValue,
  OPENAI_BASE_URL: optionalHttpUrl,
  GEMINI_MODEL: z.string().min(1).default("gemini-2.0-flash"),
  GEMINI_API_KEY: optionalValue,
  CUSTOM_AGENT_URL: optionalHttpUrl,
  CUSTOM_AGENT_TOKEN: optionalValue,
  CUSTOM_AGENT_MODEL: optionalValue,
});

/** Validated runtime configuration for the application. */
export type AppConfig = z.infer<typeof envSchema>;

/** Parses and validates full service configuration from environment variables. */
export function loadConfig(source: NodeJS.ProcessEnv = process.env): AppConfig {
  const parsed = envSchema.safeParse(source);
  if (!parsed.success) {
    const details = parsed.error.issues
      .map((issue) => `${issue.path.join(".")}: ${issue.message}`)
      .join("; ");
    throw new Error(`Invalid environment configuration: ${details}`);
  }
  return parsed.data;
}

/** Parses and validates only the Google OAuth credentials needed by the token CLI helper. */
export function loadGoogleOAuthConfig(
  source: NodeJS.ProcessEnv = process.env,
): z.infer<typeof commonEnvSchema> {
  const parsed = commonEnvSchema.safeParse(source);
  if (!parsed.success) {
    const details = parsed.error.issues
      .map((issue) => `${issue.path.join(".")}: ${issue.message}`)
      .join("; ");
    throw new Error(`Invalid Google OAuth configuration: ${details}`);
  }
  return parsed.data;
}
