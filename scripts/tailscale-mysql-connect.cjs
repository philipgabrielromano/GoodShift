const { spawnSync, spawn } = require("node:child_process");
const { isIP } = require("node:net");
const { join } = require("node:path");

function resolveRelay(status, configuredHost) {
  if (status.BackendState !== "Running") throw new Error("Tailnet is not ready");
  const target = (configuredHost || "replitproxy").toLowerCase().replace(/\.$/, "");
  if (isIP(target)) return target;
  const matches = Object.values(status.Peer || {}).filter(peer => {
    const hostname = (peer.HostName || "").toLowerCase();
    const dns = (peer.DNSName || "").toLowerCase().replace(/\.$/, "");
    return hostname === target || dns === target || (!target.includes(".") && dns.split(".")[0] === target);
  });
  if (matches.length !== 1) throw new Error("Relay peer missing or ambiguous in tailnet status");
  const addresses = matches[0].TailscaleIPs || [];
  const address = addresses.find(ip => isIP(ip) === 4) || addresses.find(ip => isIP(ip) === 6);
  if (!address) throw new Error("Relay has no Tailscale address");
  return address;
}

if (require.main === module) {
  const socket = join(process.env.HOME, ".tailscale", "tailscaled.sock");
  try {
    const result = spawnSync("tailscale", [`--socket=${socket}`, "status", "--json"], {
      encoding: "utf8", timeout: 5000, killSignal: "SIGKILL", maxBuffer: 4 * 1024 * 1024,
    });
    if (result.status !== 0) throw new Error("Tailnet status unavailable");
    const address = resolveRelay(JSON.parse(result.stdout), process.env.REPLITPROXY_HOST);
    // Resolve for every fresh connection: addresses can change after re-enrollment.
    // Pass bytes directly, without logging SQL, credentials, or the peer list.
    const child = spawn("tailscale", [`--socket=${socket}`, "nc", address, "3306"], { stdio: "inherit" });
    child.on("error", () => {
      console.error("[Tailscale] Could not start relay connection");
      process.exitCode = 1;
    });
    child.on("exit", code => { process.exitCode = code ?? 1; });
    process.on("SIGTERM", () => child.kill("SIGTERM"));
    process.on("SIGINT", () => child.kill("SIGINT"));
  } catch {
    console.error("[Tailscale] Relay address unavailable; refusing short-name DNS fallback");
    process.exitCode = 1;
  }
}

module.exports = { resolveRelay };
