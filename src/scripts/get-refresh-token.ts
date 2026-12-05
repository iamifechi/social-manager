import { google } from "googleapis";
import { createInterface } from "node:readline/promises";
import { stdin, stdout } from "node:process";
import { loadGoogleOAuthConfig } from "../config/env.js";
import {
  extractRefreshToken,
  refreshTokenAuthorizationOptions,
} from "./oauth-token.js";

// Interactive CLI (`pnpm get-refresh-token`) that exchanges a Google OAuth code for a refresh token.
const config = loadGoogleOAuthConfig();
const oauth = new google.auth.OAuth2(
  config.GOOGLE_CLIENT_ID,
  config.GOOGLE_CLIENT_SECRET,
  config.GOOGLE_REDIRECT_URI,
);

const authorizationUrl = oauth.generateAuthUrl({
  ...refreshTokenAuthorizationOptions(),
});

console.info("Open this URL and authorize the Google account that manages the channel:");
console.info(authorizationUrl);

const readline = createInterface({ input: stdin, output: stdout });

try {
  const code = (await readline.question("\nPaste the authorization code: ")).trim();
  if (!code) throw new Error("An authorization code is required");
  const tokenResponse = await oauth.getToken(code);
  const refreshToken = extractRefreshToken(tokenResponse.tokens);
  console.info(`\nAdd this value to GOOGLE_REFRESH_TOKEN in your local .env:\n${refreshToken}`);
} finally {
  readline.close();
}
