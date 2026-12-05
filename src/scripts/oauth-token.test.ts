import assert from "node:assert/strict";
import test from "node:test";
import {
  extractRefreshToken,
  refreshTokenAuthorizationOptions,
} from "./oauth-token.js";

test("requests offline YouTube authorization with explicit consent", () => {
  assert.deepEqual(refreshTokenAuthorizationOptions(), {
    access_type: "offline",
    prompt: "consent",
    scope: ["https://www.googleapis.com/auth/youtube.force-ssl"],
  });
});

test("requires a refresh token in Google's OAuth response", () => {
  assert.equal(extractRefreshToken({ refresh_token: "test-refresh-token" }), "test-refresh-token");
  assert.throws(() => extractRefreshToken({ access_token: "no-refresh-token" }), /did not return a refresh token/);
  assert.throws(() => extractRefreshToken(null));
});
