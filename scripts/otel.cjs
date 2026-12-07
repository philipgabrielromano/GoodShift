'use strict';

/**
 * OpenTelemetry tracing bootstrap.
 *
 * Preloaded ahead of the application bundle with `node --require` (see
 * scripts/start-production.sh) so the instrumented libraries are patched before
 * the app loads them. For that to work `express` and `pg` must stay external to
 * the server bundle (see script/build.ts): code inlined by esbuild cannot be
 * patched.
 *
 * Inert unless OTEL_EXPORTER_OTLP_ENDPOINT is set: development, tests and any
 * deployment without that variable behave exactly as before, and none of the
 * OpenTelemetry packages are even loaded. Unset the variable, or set
 * OTEL_SDK_DISABLED=true, to turn tracing off again.
 *
 * Configuration is the standard OpenTelemetry environment (Replit Secrets):
 *   OTEL_EXPORTER_OTLP_ENDPOINT   where traces are sent (required to enable)
 *   OTEL_EXPORTER_OTLP_HEADERS    auth header for that endpoint
 *   OTEL_SERVICE_NAME             defaults to "goodshift"
 *   OTEL_TRACES_SAMPLER / _ARG    optional sampling, e.g. parentbased_traceidratio / 0.1
 *
 * This app handles employee data, so traces follow the same rule as
 * scripts/fatal-diagnostics.cjs: only the attributes in EXPORTED_ATTRIBUTES
 * leave the process (see the comment there).
 *
 * A failure to start tracing is logged and swallowed: observability must never
 * be the reason the server fails to boot.
 */

// The only span attributes that are exported. An allowlist rather than a list
// of things to strip, so an instrumentation upgrade that starts collecting
// something new cannot leak it. Old and stable semantic-convention names are
// both listed because the instrumentations emit one or the other by version.
//
// Deliberately absent:
//  - SQL text (db.statement / db.query.text). Queries here can carry employee
//    data inline, and the mysql2 instrumentation formats bound values into the
//    statement by default. The operation name and timing are kept.
//  - Raw URL paths and query strings: paths carry IDs; the matched route in
//    http.route says which endpoint without saying whose record.
//  - Request and response headers, bodies, the User-Agent and caller IPs.
//  - Error messages, which quote the data that caused them.
//  - express.name: for request handlers it is a path. Safe layer names are
//    carried in the span name instead (see safeName).
const EXPORTED_ATTRIBUTES = new Set([
  'http.request.method',
  'http.method',
  'http.response.status_code',
  'http.status_code',
  'http.route',
  'url.scheme',
  'http.scheme',
  'server.address',
  'server.port',
  'net.peer.name',
  'net.peer.port',
  'db.system',
  'db.system.name',
  'db.name',
  'db.namespace',
  'db.operation',
  'db.operation.name',
  'express.type',
  'error.type',
  'exception.type',
]);

function keepExported(attributes) {
  for (const key of Object.keys(attributes || {})) {
    if (!EXPORTED_ATTRIBUTES.has(key)) delete attributes[key];
  }
}

const HTTP_METHODS = /^(GET|HEAD|POST|PUT|PATCH|DELETE|OPTIONS|CONNECT|TRACE)$/;

// Span names are exported too, and several instrumentations build them from
// request data: database spans from the statement ("pg.query:SELECT dbname"),
// HTTP spans from the path when no route matched, Express spans from the
// handler path. Rebuild every name from allowlisted values only. Must run
// before keepExported() while the attributes are still present.
function safeName(span) {
  const attributes = span.attributes || {};
  if ('db.system' in attributes || 'db.system.name' in attributes) {
    const match = /^(?:pg\.query:|pg-pool\.)?\s*([A-Za-z]+)/.exec(span.name || '');
    return match ? `db ${match[1].toUpperCase()}` : 'db query';
  }
  const method = attributes['http.request.method'] || attributes['http.method'];
  if (method) {
    const verb = HTTP_METHODS.test(method) ? method : 'HTTP';
    const route = attributes['http.route'];
    return typeof route === 'string' ? `${verb} ${route}` : verb;
  }
  if (attributes['express.type']) {
    // Middleware and router layer names are code identifiers; request handler
    // names repeat the route pattern, which http.route already carries.
    const layer = attributes['express.type'];
    const name = attributes['express.name'];
    return layer !== 'request_handler' && typeof name === 'string' && /^[A-Za-z0-9_<>. -]+$/.test(name)
      ? `${layer} ${name}`
      : String(layer);
  }
  return span.name;
}

/** Wraps a span exporter and removes everything but the allowlisted attributes. */
class AllowlistExporter {
  constructor(inner) {
    this.inner = inner;
  }

  export(spans, resultCallback) {
    for (const span of spans) {
      const name = safeName(span);
      if (name !== span.name) span.name = name;
      keepExported(span.attributes);
      for (const event of span.events || []) keepExported(event.attributes);
      for (const link of span.links || []) keepExported(link.attributes);
      // Keep the failing span and its error type; the message stays in the process.
      if (span.status && span.status.message) span.status = { code: span.status.code };
    }
    this.inner.export(spans, (result) => {
      this.report(result);
      resultCallback(result);
    });
  }

  // Without this a rejected key or unreachable endpoint is completely silent.
  // Logs the first accepted export, and failures at most once a minute, with
  // the HTTP status or network error code only: never the error message, which
  // can quote the endpoint's response.
  report(result) {
    if (result && result.code === 0) {
      if (!this.accepted) console.log('[otel] first trace export accepted');
      this.accepted = true;
      return;
    }
    const now = Date.now();
    if (this.lastFailureLog && now - this.lastFailureLog < 60000) return;
    this.lastFailureLog = now;
    const code = result && result.error ? result.error.code : undefined;
    const reason = Number.isInteger(code) ? `HTTP ${code}`
      : typeof code === 'string' && /^[A-Z_]{1,40}$/.test(code) ? code : 'unknown error';
    console.error(`[otel] trace export failed: ${reason}`);
  }

  shutdown() {
    return this.inner.shutdown();
  }

  forceFlush() {
    return this.inner.forceFlush ? this.inner.forceFlush() : Promise.resolve();
  }
}

// The platform probes /health constantly; tracing it is noise. /health/deep is
// traced on purpose: it shows how long the Postgres and MySQL checks take.
function isHealthCheck(request) {
  const url = request.url || '';
  return url === '/health' || url.startsWith('/health?');
}

function start() {
  const { NodeTracerProvider, BatchSpanProcessor } = require('@opentelemetry/sdk-trace-node');
  const { OTLPTraceExporter } = require('@opentelemetry/exporter-trace-otlp-proto');
  const { resourceFromAttributes } = require('@opentelemetry/resources');
  const { registerInstrumentations } = require('@opentelemetry/instrumentation');
  const { HttpInstrumentation } = require('@opentelemetry/instrumentation-http');
  const { ExpressInstrumentation } = require('@opentelemetry/instrumentation-express');
  const { PgInstrumentation } = require('@opentelemetry/instrumentation-pg');
  const { MySQL2Instrumentation } = require('@opentelemetry/instrumentation-mysql2');
  const { UndiciInstrumentation } = require('@opentelemetry/instrumentation-undici');

  const serviceName = process.env.OTEL_SERVICE_NAME || 'goodshift';

  // The exporter reads its endpoint and headers from the OTEL_EXPORTER_OTLP_* variables.
  const exporter = new AllowlistExporter(new OTLPTraceExporter());

  const provider = new NodeTracerProvider({
    resource: resourceFromAttributes({
      'service.name': serviceName,
      'deployment.environment.name': process.env.NODE_ENV || 'development',
    }),
    spanProcessors: [new BatchSpanProcessor(exporter)],
  });
  provider.register();

  registerInstrumentations({
    tracerProvider: provider,
    instrumentations: [
      new HttpInstrumentation({ ignoreIncomingRequestHook: isHealthCheck }),
      new ExpressInstrumentation(),
      new PgInstrumentation(),
      // Belt and braces: the statement is dropped by the allowlist anyway.
      new MySQL2Instrumentation({ maskStatement: true }),
      // Outbound fetch() calls: OpenAI and Microsoft Graph requests.
      new UndiciInstrumentation(),
    ],
  });

  console.log(`[otel] tracing enabled for ${serviceName}`);
}

if (process.env.OTEL_EXPORTER_OTLP_ENDPOINT && process.env.OTEL_SDK_DISABLED !== 'true') {
  try {
    start();
  } catch (error) {
    // Name only: an error message can quote configuration values.
    console.error(`[otel] tracing not started: ${error && error.name ? error.name : 'Error'}`);
  }
}

module.exports = { AllowlistExporter, EXPORTED_ATTRIBUTES, isHealthCheck };
