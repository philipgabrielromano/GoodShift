const { test } = require("node:test");
const assert = require("node:assert/strict");
const { spawn, spawnSync } = require("node:child_process");
const { createServer } = require("node:http");
const { once } = require("node:events");
const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");
const { createForwarder, lineFor, parseHeaders, MAX_LINES_PER_WINDOW } = require("../scripts/log-forwarder.cjs");

const preload = "./scripts/log-forwarder.cjs";
const withoutOtel = () => {
  const env = { ...process.env };
  for (const key of Object.keys(env)) if (key.startsWith("OTEL_") || key.startsWith("GOODSHIFT_")) delete env[key];
  // Isolate from a running dev app's real supervisor log, which would otherwise be forwarded.
  env.HOME = fs.mkdtempSync(path.join(os.tmpdir(), "goodshift-fwd-empty-"));
  return env;
};

test("only operational lines are forwarded, and only their first argument", () => {
  assert.deepEqual(lineFor(["[MySQL] ETIMEDOUT on a read; retrying once on a fresh connection"]),
    { component: "mysql", body: "[MySQL] ETIMEDOUT on a read; retrying once on a fresh connection" });
  const withError = lineFor(["[MySQL] Failed to initialize orders table:", new Error("private-sql-and-host")]);
  assert.deepEqual(withError, { component: "mysql", body: "[MySQL] Failed to initialize orders table" });
  assert.equal(lineFor(["[otel] tracing enabled for goodshift"]).component, "otel");
  // Request lines, scheduler output and anything unprefixed stay local.
  for (const args of [["9:00:01 AM [express] GET /api/employees/42 200 in 5ms"], ["[Scheduler] Employee sync: Pat Private"],
    ["plain text"], [{ an: "object" }], []]) {
    assert.equal(lineFor(args), null);
  }
});

test("an application error is rebuilt from status, dependency and code, never the path or the error", () => {
  const line = lineFor(["[Error] %s %s -> %d (dependency: %s, code: %s):", "POST", "/api/employees/4242/private-path", 503,
    "mysql", "ETIMEDOUT", new Error("private-message")]);
  assert.deepEqual(line, { component: "error", body: "[Error] POST -> 503 (dependency: mysql, code: ETIMEDOUT)" });
  const odd = lineFor(["[Error] %s %s -> %d (dependency: %s, code: %s):", "private method", "/x", "private", "private dep!", "private code!"]);
  assert.equal(odd.body, "[Error] HTTP -> 0 (dependency: unknown, code: unknown)");
});

test("exporter headers are parsed from the standard variable", () => {
  assert.deepEqual(parseHeaders("api-key=abc123, x-other=a%20b"), { "api-key": "abc123", "x-other": "a b" });
  assert.deepEqual(parseHeaders(undefined), {});
});

function fakeFetch(status = 200) {
  const calls = [];
  const impl = async (url, init) => { calls.push({ url, init, body: JSON.parse(init.body) }); return { ok: status < 300, status }; };
  const bodies = () => calls.flatMap((c) => c.body.resourceLogs[0].scopeLogs[0].logRecords.map((r) => r.body.stringValue));
  return { impl, calls, bodies };
}

test("lines are sent as one batch with the configured headers and service name", async () => {
  const fetch = fakeFetch();
  const reports = [];
  const forwarder = createForwarder({ endpoint: "https://collector.example/", headers: { "api-key": "k" }, serviceName: "goodshift",
    fetchImpl: fetch.impl, report: (line) => reports.push(line) });
  forwarder.capture("WARN", ["[MySQL] ECONNRESET on a read; retrying once on a fresh connection"]);
  forwarder.capture("INFO", ["9:00 AM [express] GET /api/private 200"]);
  await forwarder.flush();
  assert.equal(fetch.calls.length, 1);
  assert.equal(fetch.calls[0].url, "https://collector.example/v1/logs");
  assert.equal(fetch.calls[0].init.headers["api-key"], "k");
  const resource = fetch.calls[0].body.resourceLogs[0];
  assert.deepEqual(resource.resource.attributes, [{ key: "service.name", value: { stringValue: "goodshift" } }]);
  const [record] = resource.scopeLogs[0].logRecords;
  assert.equal(record.severityText, "WARN");
  assert.deepEqual(record.attributes.map((a) => [a.key, a.value.stringValue]), [["logtype", "goodshift.ops"], ["component", "mysql"]]);
  assert.match(record.timeUnixNano, /^\d{19}$/);
  assert.deepEqual(fetch.bodies(), ["[MySQL] ECONNRESET on a read; retrying once on a fresh connection"]);
  assert.deepEqual(reports, ["[otel] first log export accepted"]);
  await forwarder.flush();
  assert.equal(fetch.calls.length, 1, "nothing queued, nothing sent");
});

test("the supervisor's state file is followed, including truncation by a new supervisor", async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "goodshift-opslog-"));
  const file = path.join(dir, "supervisor.log");
  const fetch = fakeFetch();
  const forwarder = createForwarder({ endpoint: "http://c", headers: {}, opsLogPath: file, fetchImpl: fetch.impl });
  await forwarder.flush();                                  // no file yet: fine
  fs.writeFileSync(file, "2026-12-08T09:21:10Z [Tailscale] Backend state: Starting\nnot a supervisor line\n2026-12-08T09:22:40Z [Tailscale] Backend sta");
  await forwarder.flush();
  assert.deepEqual(fetch.bodies(), ["[Tailscale] Backend state: Starting"]);
  const sent = fetch.calls[0].body.resourceLogs[0].scopeLogs[0].logRecords[0];
  assert.equal(sent.timeUnixNano, `${BigInt(Date.parse("2026-12-08T09:21:10Z")) * 1000000n}`, "the supervisor's own time is kept");
  fs.appendFileSync(file, "te: Running\n");                // the half-written line completes
  await forwarder.flush();
  assert.equal(fetch.bodies()[1], "[Tailscale] Backend state: Running");
  fs.writeFileSync(file, "2026-12-08T10:00:00Z [Tailscale] Starting owned daemon\n");   // shorter: a new supervisor truncated it
  await forwarder.flush();
  assert.equal(fetch.bodies()[2], "[Tailscale] Starting owned daemon");
  fs.rmSync(dir, { recursive: true, force: true });
});

test("volume is capped and the shortfall is reported once", async () => {
  const fetch = fakeFetch();
  const forwarder = createForwarder({ endpoint: "http://c", headers: {}, fetchImpl: fetch.impl });
  for (let i = 0; i < MAX_LINES_PER_WINDOW + 25; i++) forwarder.capture("INFO", ["[MySQL] Orders table ready"]);
  await forwarder.flush();
  const bodies = fetch.bodies();
  assert.equal(bodies.length, MAX_LINES_PER_WINDOW + 1);
  assert.equal(bodies.at(-1), "[otel] 25 operational log lines not forwarded (rate cap)");
});

test("a refused or unreachable endpoint never throws and is reported by status only", async () => {
  const reports = [];
  const refused = createForwarder({ endpoint: "http://c", headers: {}, fetchImpl: fakeFetch(403).impl, report: (l) => reports.push(l) });
  refused.capture("INFO", ["[MySQL] Orders table ready"]);
  await refused.flush();
  refused.capture("INFO", ["[MySQL] Orders table ready"]);
  await refused.flush();
  const down = createForwarder({ endpoint: "http://c", headers: {}, report: (l) => reports.push(l),
    fetchImpl: async () => { throw new Error("private-host unreachable"); } });
  down.capture("INFO", ["[MySQL] Orders table ready"]);
  await down.flush();
  assert.deepEqual(reports, ["[otel] log export failed: HTTP 403", "[otel] log export failed: network error"]);
  assert.doesNotThrow(() => refused.capture("INFO", [{ toString() { throw new Error("hostile"); } }]));
});

test("preloading does nothing without an endpoint, or when switched off", () => {
  const probe = 'console.log(console.log.name === "forwardingConsole" ? "wrapped" : "untouched")';
  const run = (env) => spawnSync(process.execPath, ["--require", preload, "-e", probe], { encoding: "utf8", timeout: 10000, env });
  assert.equal(run(withoutOtel()).stdout.trim(), "untouched");
  assert.equal(run({ ...withoutOtel(), OTEL_EXPORTER_OTLP_ENDPOINT: "http://127.0.0.1:9", OTEL_SDK_DISABLED: "true" }).stdout.trim(), "untouched");
  assert.equal(run({ ...withoutOtel(), OTEL_EXPORTER_OTLP_ENDPOINT: "http://127.0.0.1:9", GOODSHIFT_LOG_FORWARDING: "off" }).stdout.trim(), "untouched");
  assert.equal(run({ ...withoutOtel(), OTEL_EXPORTER_OTLP_ENDPOINT: "http://127.0.0.1:9" }).stdout.trim(), "wrapped");
});

test("a preloaded process still prints every line and forwards only the allowed ones", async () => {
  const received = [];
  const collector = createServer((req, res) => {
    const chunks = [];
    req.on("data", (chunk) => chunks.push(chunk));
    req.on("end", () => { received.push({ url: req.url, key: req.headers["api-key"], body: Buffer.concat(chunks).toString("utf8") }); res.writeHead(200).end(); });
  });
  collector.listen(0, "127.0.0.1");
  await once(collector, "listening");
  const home = fs.mkdtempSync(path.join(os.tmpdir(), "goodshift-fwd-"));
  fs.mkdirSync(path.join(home, ".tailscale"));
  fs.writeFileSync(path.join(home, ".tailscale", "supervisor.log"), "2026-12-08T09:21:10Z [Tailscale] Backend state: Running\n");
  const app = `
    console.log("[MySQL] Orders table ready");
    console.log("9:00 AM [express] GET /api/employees/4242 200 in 5ms");
    console.error("[Error] %s %s -> %d (dependency: %s, code: %s):", "GET", "/api/private-path", 503, "mysql", "ETIMEDOUT", new Error("private-message"));
    setTimeout(() => process.exit(0), 1200);`;
  const child = spawn(process.execPath, ["--require", preload, "-e", app], {
    stdio: ["ignore", "pipe", "pipe"],
    env: { ...withoutOtel(), HOME: home, OTEL_EXPORTER_OTLP_ENDPOINT: `http://127.0.0.1:${collector.address().port}`,
      OTEL_EXPORTER_OTLP_HEADERS: "api-key=synthetic-test-key", GOODSHIFT_LOG_FLUSH_MS: "200" },
  });
  let stdout = "", stderr = "";
  child.stdout.on("data", (chunk) => { stdout += chunk; });
  child.stderr.on("data", (chunk) => { stderr += chunk; });
  const [status] = await once(child, "exit");
  collector.close();
  fs.rmSync(home, { recursive: true, force: true });
  assert.equal(status, 0);
  // The deployment log is unchanged: everything is still printed locally.
  assert.match(stdout, /\[MySQL\] Orders table ready/);
  assert.match(stdout, /GET \/api\/employees\/4242 200/);
  assert.match(stderr, /private-message/);
  assert.ok(received.length >= 1, "the collector received an export");
  assert.equal(received[0].url, "/v1/logs");
  assert.equal(received[0].key, "synthetic-test-key");
  const sent = received.map((r) => r.body).join("\n");
  assert.match(sent, /\[MySQL\] Orders table ready/);
  assert.match(sent, /\[Tailscale\] Backend state: Running/);
  assert.match(sent, /\[Error\] GET -> 503 \(dependency: mysql, code: ETIMEDOUT\)/);
  assert.doesNotMatch(sent, /4242|private|express/);
});

test("the supervisor appends its state changes to the file the forwarder reads", () => {
  const script = fs.readFileSync("scripts/tailscale-supervisor.sh", "utf8");
  assert.match(script, /ops_log="\$state_dir\/supervisor\.log"/);
  assert.doesNotMatch(script, /^\s*echo "\[Tailscale\] (Starting|Backend state|Attempting|Connection attempt failed)/m,
    "state changes must go through say() so they reach the file");
  assert.match(fs.readFileSync("scripts/start-production.sh", "utf8"), /--require \.\/scripts\/log-forwarder\.cjs/);
});
