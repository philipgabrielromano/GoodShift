---
name: Tailscale auth key expiry & secret propagation
description: Why production can go down when the Tailscale key expires, and why dev env checks of updated secrets can lie.
---

# Tailscale auth key lifecycle

- Tailscale auth keys expire (90 days max). Fresh production containers must re-auth with the key; dev usually reconnects from saved `tailscaled.state` without it — so prod can be down while dev looks fine.
- Bound `tailscale up` and keep HTTP startup independent of it. Recovery supervision and the local proxy must still start if the first connection attempt fails.
- **Why:** an expired key once blocked `node` from ever starting in prod (port 5000 never opened → sitewide "Server Error").
- **How to apply:** if prod shows healthcheck 500s + "invalid key" Tailscale logs, ask the user for a fresh auth key (Reusable ON, copied from the one-time popup — the keys list shows a truncated value that fails with "unable to validate API key") and republish.

# Secret update propagation in dev

- After a user updates a secret, the agent's bash shells AND restarted workflows can keep serving the OLD value for many minutes; it refreshes eventually. Production deploys always get the current value.
- **Why:** stale env checks produced a false "you pasted the old key" accusation once.
- **How to apply:** don't conclude a user-saved secret is wrong from dev env alone; verify via a fresh prod deploy log, or re-check env later (test key with a throwaway `tailscaled --state=/tmp/... ` instance once env shows the new value; `tailscale logout` on that socket afterwards).
- `pkill -f <pattern>` inside a bash tool call kills its own shell if the pattern text appears anywhere in the command line — bracket-trick the pattern AND avoid repeating the literal string elsewhere in the same command.

# Startup timeouts are not proof of expired credentials

Do not attribute a Tailscale setup timeout to invalid credentials without an explicit authentication error. Track owned child PIDs and actual backend/socket state rather than daemon process names, and allow only one recovery supervisor.

**Why:** Production once logged successful machine authorization followed by a setup timeout. The startup script exited before starting both the proxy and its watchdog, leaving orders unavailable indefinitely. Name-based watchdog checks also reported a missing daemon while its socket was already occupied.

**How to apply:** Test failed initial joins, eventual reconnection, child restarts, duplicate-supervisor prevention, and app-crash cleanup together. A local proxy listener alone does not establish remote database readiness; verify a read-only database probe after publishing. Never replay order submissions during recovery.

# Userspace relay resolution

Resolve the relay from the live tailnet peer list to a Tailscale IP; do not assume the short machine name resolves via `tailscale nc`.

**Why:** Removing the earlier peer-discovery step exposed a production DNS failure: `replitproxy` was sent to the host metadata DNS resolver and returned no such host. A working local listener still yielded order failures.

**How to apply:** Match the configured peer name or DNS name unambiguously, require a usable tailnet address, and refresh resolution for new connections. Test the actual connection helper's arguments, not just that a fake proxy process started. Verify tailnet Running separately from name resolution before declaring recovery.
