#!/usr/bin/env node
// Fake commands for lifecycle tests only. Never connect to a real tailnet/DB.
const fs = require("node:fs");
const path = require("node:path");
const root = process.env.HOME;
const kind = path.basename(process.argv[1]);
const file = name => path.join(root, name);
const read = name => { try { return fs.readFileSync(file(name), "utf8"); } catch { return ""; } };
const log = message => fs.appendFileSync(file("events"), message + "\n");
if (kind === "tailscaled" || kind === "socat") {
  fs.writeFileSync(file(kind + ".pid"), String(process.pid));
  log(kind + " started");
  if (kind === "socat") log(process.argv.slice(2).join(" "));
  process.on("SIGTERM", () => process.exit(0));
  setInterval(() => {}, 1000);
} else if (process.argv.includes("status")) {
  let alive = read("external") === "yes";
  const pid = Number(read("tailscaled.pid"));
  if (pid > 1) {
    try { process.kill(pid, 0); alive = true; } catch {}
  }
  if (!alive) process.exit(1);
  console.log(JSON.stringify({
    BackendState: read("state") || "NeedsLogin",
    Peer: read("peers") ? JSON.parse(read("peers")) : {},
  }));
} else if (process.argv.includes("nc")) {
  log(process.argv.slice(process.argv.indexOf("nc")).join(" "));
} else if (process.argv.includes("up")) {
  const count = Number(read("attempts") || 0) + 1;
  fs.writeFileSync(file("attempts"), String(count));
  log("up attempted");
  if (read("always-fail") || count === 1) process.exit(1);
  fs.writeFileSync(file("state"), "Running");
} else {
  process.exit(1);
}
