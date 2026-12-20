# Guardko VPS Agent (Phase 1.4 + 1.8 command polling)

Linux headless daemon in Go (stdlib only, single static binary). It connects
**outbound only** to the Cloud Brain — no inbound listener, no shell, no raw
command execution. Every system action is a fixed argv array against a
hardcoded service allowlist.

## What it does

- **Metrics** (`vps.metrics`, SILENT): CPU% (two `/proc/stat` samples),
  RAM (`/proc/meminfo`), disk (`statfs`), load average, uptime.
- **Logs** (`vps.tail_service_logs`, SILENT): `journalctl` for allowlisted
  units only, capped at 500 lines / 128 KB.
- **Restart** (`vps.restart_allowlisted_service`, CONFIRMED): restarts an
  allowlisted unit **only** after consuming a valid signed approval token.
- **Critical alerts**: disk > 90%, RAM > 95%, or a watched service down →
  `POST {BRAIN_URL}/v1/events/ingest` (Bearer auth, retries with backoff,
  15-minute per-alert cooldown). Service-down alerts suggest the restart
  tool so the human Confirm flow can approve it.

Hardcoded allowlist (code change + review to extend, no config widening):
`nginx, postfix, dovecot, docker, mysql, mariadb, php8.3-fpm`.

## Security model

- **Zero shell**: only `exec.CommandContext` with compile-time absolute
  program paths (`/usr/bin/systemctl`, `/usr/bin/journalctl` — never
  PATH-resolved) and fixed flags + one allowlisted unit name.
  A test greps the source for shell patterns.
- **Signed approvals, Brain-compatible**: tokens are the exact Phase 1.2
  Kella format — `v1.<base64url(payload)>.<base64url(HMAC-SHA256)>`, payload
  `{tool_id, params_hash, exp, nonce}`, bound to
  `vps.restart_allowlisted_service` + `{"service":"<name>"}`, 60s TTL
  (longer expiries rejected), timing-safe compare, single-use nonce.
  Consumed nonces persist to `GUARDKO_NONCE_PATH`: the file is
  `flock`-locked across load-check-append and fsynced before restart,
  so neither a daemon restart nor a second process can resurrect a
  token. The store is opened `O_NOFOLLOW` and fchmod'ed `0600`; a
  symlinked store, a group/world-writable store file, or a
  group/world-writable parent directory is refused (the unit's
  `StateDirectoryMode=0700` satisfies this — a bare `/tmp/...` path
  does not, use a private subdirectory). Past 1000 records the store
  is pruned under the same lock to unexpired + last-10-minutes records. A corrupt/oversized nonce record fails closed (restart
  refused, repeatedly) rather than being skipped. The daemon never mints
  approvals; only the Brain does, after a human Confirm.
- **Unprivileged**: runs as dedicated `guardko` user with a hardened unit
  (`ProtectSystem=strict`, no capabilities, `NoNewPrivileges`, syscall
  filter, memory/CPU limits, start-limit crash-loop guard). Note the
  unit deliberately has **no `ProcSubset=pid`** — it would hide
  `/proc/stat` + `/proc/meminfo` from the metrics collector;
  `ProtectProc=invisible` is kept. Unit restarts go through
  systemd/polkit; `deploy/49-guardko-agent.rules` grants that user
  restart rights for the allowlisted units only. Journal reads via
  `systemd-journal` group — trade-off: that group can read **all**
  journals on the host (required for `journalctl -u <unit>`; a
  `LogNamespace=` would isolate only this unit's logs and break
  tailing), so the daemon restricts itself to allowlisted units with
  capped output.
  Trade-off: polkit must be installed (standard on systemd distros); the
  alternative — running as root — was rejected as unnecessary privilege.
- **Secrets**: env only, fail-fast if missing/short, never logged. Approval
  token for manual restart is read from env, not argv (process lists).
  `--logs` needs no secrets at all; `--restart` needs only the approval
  secret + nonce store, not Brain settings.
- **Brain URL / redirects**: `BRAIN_URL` must be https (http only for
  loopback), no userinfo/query/fragment, optional base path allowed.
  Redirects are never followed — a 3xx is an error and the alert is
  retried next check, so the Bearer <redacted> cannot be forwarded to
  another endpoint or downgraded to http.

## Command polling (Phase 1.8)

Alongside the metrics/alert loop, the daemon polls
`GET /v1/vps/commands/poll?agent_id=<GUARDKO_AGENT_ID>` every
`GUARDKO_POLL_INTERVAL` (default 5s, backoff to 60s on failure) and
posts each outcome to `/v1/vps/commands/:id/result`. Only the 3 locked
VPS tools execute; unknown tools, extra params, non-allowlisted
services, and unsigned/expired/replayed restart approvals are rejected
as `ok:false` results with nothing executed. Command IDs are deduped
in-process so a re-offered command re-posts its cached result instead
of executing twice.

## Configuration (environment)

| Variable | Required | Default | Meaning |
|---|---|---|---|
| `BRAIN_URL` | yes | — | Cloud Brain base URL, https (http loopback only), e.g. `https://brain.example.com` |
| `BRAIN_API_TOKEN` | yes | — | Bearer token for `/v1/events/ingest` (min 16 chars) |
| `KELLA_APPROVAL_SECRET` | yes | — | Same HMAC secret as Brain (min 16; use 32-byte random) |
| `GUARDKO_SOURCE` | no | `vps-agent` | Event `source` name |
| `VPS_AGENT_TOKEN` | no | _(Brain token)_ | Dedicated poll/result bearer (must match Brain; scoped to `/v1/vps/commands/*`) |
| `GUARDKO_AGENT_ID` | no | `vps-agent` | Agent id sent to Brain poll/result |
| `GUARDKO_POLL_INTERVAL` | no | `5s` | Command poll interval (1s-60s, exponential backoff on failure) |
| `GUARDKO_WATCH_SERVICES` | no | _(none)_ | Comma list, allowlist subset, e.g. `nginx,mysql` |
| `GUARDKO_CHECK_INTERVAL` | no | `60s` | Metrics/alert interval (min `5s`) |
| `GUARDKO_ALERT_COOLDOWN` | no | `15m` | Per-alert re-send cooldown (must be > 0) |
| `GUARDKO_DISK_CRITICAL_PERCENT` | no | `90` | Disk critical threshold |
| `GUARDKO_RAM_CRITICAL_PERCENT` | no | `95` | RAM critical threshold |
| `GUARDKO_DISK_PATH` | no | `/` | Filesystem to measure |
| `GUARDKO_NONCE_PATH` | **yes** | — | Consumed-nonce file, flock-protected (unit pins `/var/lib/guardko/nonces.jsonl`) |
| `GUARDKO_ALLOW_MEMORY_NONCE` | no | — | `=1` opts into in-memory-only nonces (single process, lost on restart; loud startup warning) instead of `GUARDKO_NONCE_PATH` |
| `GUARDKO_PROC_ROOT` | no | `/proc` | Procfs root (tests) |

## Build & test

```sh
cd apps/vps-agent
go test ./...
GOOS=linux GOARCH=amd64 CGO_ENABLED=0 go build -o guardko-vps-agent .
```

## Deploy

```sh
sudo useradd --system --home /var/lib/guardko --shell /usr/sbin/nologin guardko
sudo install -m 0755 guardko-vps-agent /usr/local/bin/
sudo install -d -m 0750 /etc/guardko
sudo install -m 0600 vps-agent.env /etc/guardko/vps-agent.env   # env vars above (unit pins GUARDKO_NONCE_PATH)
sudo install -m 0644 deploy/guardko-agent.service /etc/systemd/system/
sudo install -m 0644 deploy/49-guardko-agent.rules /etc/polkit-1/rules.d/
sudo systemctl daemon-reload
sudo systemctl enable --now guardko-agent
journalctl -u guardko-agent -f
```

## Manual use

```sh
guardko-vps-agent --once                    # one check, JSON metrics + alerts
guardko-vps-agent --logs nginx --lines 100  # allowlisted journal tail
GUARDKO_APPROVAL_TOKEN=<token> guardko-vps-agent --restart nginx
guardko-vps-agent --version
```

## Deferred / honest limits

- **Brain → daemon dispatch**: the daemon is outbound-only, so the Brain
  cannot yet deliver a restart approval to it automatically. Token format
  is already compatible; a poll/connector channel is a later phase
  (1.5 connectors). Today restart is via the CLI above with a Brain-issued
  token, and service-down alerts carry the suggested tool/params for the
  human Confirm flow.
- Watched services default to none: set `GUARDKO_WATCH_SERVICES` to the
  units actually installed, or uninstalled units would alert as down.
- Metrics are point-in-time; no local history/retention on the VPS.


> Timed-out VPS restart: a claimed command may still report its result within the 60s grace window after expiry. Check the catch-up brief/audit before re-confirming, or the service may be restarted twice.
