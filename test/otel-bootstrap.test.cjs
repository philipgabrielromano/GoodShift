const { test } = require("node:test");
const assert = require("node:assert/strict");
const { spawn, spawnSync } = require("node:child_process");
const { createServer } = require("node:http");
const { once } = require("node:events");
const { readFileSync } = require("node:fs");

const bootstrap = "./scripts/otel.cjs";
const withoutOtel = () => {
  const env = { ...process.env };
  for (const key of Object.keys(env)) if (key.startsWith("OTEL_")) delete env[key];
  return env;
};

test("tracing is inert, and loads no OpenTelemetry package, without an endpoint", () => {
  const result = spawnSync(process.execPath, ["--require", bootstrap, "-e",
    'console.log(Object.keys(require.cache).some((p) => p.includes("@opentelemetry")) ? "loaded" : "inert")',
  ], { encoding: "utf8", timeout: 10000, env: withoutOtel() });
  assert.equal(result.status, 0);
  assert.equal(result.stdout.trim(), "inert");
});

test("OTEL_SDK_DISABLED turns tracing off even with an endpoint", () => {
  const result = spawnSync(process.execPath, ["--require", bootstrap, "-e", "0"], {
    encoding: "utf8", timeout: 10000,
    env: { ...withoutOtel(), OTEL_EXPORTER_OTLP_ENDPOINT: "http://127.0.0.1:9", OTEL_SDK_DISABLED: "true" },
  });
  assert.equal(result.status, 0);
  assert.doesNotMatch(result.stdout, /tracing enabled/);
});

test("exporter keeps only allowlisted attributes and drops messages, SQL and raw paths", () => {
  const { AllowlistExporter } = require("../scripts/otel.cjs");
  let exported;
  const exporter = new AllowlistExporter({ export: (spans) => { exported = spans; } });
  const span = (name, attributes, extra = {}) => ({ name, attributes, events: [], links: [], status: { code: 0 }, ...extra });
  exporter.export([
    span("GET /api/employees/:id", {
      "http.method": "GET", "http.route": "/api/employees/:id", "http.target": "/api/employees/42?name=private-name",
      "http.user_agent": "private-agent", "net.peer.ip": "203.0.113.9",
    }, {
      events: [{ attributes: { "exception.type": "Error", "exception.message": "private-message" } }],
      status: { code: 2, message: "private-message" },
    }),
    // No route matched: the instrumentation may fall back to the raw path.
    span("GET /api/private-path/42", { "http.request.method": "GET", "url.path": "/api/private-path/42" }),
    span("SELECT * FROM employees WHERE name = 'private-name'",
      { "db.system": "mysql", "db.statement": "SELECT * FROM employees WHERE name = 'private-name'" }),
    span("pg.query:UPDATE goodshift", { "db.system.name": "postgresql" }),
    span("request handler - /api/private-path/42", { "express.type": "request_handler", "express.name": "/api/private-path/42" }),
    span("middleware - jsonParser", { "express.type": "middleware", "express.name": "jsonParser" }),
  ], () => {});
  assert.doesNotMatch(JSON.stringify(exported), /private-|203\.0\.113\.9|employees WHERE|\/42/);
  assert.deepEqual(exported[0].attributes, { "http.method": "GET", "http.route": "/api/employees/:id" });
  assert.deepEqual(exported[0].status, { code: 2 });
  assert.deepEqual(exported.map((s) => s.name),
    ["GET /api/employees/:id", "GET", "db SELECT", "db UPDATE", "request_handler", "middleware jsonParser"]);
});

test("export outcome is logged with a status code only", () => {
  const { AllowlistExporter } = require("../scripts/otel.cjs");
  const lines = [];
  const original = { log: console.log, error: console.error };
  console.log = console.error = (line) => lines.push(line);
  try {
    const failure = Object.assign(new Error("private-response-body"), { code: 403 });
    const results = [{ code: 1, error: failure }, { code: 1, error: failure }, { code: 0 }, { code: 0 },
      { code: 1, error: Object.assign(new Error("private"), { code: "private lowercase text" }) }];
    const exporter = new AllowlistExporter({ export: (_spans, done) => done(results.shift()) });
    let callbacks = 0;
    for (let i = 0; i < 4; i++) exporter.export([], () => { callbacks++; });
    assert.equal(callbacks, 4, "the SDK callback always runs");
    assert.deepEqual(lines, ["[otel] trace export failed: HTTP 403", "[otel] first trace export accepted"]);
    exporter.lastFailureLog = 0;
    exporter.export([], () => {});
    assert.equal(lines[2], "[otel] trace export failed: unknown error");
    assert.doesNotMatch(lines.join("\n"), /private/);
  } finally {
    Object.assign(console, original);
  }
});

test("a bulk trace exports only its first database spans; other spans are untouched", () => {
  const { AllowlistExporter, MAX_DB_SPANS_PER_TRACE } = require("../scripts/otel.cjs");
  const lines = [];
  const original = console.log;
  console.log = (line) => lines.push(line);
  try {
    let exported = [];
    const exporter = new AllowlistExporter({ export: (spans, done) => { exported = exported.concat(spans); done({ code: 0 }); } });
    const span = (traceId, attributes) => ({ name: "x", attributes, events: [], links: [], status: { code: 0 }, spanContext: () => ({ traceId }) });
    const bulk = Array.from({ length: 500 }, () => span("bulk-trace", { "db.system.name": "postgresql" }));
    const request = [span("request-trace", { "http.request.method": "GET", "http.route": "/api/shifts" }),
      ...Array.from({ length: 5 }, () => span("request-trace", { "db.system": "mysql" }))];
    // Split over two exports: the cap is per trace, not per batch.
    exporter.export([...bulk.slice(0, 250), ...request], () => {});
    exporter.export(bulk.slice(250), () => {});
    const traceOf = (s) => s.spanContext().traceId;
    assert.equal(exported.filter((s) => traceOf(s) === "bulk-trace").length, MAX_DB_SPANS_PER_TRACE);
    assert.equal(exported.filter((s) => traceOf(s) === "request-trace").length, 6);
    assert.match(lines.join("\n"), /\[otel\] bulk traces: \d+ database spans over the per-trace cap not exported/);
  } finally {
    console.log = original;
  }
});

test("only the plain liveness probe is left untraced", () => {
  const { isHealthCheck } = require("../scripts/otel.cjs");
  assert.equal(isHealthCheck({ url: "/health" }), true);
  assert.equal(isHealthCheck({ url: "/health/deep" }), false);
  assert.equal(isHealthCheck({ url: "/api/shifts" }), false);
});

test("an enabled bootstrap exports a request trace without the raw URL", async () => {
  const bodies = [];
  const collector = createServer((req, res) => {
    const chunks = [];
    req.on("data", (chunk) => chunks.push(chunk));
    req.on("end", () => { bodies.push(Buffer.concat(chunks)); res.writeHead(200).end(); });
  });
  collector.listen(0, "127.0.0.1");
  await once(collector, "listening");
  const endpoint = `http://127.0.0.1:${collector.address().port}`;
  // A tiny Express app, loaded after the preload exactly as production does.
  // One request matches a route; the other matches nothing (404).
  const app = `
    const express = require("express");
    const app = express();
    app.get("/api/employees/:id", (_req, res) => res.json({ ok: true }));
    const server = app.listen(0, "127.0.0.1", async () => {
      const base = "http://127.0.0.1:" + server.address().port;
      await fetch(base + "/api/employees/4242?name=private-name");
      await fetch(base + "/private-path/4242");
      setTimeout(() => process.exit(0), 1500);
    });`;
  const child = spawn(process.execPath, ["--require", bootstrap, "-e", app], {
    stdio: ["ignore", "pipe", "inherit"],
    env: { ...withoutOtel(), OTEL_EXPORTER_OTLP_ENDPOINT: endpoint, OTEL_BSP_SCHEDULE_DELAY: "200" },
  });
  let stdout = "";
  child.stdout.on("data", (chunk) => { stdout += chunk; });
  const [status] = await once(child, "exit");
  collector.close();
  assert.equal(status, 0);
  assert.match(stdout, /\[otel\] tracing enabled for goodshift/);
  const sent = Buffer.concat(bodies).toString("latin1");
  assert.ok(bodies.length > 0, "the collector received at least one export");
  assert.match(sent, /\/api\/employees\/:id/, "the matched route is exported");
  assert.doesNotMatch(sent, /4242|private-name|private-path/, "IDs, query strings and unmatched paths are not exported");
});

test("flushes are debounced, never overlap, and survive a failing flush", async () => {
  const { createFlusher } = require("../scripts/otel.cjs");
  const { setTimeout: delay } = require("node:timers/promises");
  let started = 0, active = 0, maxActive = 0, release;
  const flusher = createFlusher(async () => {
    started++; active++; maxActive = Math.max(maxActive, active);
    if (started === 1) await new Promise((resolve) => { release = resolve; });
    active--;
    if (started === 2) throw new Error("export failed");
  }, 10);
  flusher.soon(); flusher.soon(); flusher.soon();          // three responses close together
  await delay(40);
  assert.equal(started, 1, "one flush for requests that arrive together");
  flusher.soon();                                            // another response while the first flush is still running
  await delay(40);
  assert.equal(started, 1, "no second flush while one is in flight");
  release();
  await delay(60);
  assert.equal(started, 2, "the waiting flush runs once the first finishes");
  assert.equal(maxActive, 1);
  flusher.soon();                                            // the failure above must not break later flushes
  await delay(40);
  assert.equal(started, 3);
});

test("a single request is exported promptly, and again when the instance is stopped", async () => {
  const bodies = [];
  const collector = createServer((req, res) => {
    const chunks = [];
    req.on("data", (chunk) => chunks.push(chunk));
    req.on("end", () => { bodies.push({ at: Date.now(), body: Buffer.concat(chunks).toString("latin1") }); res.writeHead(200).end(); });
  });
  collector.listen(0, "127.0.0.1");
  await once(collector, "listening");
  // The batch timer is set far too long to help: only the flush after the response can deliver the span.
  const app = `
    const express = require("express");
    const app = express();
    app.get("/api/first", (_req, res) => res.json({ ok: true }));
    app.get("/api/second", (_req, res) => { res.json({ ok: true }); setTimeout(() => process.kill(process.pid, "SIGTERM"), 5); });
    const server = app.listen(0, "127.0.0.1", async () => {
      const base = "http://127.0.0.1:" + server.address().port;
      await fetch(base + "/api/first");
      console.log("first-done " + Date.now());
      setTimeout(() => fetch(base + "/api/second").catch(() => {}), 700);
    });`;
  const child = spawn(process.execPath, ["--require", bootstrap, "-e", app], {
    stdio: ["ignore", "pipe", "inherit"],
    env: { ...withoutOtel(), OTEL_EXPORTER_OTLP_ENDPOINT: `http://127.0.0.1:${collector.address().port}`, OTEL_BSP_SCHEDULE_DELAY: "60000" },
  });
  let stdout = "";
  child.stdout.on("data", (chunk) => { stdout += chunk; });
  const [status, signal] = await once(child, "exit");
  collector.close();
  assert.equal(signal, "SIGTERM", "the process still exits by the signal it was sent");
  assert.equal(status, null);
  const firstDone = Number(/first-done (\d+)/.exec(stdout)[1]);
  const first = bodies.find((b) => b.body.includes("/api/first"));
  assert.ok(first, "the first request's span was exported");
  assert.ok(first.at - firstDone < 600, "and within a moment of its response, not on the batch timer");
  assert.ok(bodies.some((b) => b.body.includes("/api/second")), "the request in flight at shutdown was exported too");
});

test("a request whose incoming trace header says not sampled is still traced", async () => {
  const bodies = [];
  const collector = createServer((req, res) => {
    const chunks = [];
    req.on("data", (chunk) => chunks.push(chunk));
    req.on("end", () => { bodies.push(Buffer.concat(chunks).toString("latin1")); res.writeHead(200).end(); });
  });
  collector.listen(0, "127.0.0.1");
  await once(collector, "listening");
  // What the hosting platform does: a W3C trace header whose last field (00) means "not sampled".
  const app = `
    const express = require("express");
    const app = express();
    app.get("/api/upstream-unsampled", (_req, res) => res.json({ ok: true }));
    const server = app.listen(0, "127.0.0.1", () => {
      // A raw socket, not fetch(): the fetch instrumentation would replace the header with its own.
      const socket = require("node:net").connect(server.address().port, "127.0.0.1", () => {
        socket.write(["GET /api/upstream-unsampled HTTP/1.1", "Host: localhost", "Connection: close",
          "traceparent: 00-0af7651916cd43dd8448eb211c80319c-b7ad6b7169203331-00", "", ""].join(String.fromCharCode(13, 10)));
      });
      socket.resume();
      socket.on("close", () => setTimeout(() => process.exit(0), 1200));
    });`;
  const run = async (extraEnv) => {
    bodies.length = 0;
    const child = spawn(process.execPath, ["--require", bootstrap, "-e", app], {
      stdio: ["ignore", "ignore", "inherit"],
      env: { ...withoutOtel(), OTEL_EXPORTER_OTLP_ENDPOINT: `http://127.0.0.1:${collector.address().port}`, ...extraEnv },
    });
    await once(child, "exit");
    return bodies.join("");
  };
  try {
    assert.match(await run({}), /\/api\/upstream-unsampled/, "traced despite the upstream decision");
    // The standard variable still wins when someone sets it: this one restores the old behaviour.
    assert.doesNotMatch(await run({ OTEL_TRACES_SAMPLER: "parentbased_always_on" }), /\/api\/upstream-unsampled/);
  } finally {
    collector.close();
  }
});

test("production launcher preloads tracing and keeps patched libraries external", () => {
  assert.match(readFileSync("scripts/start-production.sh", "utf8"), /--require \.\/scripts\/otel\.cjs dist\/index\.cjs/);
  const allowlist = /const allowlist = \[([\s\S]*?)\];/.exec(readFileSync("script/build.ts", "utf8"))[1];
  for (const library of ["express", "pg", "mysql2"]) {
    assert.doesNotMatch(allowlist, new RegExp(`"${library}"`), `${library} must not be bundled`);
  }
});
