/**
 * Tests for the orders-database synthetic probe (server/syntheticProbe.ts).
 *
 * Run with:   npx tsx --test test/synthetic-probe.test.ts
 * No database needed: the probe is given an in-memory fake pool.
 */

import { test } from "node:test";
import assert from "node:assert/strict";
import { once } from "node:events";
import type { AddressInfo } from "node:net";
import express from "express";
import { PROBE_PATH, registerSyntheticProbe, runProbe, type ProbePool } from "../server/syntheticProbe";

const TOKEN = "t".repeat(40);

/** A fake pool with one heartbeat row. `fail` makes matching statements throw. */
function fakePool(fail: Partial<Record<"read" | "write" | "readback" | "commit", unknown>> = {}) {
  const log: string[] = [];
  const state = { committed: undefined as string | undefined, pending: undefined as string | undefined, released: 0, rolledBack: 0 };
  const run = async (sql: string, values?: unknown[]) => {
    log.push(sql.trim().replace(/\s+/g, " "));
    if (/FROM orders/.test(sql)) {
      if (fail.read) throw fail.read;
      return [[{ n: 7 }], []];
    }
    if (/^INSERT INTO monitor_heartbeat/.test(sql.trim())) {
      if (fail.write) throw fail.write;
      state.pending = String(values?.[0]);
      return [{ affectedRows: 1 }, []];
    }
    if (/SELECT nonce FROM monitor_heartbeat/.test(sql)) {
      if (fail.readback) throw fail.readback;
      return [[{ nonce: fail.readback === null ? "something-else" : state.pending }], []];
    }
    return [[], []];
  };
  const pool: ProbePool = {
    query: run,
    getConnection: async () => ({
      query: run,
      beginTransaction: async () => {},
      commit: async () => { if (fail.commit) throw fail.commit; state.committed = state.pending; },
      rollback: async () => { state.rolledBack++; state.pending = undefined; },
      release: () => { state.released++; },
    }),
  };
  return { pool, log, state };
}

const coded = (code: string, message = "private-sql-and-host") => Object.assign(new Error(message), { code });

test("a healthy database reads, writes, reads back and commits", async () => {
  const { pool, log, state } = fakePool();
  const result = await runProbe(pool);
  assert.equal(result.status, "ok");
  assert.ok(result.steps.read.ok && result.steps.write.ok && result.steps.readback.ok);
  assert.match(String(state.committed), /^[0-9a-f-]{36}$/);
  assert.equal(state.released, 1);
  assert.equal(state.rolledBack, 0);
  assert.equal(log.filter((sql) => sql.startsWith("CREATE TABLE IF")).length, 1);
  // The table is created once per pool, not on every probe.
  await runProbe(pool);
  assert.equal(log.filter((sql) => sql.startsWith("CREATE TABLE IF")).length, 1);
});

test("it only ever writes to its own table", async () => {
  const { pool, log } = fakePool();
  await runProbe(pool);
  for (const sql of log) {
    assert.ok(/^SELECT /.test(sql) || /monitor_heartbeat/.test(sql), `unexpected statement: ${sql}`);
  }
});

test("a failed read stops the probe and reports the code only", async () => {
  const { pool, state } = fakePool({ read: coded("ETIMEDOUT") });
  const result = await runProbe(pool);
  assert.equal(result.status, "failed");
  assert.deepEqual({ ok: result.steps.read.ok, code: (result.steps.read as any).code }, { ok: false, code: "ETIMEDOUT" });
  assert.deepEqual(result.steps.write, { ok: false, skipped: true });
  assert.equal(state.released, 0, "no connection was taken");
  assert.doesNotMatch(JSON.stringify(result), /private/);
});

test("a read-only database fails the write, rolls back and releases", async () => {
  const { pool, state } = fakePool({ write: coded("ER_OPTION_PREVENTS_STATEMENT") });
  const result = await runProbe(pool);
  assert.equal(result.status, "failed");
  assert.equal(result.steps.read.ok, true);
  assert.equal((result.steps.write as any).code, "ER_OPTION_PREVENTS_STATEMENT");
  assert.deepEqual(result.steps.readback, { ok: false, skipped: true });
  assert.equal(state.rolledBack, 1);
  assert.equal(state.released, 1);
  assert.equal(state.committed, undefined);
});

test("reading back a different value, or a failed commit, fails the probe", async () => {
  const mismatch = fakePool({ readback: null });
  assert.equal(((await runProbe(mismatch.pool)).steps.readback as any).code, "PROBE_READBACK_MISMATCH");
  assert.equal(mismatch.state.rolledBack, 1);

  const commit = fakePool({ commit: coded("ER_LOCK_WAIT_TIMEOUT") });
  const result = await runProbe(commit.pool);
  assert.equal(result.status, "failed");
  assert.equal((result.steps.readback as any).code, "ER_LOCK_WAIT_TIMEOUT");
  assert.equal(commit.state.released, 1);
});

test("unusual error codes are not echoed", async () => {
  const { pool } = fakePool({ read: coded("private lowercase text") });
  assert.equal(((await runProbe(pool)).steps.read as any).code, "UNKNOWN");
});

async function serve(options: { token?: string; mysqlConfigured?: boolean; pool?: ProbePool }) {
  const app = express();
  registerSyntheticProbe(app, {
    pool: options.pool ?? fakePool().pool,
    token: options.token,
    mysqlConfigured: options.mysqlConfigured ?? true,
  });
  const server = app.listen(0, "127.0.0.1");
  await once(server, "listening");
  const url = `http://127.0.0.1:${(server.address() as AddressInfo).port}${PROBE_PATH}`;
  const call = (headers: Record<string, string> = {}, method = "POST") => fetch(url, { method, headers });
  return { call, close: () => server.close() };
}

test("the endpoint is disabled without a token of at least 32 characters", async () => {
  for (const token of [undefined, "", "short-token"]) {
    const { call, close } = await serve({ token });
    try {
      const res = await call({ "x-probe-token": token ?? "" });
      assert.equal(res.status, 404);
    } finally { close(); }
  }
});

test("the endpoint requires the exact token and POST", async () => {
  const { call, close } = await serve({ token: TOKEN });
  try {
    assert.equal((await call()).status, 401);
    assert.equal((await call({ "x-probe-token": TOKEN.slice(0, -1) })).status, 401);
    assert.equal((await call({ "x-probe-token": TOKEN + "x" })).status, 401);
    assert.equal((await call({ "x-probe-token": TOKEN }, "GET")).status, 404);
    const ok = await call({ "x-probe-token": TOKEN });
    assert.equal(ok.status, 200);
    assert.equal(ok.headers.get("cache-control"), "no-store");
    const body = await ok.json();
    assert.equal(body.status, "ok");
    assert.deepEqual(Object.keys(body).sort(), ["status", "steps", "timestamp"]);
  } finally { close(); }
});

test("a failing database answers 503, and an unconfigured one says so", async () => {
  const failing = await serve({ token: TOKEN, pool: fakePool({ read: coded("ECONNREFUSED") }).pool });
  try {
    const res = await failing.call({ "x-probe-token": TOKEN });
    assert.equal(res.status, 503);
    const text = await res.text();
    assert.match(text, /"status":"failed"/);
    assert.doesNotMatch(text, /private/);
  } finally { failing.close(); }

  const unconfigured = await serve({ token: TOKEN, mysqlConfigured: false });
  try {
    const res = await unconfigured.call({ "x-probe-token": TOKEN });
    assert.equal(res.status, 503);
    assert.equal((await res.json()).status, "not_configured");
  } finally { unconfigured.close(); }
});

test("guessing is rate limited before the token is checked", async () => {
  const { call, close } = await serve({ token: TOKEN });
  try {
    const statuses: number[] = [];
    for (let i = 0; i < 12; i++) statuses.push((await call({ "x-probe-token": "wrong" })).status);
    assert.deepEqual(statuses.slice(0, 10), Array(10).fill(401));
    assert.deepEqual(statuses.slice(10), [429, 429]);
  } finally { close(); }
});
