'use strict';

/**
 * Sends a small allowlist of operational log lines to the same OpenTelemetry
 * endpoint as the traces, so tunnel and database trouble can be explained
 * after the fact. Deployment logs otherwise never leave the platform.
 *
 * Preloaded with `node --require` (scripts/start-production.sh). Inert unless
 * OTEL_EXPORTER_OTLP_ENDPOINT is set, exactly like scripts/otel.cjs, and it
 * reuses that endpoint and OTEL_EXPORTER_OTLP_HEADERS: no extra secret. Set
 * GOODSHIFT_LOG_FORWARDING=off to turn only this off.
 *
 * What is forwarded, and nothing else:
 *   [Tailscale] ...   the connection supervisor's state changes, read from
 *                     the file scripts/tailscale-supervisor.sh appends to
 *   [MySQL] ...       the first argument only: fixed phrases and error codes
 *   [otel] ...        tracing's own one-line status messages
 *   [Error] ...       rebuilt from the status, dependency and error code only
 *
 * Request lines, the request path and every error object are never sent:
 * this app handles employee data, and an error can quote it (see
 * scripts/fatal-diagnostics.cjs).
 *
 * Bounded and silent: at most MAX_LINES_PER_WINDOW lines per ten minutes, a
 * capped queue, and no failure here can throw into the application.
 */

const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

const MAX_BODY = 300;
const MAX_QUEUE = 500;
const MAX_LINES_PER_WINDOW = 300;
const WINDOW_MS = 10 * 60 * 1000;
// How often queued lines are sent. The override exists for tests.
const FLUSH_MS = Number(process.env.GOODSHIFT_LOG_FLUSH_MS) || 10 * 1000;
const FAILURE_LOG_MS = 10 * 60 * 1000;

const HTTP_METHODS = /^(GET|HEAD|POST|PUT|PATCH|DELETE|OPTIONS)$/;
const FORWARDED_PREFIX = /^\[(Tailscale|MySQL|otel)\] /;

/**
 * The line to forward for one console call, or null. Only the first argument
 * is ever read for the prefixed lines; later arguments are error objects.
 */
function lineFor(args) {
  const first = args[0];
  if (typeof first !== 'string') return null;
  const prefixed = FORWARDED_PREFIX.exec(first);
  if (prefixed) {
    const body = first.split('\n')[0].replace(/[:\s]+$/, '').slice(0, MAX_BODY);
    return { component: prefixed[1].toLowerCase(), body };
  }
  // server/index.ts: console.error("[Error] %s %s -> %d (dependency: %s, code: %s):", method, path, status, dependency, code, err)
  if (first.startsWith('[Error] %s %s -> %d (dependency: %s, code: %s)')) {
    const [, method, , status, dependency, code] = args;
    const safeMethod = HTTP_METHODS.test(String(method)) ? String(method) : 'HTTP';
    const safeStatus = Number.isInteger(status) ? status : 0;
    const safeDependency = /^[a-z_]{1,30}$/i.test(String(dependency)) ? String(dependency) : 'unknown';
    const safeCode = /^[A-Za-z0-9_]{1,40}$/.test(String(code)) ? String(code) : 'unknown';
    return { component: 'error', body: `[Error] ${safeMethod} -> ${safeStatus} (dependency: ${safeDependency}, code: ${safeCode})` };
  }
  return null;
}

/** OTEL_EXPORTER_OTLP_HEADERS is `key=value,key=value`, values optionally percent-encoded. */
function parseHeaders(raw) {
  const headers = {};
  for (const pair of String(raw || '').split(',')) {
    const at = pair.indexOf('=');
    if (at <= 0) continue;
    const key = pair.slice(0, at).trim();
    let value = pair.slice(at + 1).trim();
    try { value = decodeURIComponent(value); } catch { /* keep as written */ }
    if (key) headers[key] = value;
  }
  return headers;
}

function payloadFor(records, serviceName) {
  return {
    resourceLogs: [{
      resource: { attributes: [{ key: 'service.name', value: { stringValue: serviceName } }] },
      scopeLogs: [{
        scope: { name: 'goodshift-ops-logs' },
        logRecords: records.map((record) => ({
          timeUnixNano: `${BigInt(record.time) * 1000000n}`,
          severityText: record.severity,
          body: { stringValue: record.body },
          attributes: [
            { key: 'logtype', value: { stringValue: 'goodshift.ops' } },
            { key: 'component', value: { stringValue: record.component } },
          ],
        })),
      }],
    }],
  };
}

function createForwarder(options) {
  const { endpoint, headers, serviceName = 'goodshift', opsLogPath, fetchImpl = globalThis.fetch,
    now = Date.now, report = () => {} } = options;
  const url = `${String(endpoint).replace(/\/+$/, '')}/v1/logs`;
  let queue = [];
  let windowStart = now();
  let sentInWindow = 0;
  let dropped = 0;
  let fileOffset = 0;
  let sending = false;
  let lastFailureReport = 0;
  let accepted = false;

  function add(severity, component, body, time = now()) {
    if (now() - windowStart >= WINDOW_MS) { windowStart = now(); sentInWindow = 0; }
    if (sentInWindow >= MAX_LINES_PER_WINDOW || queue.length >= MAX_QUEUE) { dropped++; return; }
    sentInWindow++;
    queue.push({ time, severity, component, body: String(body).slice(0, MAX_BODY) });
  }

  function capture(severity, args) {
    try {
      const line = lineFor(args);
      if (line) add(severity, line.component, line.body);
    } catch { /* never the application's problem */ }
  }

  // Lines the supervisor appended since the last look: "<ISO time> [Tailscale] ...".
  function readOpsLog() {
    if (!opsLogPath) return;
    try {
      const size = fs.statSync(opsLogPath).size;
      if (size < fileOffset) fileOffset = 0;                 // truncated by a new supervisor
      if (size === fileOffset) return;
      const length = Math.min(size - fileOffset, 64 * 1024);
      const buffer = Buffer.alloc(length);
      const fd = fs.openSync(opsLogPath, 'r');
      try { fs.readSync(fd, buffer, 0, length, fileOffset); } finally { fs.closeSync(fd); }
      const text = buffer.toString('utf8');
      const complete = text.lastIndexOf('\n') + 1;           // leave a half-written line for next time
      fileOffset += Buffer.byteLength(text.slice(0, complete));
      for (const raw of text.slice(0, complete).split('\n')) {
        const match = /^(\S+) (\[Tailscale\] .*)$/.exec(raw);
        if (!match) continue;
        const time = Date.parse(match[1]);
        add('INFO', 'tailscale', match[2], Number.isNaN(time) ? now() : time);
      }
    } catch { /* no file yet, or unreadable: nothing to forward */ }
  }

  async function flush() {
    readOpsLog();
    if (sending || queue.length === 0) return;
    sending = true;
    if (dropped) {
      queue.push({ time: now(), severity: 'WARN', component: 'otel', body: `[otel] ${dropped} operational log lines not forwarded (rate cap)` });
      dropped = 0;
    }
    const batch = queue;
    queue = [];
    try {
      const response = await fetchImpl(url, {
        method: 'POST',
        headers: { ...headers, 'content-type': 'application/json' },
        body: JSON.stringify(payloadFor(batch, serviceName)),
        signal: AbortSignal.timeout(8000),
      });
      if (!response.ok) throw Object.assign(new Error('rejected'), { status: response.status });
      if (!accepted) { accepted = true; report('[otel] first log export accepted'); }
    } catch (error) {
      // The batch is dropped, not retried: these lines are a convenience.
      if (now() - lastFailureReport >= FAILURE_LOG_MS || lastFailureReport === 0) {
        lastFailureReport = now();
        const status = error && Number.isInteger(error.status) ? `HTTP ${error.status}` : 'network error';
        report(`[otel] log export failed: ${status}`);
      }
    } finally {
      sending = false;
    }
  }

  return { capture, flush, pending: () => queue.length };
}

function install() {
  const original = { log: console.log, warn: console.warn, error: console.error };
  const forwarder = createForwarder({
    endpoint: process.env.OTEL_EXPORTER_OTLP_ENDPOINT,
    headers: parseHeaders(process.env.OTEL_EXPORTER_OTLP_HEADERS),
    serviceName: process.env.OTEL_SERVICE_NAME || 'goodshift',
    opsLogPath: path.join(process.env.HOME || os.homedir(), '.tailscale', 'supervisor.log'),
    // The unwrapped console: reporting must not feed itself back in.
    report: (line) => original.log.call(console, line),
  });
  let lastFlush = 0;
  const flushSoon = () => {
    lastFlush = Date.now();
    forwarder.flush().catch(() => {});
  };
  for (const [method, severity] of [['log', 'INFO'], ['warn', 'WARN'], ['error', 'ERROR']]) {
    console[method] = function forwardingConsole(...args) {
      original[method].apply(console, args);
      forwarder.capture(severity, args);
      // The platform can pause timers between requests; flush on activity too.
      if (Date.now() - lastFlush >= FLUSH_MS) flushSoon();
    };
  }
  setInterval(flushSoon, FLUSH_MS).unref();
}

const enabled = process.env.OTEL_EXPORTER_OTLP_ENDPOINT
  && process.env.OTEL_SDK_DISABLED !== 'true'
  && process.env.GOODSHIFT_LOG_FORWARDING !== 'off';
if (enabled && require.main !== module) {
  try {
    install();
  } catch {
    // Observability must never be the reason the server fails to boot.
  }
}

module.exports = { createForwarder, lineFor, parseHeaders, payloadFor, MAX_LINES_PER_WINDOW };
