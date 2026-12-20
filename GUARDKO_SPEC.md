# GUARDKO — Locked V1 Master Specification

**Status:** LOCKED (Single Source of Truth for Builder & Reviewer)
**Brand:** Guardko (`guardko.com` / `github.com/guardko`)
**Positioning (80/20):** 80% Security, Linux VPS & Meghly Product Ops · 20% General PC/Voice Assistant (plugin-ready for future 3rd-party connectors)

---

## 1. Architecture ("Smart Core, Thin Clients")
- **24/7 Cloud Brain & MCP Hub (`services/brain-gateway`):** TypeScript / Node.js 20+. Runs 24/7 even when the user's Windows PC is powered off. Holds LLM router, Kella Policy Gate, 12 V1 tools, proactive event bus, offline catch-up brief queue, and synced chat history.
- **Linux VPS Headless Daemon (`apps/vps-agent`):** Go (preferred) or Rust single static binary running as a hardened `systemd` service. Connects outbound to Cloud Brain. **NEVER exposes a raw root shell**—only strictly allowlisted read/control commands.
- **Windows Corner Companion (`apps/desktop-win`):** Tauri v2 (Rust backend + lightweight Web UI). Docks in bottom-right corner (~96x96px), renders the 5-state 3D Guardian Fox, floating Voice & Chat Drawer (~360x480px), inline Confirm/Cancel cards, and Double-`Esc` emergency stop.
- **Offline / Mobile Interface (V1):** Mobile-friendly PWA + WhatsApp critical alerts with 1-tap `Approve / Dismiss`.

## 2. Visual Identity & 5-State Corner Character
- **Theme:** Dark Slate (`#0B1120`), Cobalt Blue (`#0284C7`), Amber (`#F59E0B`), Critical Red (`#EF4444`). Logo: Fox-in-Shield.
- **Mascot:** 3D slate-blue Guardian Fox (midnight-blue cape, golden shield clasp, glowing cyan inner ears).
- **5 Locked States:**
  1. `IDLE` — Seated peacefully in the bottom-right corner with green/amber/red status dot.
  2. `LISTENING` — Ears perked with glowing cyan sound-wave arcs (`Ctrl+Space`, `"Hey Guardko"`, or 1-click).
  3. `WORKING` — Wearing translucent cyan holographic visor, typing on floating energy keyboard.
  4. `ASKING` — Standing grounded, one paw scratching head, other paw raised holding glowing amber `?` shield.
  5. `ALERT` — Protective stance with glowing red-amber ears, red cape, holding glowing red holographic shield.

## 3. UX Flow & Voice Personality
- **4-Step Flow:** `01 IDLE` -> `02 VOICE & CHAT` (floating drawer; spoken audio transcribes live into persistent synced chat bubbles) -> `03 WORK & CONFIRM` (step checkmarks + 60-second Confirm/Cancel card) -> `04 ALERT & MOBILE` (offline escalation to Mobile PWA/WhatsApp; Catch-up Brief badge when PC boots back up).
- **Voice & Tone:** Calm, sharp Ops Partner. Concise 1–2 sentence replies. Supports Bengali, English, and Banglish tech terms naturally. 2 voice presets + Silent Mode (text-only) + 3 subtle Micro-SFX tones.

## 4. Security Model (Kella Policy Gate — OWASP Agentic Top 10)
Every action passes through `Kella Policy Gate` before execution:
1. `SILENT` — Read-only checks (metrics, logs, threat summary). Runs immediately.
2. `LOGGED` — Safe reversible writes (e.g. `wp.clear_cache`). Runs and logs to audit feed.
3. `CONFIRMED` — High-impact actions (IP block, service restart, site update, pause sending). Requires real human click/tap with a 60-second single-use signed `approval_token`.
4. `BLOCKED` — Destructive shell patterns (`rm -rf`, `mkfs`, pipe-to-bash, credential reads) and unknown tools. Hard-blocked + logged.

> **Approval countdown note:** a normal `CONFIRMED` pending approval expires in **60 seconds** (matching the 60-second `approval_token`). When the desktop is offline and the pending is escalated to WhatsApp/mobile, the pending window extends to **10 minutes** so the operator can tap Approve/Dismiss from the phone — the countdown may therefore show up to ~600s. The token is still minted at tap time and still expires in 60 seconds; only the tap window is longer.

## 5. Locked V1 Tool Catalog (12 Tools Total)
- **Kella (3):** `kella.get_active_threats` (SILENT), `kella.audit_log_summary` (SILENT), `kella.block_ip` (CONFIRMED)
- **WP / Manage Panel (3):** `wp.site_health_check` (SILENT), `wp.clear_cache` (LOGGED), `wp.backup_or_update_site` (CONFIRMED)
- **Email Monitoring (3):** `mailmon.check_blacklist_dns` (SILENT), `mailmon.mail_queue_status` (SILENT), `mailmon.pause_sending` (CONFIRMED)
- **Linux VPS Daemon (3):** `vps.metrics` (SILENT), `vps.tail_service_logs` (SILENT), `vps.restart_allowlisted_service` (CONFIRMED)

## 6. Uniform Contracts
- **Action Contract:** `{ tool_id, risk_tier, params, approval_token? }`
- **Event Contract:** `{ source, severity: "info"|"warn"|"critical", summary, suggested_tool_id?, suggested_params? }`
- **Character Sync Contract:** `{ mood, bubble_text, pending_approvals[], offline_brief[] }`

> **Proactive polling note (Batch D, corrected scope):** Kella itself
> does threat detection and is the source of truth for it. Guardko
> must NOT duplicate detection. Proactive behaviour is only OPTIONAL
> polling of the existing Kella/WP/mailmon status APIs (the existing
> SILENT tools above, always through the Kella Policy Gate) to
> summarize/brief/alert via Guardko — default OFF
> (`GUARDKO_PROACTIVE_CHECKS=1` enables, interval
> `GUARDKO_PROACTIVE_INTERVAL_MS`). Only configured/live connectors
> are polled; results are deduplicated (brief/event on change or
> critical) with a capped persisted history ring. This adds no tools
> and no detection logic; the 12-tool lock stands.

## 7. Deferred to V2 (DO NOT BUILD IN V1)
Email Campaign, Business Email, WhatsApp Marketing, Voice Agent connectors, Learn-Once Zero-Cost Replay compiler, Native Android/iOS apps, 3rd-party MCP marketplace.
