/**
 * Tests for what browser monitoring is allowed to send
 * (client/src/lib/browserMonitoringRules.ts).
 *
 * Run with:   npx tsx --test test/browser-monitoring.test.ts
 */

import { test } from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { obfuscate } from "../client/src/lib/browserMonitoringRules";

test("record IDs are removed from addresses", () => {
  assert.equal(obfuscate("https://goodshift.example/api/employees/4242/shifts"), "https://goodshift.example/api/employees/:id/shifts");
  assert.equal(obfuscate("/api/orders/17"), "/api/orders/:id");
  assert.equal(obfuscate("/api/uploads/3f2504e0-4f89-11d3-9a0c-0305e82c3301/file"), "/api/uploads/:id/file");
});

test("query strings are removed from addresses", () => {
  assert.equal(obfuscate("https://goodshift.example/api/shifts?employee=42&name=Pat"), "https://goodshift.example/api/shifts");
  assert.equal(obfuscate("GET /api/schedule?week=2026-12-07 failed"), "GET /api/schedule failed");
});

test("e-mail addresses are removed wherever they appear", () => {
  assert.equal(obfuscate("Cannot read properties of pat.private@example.test"), "Cannot read properties of [email]");
});

test("ordinary error text and stack frames are left readable", () => {
  const frame = "TypeError: x is undefined at render (https://goodshift.example/assets/index-abc123.js:12:345)";
  assert.equal(obfuscate(frame), frame);
  assert.equal(obfuscate("Loaded 12 shifts in 30 ms"), "Loaded 12 shifts in 30 ms");
});

test("the agent is loaded only when the build has a key, with recording features left out", () => {
  const main = readFileSync("client/src/main.tsx", "utf8");
  assert.match(main, /if \(browserMonitoringKey\) \{\s*void import\("\.\/lib\/browserMonitoring"\)/);
  assert.doesNotMatch(main, /^import .*browserMonitoring/m, "no static import: an unconfigured build must not bundle the agent into the main chunk");
  const agent = readFileSync("client/src/lib/browserMonitoring.ts", "utf8");
  for (const excluded of ["features/session_replay", "features/session_trace", "features/generic_events", "features/page_action", "features/logging"]) {
    assert.ok(!agent.includes(`from "@newrelic/browser-agent/${excluded}"`), `${excluded} must not be imported`);
  }
  assert.match(agent, /cookies_enabled: false/);
});
