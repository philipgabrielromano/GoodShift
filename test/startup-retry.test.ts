/**
 * Tests for the startup retry helper (server/startupRetry.ts).
 *
 * Run with:   npx tsx --test test/startup-retry.test.ts
 * No database needed.
 */

import { test } from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { runWithStartupRetry, STARTUP_RETRY_DELAYS_MS } from "../server/startupRetry";

function harness() {
  const lines: Array<[string, string]> = [];
  const waits: number[] = [];
  const log = {
    log: (...args: unknown[]) => { lines.push(["log", args.map(String).join(" ")]); },
    warn: (...args: unknown[]) => { lines.push(["warn", args.map(String).join(" ")]); },
    error: (...args: unknown[]) => { lines.push(["error", args.map(String).join(" ")]); },
  };
  const sleep = async (ms: number) => { waits.push(ms); };
  return { lines, waits, log, sleep };
}
const coded = (code: string) => Object.assign(new Error("private-sql-and-host"), { code });

test("a task that works first time runs once and logs nothing", async () => {
  const h = harness();
  let runs = 0;
  assert.equal(await runWithStartupRetry(async () => { runs++; }, { label: "[MySQL] Orders table setup", sleep: h.sleep, log: h.log }), true);
  assert.equal(runs, 1);
  assert.deepEqual(h.lines, []);
  assert.deepEqual(h.waits, []);
});

test("a task that fails while the tunnel connects is retried until it succeeds", async () => {
  const h = harness();
  let runs = 0;
  const ok = await runWithStartupRetry(async () => { if (++runs < 4) throw coded("ECONNREFUSED"); },
    { label: "[MySQL] Orders table setup", sleep: h.sleep, log: h.log });
  assert.equal(ok, true);
  assert.equal(runs, 4);
  assert.deepEqual(h.waits, STARTUP_RETRY_DELAYS_MS.slice(0, 3));
  assert.deepEqual(h.lines.map(([level]) => level), ["warn", "warn", "warn", "log"]);
  assert.equal(h.lines[0]![1], "[MySQL] Orders table setup failed (attempt 1 of 9, code ECONNREFUSED); retrying in 5 s");
  assert.equal(h.lines[3]![1], "[MySQL] Orders table setup succeeded on attempt 4");
});

test("retry lines carry the error code only, never the message", async () => {
  const h = harness();
  let runs = 0;
  await runWithStartupRetry(async () => { if (++runs < 3) throw runs === 1 ? coded("private lowercase") : new Error("private-no-code"); },
    { label: "[MySQL] Orders table setup", sleep: h.sleep, log: h.log });
  const retryLines = h.lines.filter(([level]) => level === "warn").map(([, line]) => line).join("\n");
  assert.doesNotMatch(retryLines, /private/);
  assert.match(retryLines, /code unknown/);
});

test("it gives up after the last delay, reports once, and never rejects", async () => {
  const h = harness();
  let runs = 0;
  const ok = await runWithStartupRetry(async () => { runs++; throw coded("ER_ACCESS_DENIED_ERROR"); },
    { label: "[MySQL] Orders table setup", sleep: h.sleep, log: h.log });
  assert.equal(ok, false);
  assert.equal(runs, STARTUP_RETRY_DELAYS_MS.length + 1);
  assert.deepEqual(h.waits, [...STARTUP_RETRY_DELAYS_MS]);
  const errors = h.lines.filter(([level]) => level === "error");
  assert.equal(errors.length, 1);
  assert.match(errors[0]![1], /^\[MySQL\] Orders table setup failed after 9 attempts; giving up:/);
});

test("the default schedule covers the tunnel's start-up time with room to spare", () => {
  const total = STARTUP_RETRY_DELAYS_MS.reduce((a, b) => a + b, 0);
  assert.ok(total >= 5 * 60_000, "at least five minutes of retries");
  assert.ok(STARTUP_RETRY_DELAYS_MS[0]! <= 10_000, "the first retry comes quickly");
});

test("routes retry the orders table setup instead of trying once", () => {
  const routes = readFileSync("server/routes.ts", "utf8");
  assert.match(routes, /runWithStartupRetry\(\(\) => initOrdersTable\(\), \{ label: "\[MySQL\] Orders table setup" \}\)/);
});
