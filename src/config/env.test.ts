import assert from "node:assert/strict";
import test from "node:test";
import { loadConfig } from "./env.js";
import { configEnvironment } from "../test-utils/fixtures.js";

test("validates required environment values and supplies safe defaults", () => {
  const config = loadConfig(configEnvironment);
  assert.equal(config.AGENT_PROVIDER, "openai");
  assert.equal(config.SCAN_TIME_UTC, "09:00");
  assert.equal(config.SCAN_BATCH_SIZE, 10);
  assert.equal(config.AI_RPM_LIMIT, 15);
  assert.equal(config.AI_MAX_RETRIES, 2);
  assert.equal(config.OPENAI_MODEL, "gpt-4o-mini");
});

test("reports invalid external configuration instead of silently defaulting", () => {
  assert.throws(
    () => loadConfig({ ...configEnvironment, SCAN_TIME_UTC: "24:00" }),
    /SCAN_TIME_UTC/,
  );
  assert.throws(
    () => loadConfig({ ...configEnvironment, SCAN_TIME_UTC: "9:00" }),
    /SCAN_TIME_UTC/,
  );
  assert.throws(
    () => loadConfig({ ...configEnvironment, SCAN_BATCH_SIZE: "0" }),
    /SCAN_BATCH_SIZE/,
  );
  assert.throws(
    () => loadConfig({ ...configEnvironment, SCAN_BATCH_SIZE: "abc" }),
    /SCAN_BATCH_SIZE/,
  );
});

test("rejects non-HTTP agent endpoints", () => {
  assert.throws(
    () => loadConfig({ ...configEnvironment, CUSTOM_AGENT_URL: "file:///etc/passwd" }),
    /CUSTOM_AGENT_URL/,
  );
});
