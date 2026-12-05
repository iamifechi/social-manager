import { z } from "zod";

const tokenSchema = z.object({
  refresh_token: z.string().min(1).optional(),
}).passthrough();

/** Returns OAuth2 authorization parameters requesting offline access and explicit consent for a refresh token. */
export function refreshTokenAuthorizationOptions() {
  return {
    access_type: "offline" as const,
    prompt: "consent" as const,
    scope: ["https://www.googleapis.com/auth/youtube.force-ssl"],
  };
}

/** Validates and extracts the `refresh_token` from Google's OAuth token exchange response. */
export function extractRefreshToken(tokens: unknown): string {
  const parsed = tokenSchema.parse(tokens);
  if (!parsed.refresh_token) {
    throw new Error("Google did not return a refresh token. Revoke the app's access and run this helper again.");
  }
  return parsed.refresh_token;
}
