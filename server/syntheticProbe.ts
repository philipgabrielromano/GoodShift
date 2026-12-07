import { createHash, randomUUID, timingSafeEqual } from "node:crypto";
import type { Express, Request, Response } from "express";
import rateLimit, { ipKeyGenerator } from "express-rate-limit";

/**
 * Synthetic probe for the orders database (the MySQL reached over Tailscale).
 *
 * /health/deep only proves a connection answers `SELECT 1`. This proves the
 * things staff actually depend on: the real `orders` table can be read, and a
 * write commits and reads back. It is called by an external monitor every few
 * minutes.
 *
 * It never touches order data. The write goes to a one-row table of its own,
 * `monitor_heartbeat`, so no order numbers are consumed and no notification is
 * sent. The response carries timings and error codes only, never rows.
 *
 * Disabled (404) unless SYNTHETIC_PROBE_TOKEN is set to at least 32
 * characters; callers send it in the `x-probe-token` header.
 */

export const PROBE_PATH = "/health/synthetic";
const MIN_TOKEN_LENGTH = 32;

// The subset of the mysql2 promise pool the probe needs, so tests can pass a fake.
interface ProbeConnection {
  query(sql: string, values?: unknown[]): Promise<unknown>;
  beginTransaction(): Promise<void>;
  commit(): Promise<void>;
  rollback(): Promise<void>;
  release(): void;
}
export interface ProbePool {
  query(sql: string, values?: unknown[]): Promise<unknown>;
  getConnection(): Promise<ProbeConnection>;
}

type StepResult = { ok: boolean; ms: number; code?: string } | { ok: false; skipped: true };
export interface ProbeResult {
  status: "ok" | "failed";
  steps: { read: StepResult; write: StepResult; readback: StepResult };
}

const HEARTBEAT_DDL = `CREATE TABLE IF NOT EXISTS monitor_heartbeat (
  id TINYINT UNSIGNED NOT NULL PRIMARY KEY,
  nonce CHAR(36) NOT NULL,
  written_at TIMESTAMP NOT NULL DEFAULT CURRENT_TIMESTAMP ON UPDATE CURRENT_TIMESTAMP
)`;

// Created once per pool; a failed attempt is retried on the next probe.
const tableReady = new WeakSet<object>();

// Error codes are identifiers (ER_OPTION_PREVENTS_STATEMENT, ETIMEDOUT). The
// message is never returned: it can quote SQL and connection details.
function errorCode(err: unknown): string {
  const code = (err as { code?: unknown })?.code;
  return typeof code === "string" && /^[A-Z0-9_]{1,60}$/.test(code) ? code : "UNKNOWN";
}

function firstRow(result: unknown): Record<string, unknown> | undefined {
  const rows = Array.isArray(result) ? result[0] : undefined;
  return Array.isArray(rows) ? (rows[0] as Record<string, unknown> | undefined) : undefined;
}

async function timed(run: () => Promise<void>): Promise<StepResult> {
  const started = Date.now();
  try {
    await run();
    return { ok: true, ms: Date.now() - started };
  } catch (err) {
    return { ok: false, ms: Date.now() - started, code: errorCode(err) };
  }
}

export async function runProbe(pool: ProbePool): Promise<ProbeResult> {
  const skipped: StepResult = { ok: false, skipped: true };
  const steps: ProbeResult["steps"] = { read: skipped, write: skipped, readback: skipped };
  const done = (): ProbeResult => ({
    status: steps.read.ok && steps.write.ok && steps.readback.ok ? "ok" : "failed",
    steps,
  });

  // 1. Read the real table. The count itself is discarded.
  steps.read = await timed(async () => {
    const row = firstRow(await pool.query(
      "SELECT COUNT(*) AS n FROM orders WHERE order_date >= CURDATE() - INTERVAL 7 DAY",
    ));
    if (!row || !Number.isFinite(Number(row.n))) {
      throw Object.assign(new Error("unexpected result"), { code: "PROBE_UNEXPECTED_RESULT" });
    }
  });
  // A failure here is almost always the tunnel; later steps would only wait
  // out the same timeouts.
  if (!steps.read.ok) return done();

  // 2 and 3. Write a fresh nonce, read it back on the same connection inside
  // the transaction (so a concurrent probe cannot interleave), then commit.
  const nonce = randomUUID();
  let conn: ProbeConnection | undefined;
  try {
    steps.write = await timed(async () => {
      conn = await pool.getConnection();
      if (!tableReady.has(pool)) {
        await conn.query(HEARTBEAT_DDL);
        tableReady.add(pool);
      }
      await conn.beginTransaction();
      await conn.query(
        "INSERT INTO monitor_heartbeat (id, nonce) VALUES (1, ?) ON DUPLICATE KEY UPDATE nonce = ?",
        [nonce, nonce],
      );
    });
    if (!steps.write.ok) return done();

    steps.readback = await timed(async () => {
      const row = firstRow(await conn!.query("SELECT nonce FROM monitor_heartbeat WHERE id = 1"));
      if (row?.nonce !== nonce) {
        throw Object.assign(new Error("read back a different value"), { code: "PROBE_READBACK_MISMATCH" });
      }
      await conn!.commit();
    });
    return done();
  } finally {
    if (conn) {
      const open = conn as ProbeConnection;
      if (!steps.readback.ok) await open.rollback().catch(() => {});
      open.release();
    }
  }
}

function tokenMatches(presented: unknown, expected: string): boolean {
  if (typeof presented !== "string") return false;
  // Compare digests so the comparison is constant-time whatever the lengths.
  const digest = (value: string) => createHash("sha256").update(value).digest();
  return timingSafeEqual(digest(presented), digest(expected));
}

export function registerSyntheticProbe(
  app: Express,
  options: { pool: ProbePool; token: string | undefined; mysqlConfigured: boolean },
): void {
  const { pool, token, mysqlConfigured } = options;

  // Applies before the token check, so guessing is slowed as well.
  const limiter = rateLimit({
    windowMs: 60 * 1000,
    limit: 10,
    standardHeaders: "draft-7",
    legacyHeaders: false,
    keyGenerator: (req) => ipKeyGenerator(req.ip ?? ""),
    message: { status: "rate_limited" },
  });

  app.post(PROBE_PATH, limiter, async (req: Request, res: Response) => {
    res.setHeader("Cache-Control", "no-store");
    if (!token || token.length < MIN_TOKEN_LENGTH) {
      return res.status(404).json({ status: "disabled" });
    }
    if (!tokenMatches(req.get("x-probe-token"), token)) {
      return res.status(401).json({ status: "unauthorized" });
    }
    if (!mysqlConfigured) {
      return res.status(503).json({ status: "not_configured" });
    }
    try {
      const result = await runProbe(pool);
      return res.status(result.status === "ok" ? 200 : 503)
        .json({ ...result, timestamp: new Date().toISOString() });
    } catch (err) {
      return res.status(503).json({ status: "failed", code: errorCode(err), timestamp: new Date().toISOString() });
    }
  });
}
