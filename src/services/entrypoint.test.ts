import assert from "node:assert/strict";
import test from "node:test";

test("importing the ESM entrypoint does not start the service or register shutdown handlers", async () => {
  const previousSigintListeners = process.listenerCount("SIGINT");
  const previousSigtermListeners = process.listenerCount("SIGTERM");

  await import("../index.js");

  assert.equal(process.listenerCount("SIGINT"), previousSigintListeners);
  assert.equal(process.listenerCount("SIGTERM"), previousSigtermListeners);
});
