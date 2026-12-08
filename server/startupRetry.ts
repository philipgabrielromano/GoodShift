/**
 * Retries a one-off startup task that depends on something not ready yet.
 *
 * The orders database is reached through a Tailscale tunnel that takes around
 * 35 seconds to connect on a fresh instance, while the server starts serving at
 * once. A task run a couple of seconds after boot (creating the orders table
 * and adding its newer columns) therefore failed on every start and was never
 * tried again, so a release needing a new column would not have got it.
 *
 * The task must be safe to run more than once.
 */

/** Waits between attempts: about ten minutes in total, then it gives up. */
export const STARTUP_RETRY_DELAYS_MS = [5_000, 10_000, 20_000, 30_000, 60_000, 60_000, 120_000, 300_000];

export interface StartupRetryOptions {
  /** Log prefix and what the task is, e.g. "[MySQL] Orders table setup". */
  label: string;
  delaysMs?: readonly number[];
  sleep?: (ms: number) => Promise<void>;
  log?: Pick<Console, "log" | "warn" | "error">;
}

// Unref'd so a pending retry never keeps a finished script or test alive.
const defaultSleep = (ms: number) => new Promise<void>((resolve) => { setTimeout(resolve, ms).unref(); });

// Codes are identifiers (ECONNREFUSED, ER_ACCESS_DENIED_ERROR). The message is
// left out of the retry lines: a database error can quote SQL and credentials.
function errorCode(err: unknown): string {
  const code = (err as { code?: unknown })?.code;
  return typeof code === "string" && /^[A-Z0-9_]{1,60}$/.test(code) ? code : "unknown";
}

/** Resolves true once the task succeeds, false when every attempt failed. Never rejects. */
export async function runWithStartupRetry(run: () => Promise<void>, options: StartupRetryOptions): Promise<boolean> {
  const { label, delaysMs = STARTUP_RETRY_DELAYS_MS, sleep = defaultSleep, log = console } = options;
  const attempts = delaysMs.length + 1;
  for (let attempt = 1; attempt <= attempts; attempt++) {
    try {
      await run();
      if (attempt > 1) log.log(`${label} succeeded on attempt ${attempt}`);
      return true;
    } catch (err) {
      if (attempt === attempts) {
        // The full error, once, in the local log only.
        log.error(`${label} failed after ${attempts} attempts; giving up:`, err);
        return false;
      }
      const delay = delaysMs[attempt - 1]!;
      log.warn(`${label} failed (attempt ${attempt} of ${attempts}, code ${errorCode(err)}); retrying in ${Math.round(delay / 1000)} s`);
      await sleep(delay);
    }
  }
  return false;
}
