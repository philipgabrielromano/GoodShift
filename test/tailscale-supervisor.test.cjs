const { test } = require("node:test");
const assert = require("node:assert/strict");
const { spawn, spawnSync } = require("node:child_process");
const { once } = require("node:events");
const fs = require("node:fs");
const path = require("node:path");
const os = require("node:os");
const { setTimeout: delay } = require("node:timers/promises");
const { resolveRelay } = require("../scripts/tailscale-mysql-connect.cjs");

test("relay discovery uses verified addresses and fails closed on absent or duplicate peers", () => {
  const relay = { HostName: "ReplitProxy", DNSName: "replitproxy.example.ts.net.", TailscaleIPs: ["100.64.0.42"] };
  const status = { BackendState: "Running", Peer: { one: relay } };
  assert.equal(resolveRelay(status), "100.64.0.42");
  assert.equal(resolveRelay(status, "replitproxy.example.ts.net"), "100.64.0.42");
  assert.equal(resolveRelay(status, "100.64.0.43"), "100.64.0.43");
  assert.throws(() => resolveRelay({ ...status, BackendState: "Starting" }));
  assert.throws(() => resolveRelay({ ...status, Peer: {} }));
  assert.throws(() => resolveRelay({ ...status, Peer: { one: relay, two: relay } }));
  assert.throws(() => resolveRelay({ ...status, Peer: { one: { ...relay, TailscaleIPs: [] } } }));
});

function fixture() {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), "tailscale-test-"));
  const bin = path.join(home, "bin");
  fs.mkdirSync(bin);
  for (const name of ["tailscale", "tailscaled", "socat"]) {
    const dest = path.join(bin, name);
    fs.copyFileSync("test/fixtures/tailscale-command.cjs", dest);
    fs.chmodSync(dest, 0o755);
  }
  // Do not pass real secrets to test commands.
  const env = {
    HOME: home, PATH: `${bin}:${process.env.PATH}`,
    TAILSCALE_AUTH_KEY: "synthetic-test-key",
    TS_SUPERVISOR_INTERVAL: "0.1", TS_SUPERVISOR_RETRY_BASE: "1",
  };
  const read = name => { try { return fs.readFileSync(path.join(home, name), "utf8"); } catch { return ""; } };
  const write = (name, value) => fs.writeFileSync(path.join(home, name), value);
  const start = () => {
    const child = spawn("bash", ["scripts/tailscale-supervisor.sh"], { env, stdio: "ignore" });
    const exit = once(child, "exit");
    return { child, exit };
  };
  return { home, env, read, write, start };
}
async function until(condition) {
  for (let i = 0; i < 100; i++) {
    if (condition()) return;
    await delay(100);
  }
  assert.fail("Timed out waiting for supervisor recovery");
}
async function cleanup(f, run) {
  run?.child.kill("SIGTERM");
  if (run) await run.exit;
  for (const name of ["socat", "tailscaled"]) {
    const pid = Number(f.read(name + ".pid"));
    if (pid > 1) { try { process.kill(pid, "SIGKILL"); } catch {} }
  }
  fs.rmSync(f.home, { recursive: true, force: true });
}

test("failed initial connection retains proxy and recovers without redeploy", async () => {
  const f = fixture();
  const run = f.start();
  try {
    await until(() => f.read("attempts") === "1" && !!f.read("socat.pid"));
    assert.match(f.read("events"), /bind=127.0.0.1/);
    await until(() => f.read("state") === "Running");
    assert.equal(f.read("attempts"), "2");
    assert.equal(f.read("events").split("tailscaled started").length - 1, 1);
    const proxy = f.read("socat.pid");
    process.kill(Number(proxy), "SIGTERM");
    await until(() => !!f.read("socat.pid") && f.read("socat.pid") !== proxy);
    const daemon = f.read("tailscaled.pid");
    process.kill(Number(daemon), "SIGTERM");
    await until(() => !!f.read("tailscaled.pid") && f.read("tailscaled.pid") !== daemon);
  } finally { await cleanup(f, run); }
});

test("responsive existing socket is reused and duplicate supervisors are refused", async () => {
  const f = fixture();
  f.write("external", "yes");
  f.write("state", "Running");
  const run = f.start();
  try {
    await until(() => !!f.read("socat.pid"));
    const duplicate = spawnSync("bash", ["scripts/tailscale-supervisor.sh"], {
      env: f.env, encoding: "utf8", timeout: 3000,
    });
    assert.equal(duplicate.status, 0);
    assert.match(duplicate.stdout, /already running/);
    assert.equal(f.read("tailscaled.pid"), "");
    assert.equal(f.read("attempts"), "");
  } finally { await cleanup(f, run); }
});

test("unavailable tailnet does not block startup or prevent the proxy starting", async () => {
  const f = fixture();
  f.write("always-fail", "yes");
  // Use a separate process group so test cleanup includes the detached supervisor.
  const child = spawn("setsid", ["bash", "scripts/start-tailscale.sh"], {
    env: f.env, stdio: "ignore",
  });
  const exit = once(child, "exit");
  try {
    assert.equal((await exit)[0], 0);
    await until(() => !!f.read("socat.pid") && Number(f.read("attempts")) >= 2);
    assert.equal(f.read("state"), "");
  } finally {
    try { process.kill(-child.pid, "SIGTERM"); } catch {}
    await delay(1200);
    try { process.kill(-child.pid, "SIGKILL"); } catch {}
    await cleanup(f);
  }
});

test("missing auth key preserves optional VPN startup", () => {
  const result = spawnSync("bash", ["scripts/start-tailscale.sh"], {
    env: { PATH: process.env.PATH }, encoding: "utf8", timeout: 2000,
  });
  assert.equal(result.status, 0);
  assert.match(result.stdout, /No TAILSCALE_AUTH_KEY/);
});

test("connection helper passes the discovered IP to nc and refreshes it on reconnect", () => {
  const f = fixture();
  try {
    f.write("external", "yes");
    f.write("state", "Running");
    for (const address of ["100.64.0.42", "100.64.0.43"]) {
      f.write("peers", JSON.stringify({ one: {
        HostName: "replitproxy", DNSName: "replitproxy.example.ts.net.",
        TailscaleIPs: [address],
      } }));
      const result = spawnSync(process.execPath, ["scripts/tailscale-mysql-connect.cjs"], {
        env: f.env, encoding: "utf8", timeout: 7000,
      });
      assert.equal(result.status, 0, result.stderr);
      assert.match(f.read("events"), new RegExp(`nc ${address.replaceAll(".", "\\.")} 3306`));
    }
    f.write("peers", "{}");
    const before = f.read("events");
    const missing = spawnSync(process.execPath, ["scripts/tailscale-mysql-connect.cjs"], {
      env: f.env, encoding: "utf8", timeout: 7000,
    });
    assert.equal(missing.status, 1);
    assert.equal(f.read("events"), before, "no connection is attempted to an unverified short hostname");
  } finally { fs.rmSync(f.home, { recursive: true, force: true }); }
});
