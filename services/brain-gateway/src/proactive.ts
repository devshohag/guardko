/**
 * Optional proactive status polling (Batch D, corrected scope).
 *
 * Kella itself is the source of truth for threat DETECTION. Guardko
 * does not detect threats and this module adds no detection logic and
 * no new tools: when explicitly enabled it only polls the existing
 * SILENT status tools of the Kella / WP panel / mailmon connectors
 * through the Kella policy gate, then summarizes what those systems
 * report as a brief entry / bus event (critical also goes through the
 * existing offline escalation). Default OFF
 * (GUARDKO_PROACTIVE_CHECKS=1 enables).
 *
 * Only configured/live connectors are polled: a mock or
 * not_configured connector is skipped and logged once per process, and
 * a mock-labelled result is never briefed as real status. Results are
 * deduplicated by fingerprint per tool+params (restored from the
 * persisted history ring, so a restart does not re-brief unchanged
 * status): a brief/event is emitted only when the reported status
 * changes, or on first observation when it is warn/critical (an info
 * baseline is recorded silently). Identical repeats — critical
 * included — do not re-brief; escalation dedupes on top of that.
 */
import { createHash } from "node:crypto";
import { mkdirSync, readFileSync, renameSync, statSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import {
  getTool,
  type ConnectorModeSummary,
  type EventContract,
  type EventSeverity,
  type ToolId,
} from "@guardko/contracts";
import { strictEnvFlag } from "./envFlag.js";
import type { EventBus } from "./eventBus.js";
import type { KellaGate, ToolExecutor } from "./kellaGate.js";
import type { BrainState } from "./state.js";

export const DEFAULT_PROACTIVE_INTERVAL_MS = 300_000; // 5 minutes
/** Env bounds: never hammer product APIs, never effectively-never. */
export const MIN_PROACTIVE_INTERVAL_MS = 60_000;
export const MAX_PROACTIVE_INTERVAL_MS = 86_400_000; // 24h
export const MAX_PROACTIVE_HISTORY_ENTRIES = 200;
export const MAX_PROACTIVE_TARGETS = 20;
const MAX_HISTORY_FILE_BYTES = 4 * 1024 * 1024;
const MAX_SUMMARY_CHARS = 500;

export type ProactiveSource = "kella" | "wp" | "mailmon";

export interface ProactiveConfig {
  readonly enabled: boolean;
  readonly intervalMs: number;
  readonly historyPath: string;
  readonly historyCap: number;
  readonly wpSiteIds: readonly string[];
  readonly mailmonDomains: readonly string[];
}

export interface ProactiveHistoryEntry {
  readonly ts: string;
  readonly source: ProactiveSource;
  readonly tool_id: ToolId;
  readonly params: Readonly<Record<string, string>>;
  readonly ok: boolean;
  readonly severity: EventSeverity;
  readonly summary: string;
  readonly fingerprint: string;
  /** True when this observation produced a brief entry / bus event. */
  readonly emitted: boolean;
}

export interface ProactiveStatus {
  readonly enabled: boolean;
  readonly running: boolean;
  readonly interval_ms: number;
  readonly sources_polled: readonly ProactiveSource[];
  readonly sources_skipped: readonly string[];
  readonly history_entries: number;
  readonly last_poll_at: string | null;
  readonly persist_error: string | null;
}

export interface ProactivePollResult {
  readonly polled: number;
  readonly emitted: number;
  readonly skipped: readonly string[];
  readonly reason?: "disabled" | "already_running";
}

export interface ProactiveOptions extends ProactiveConfig {
  readonly gate: KellaGate;
  readonly executor: ToolExecutor<unknown>;
  readonly connectorModes: () => ConnectorModeSummary;
  readonly state: BrainState;
  readonly bus: EventBus;
  /** Critical-event escalation hook (existing offline escalation). */
  readonly onCriticalEvent?: (
    event: EventContract,
  ) => Promise<{ dispatched: boolean; reason: string }>;
  readonly now?: () => number;
  readonly log?: (message: string) => void;
}

interface PollTarget {
  readonly source: ProactiveSource;
  readonly toolId: ToolId;
  readonly params: Readonly<Record<string, string>>;
}

function parseTargets(
  env: NodeJS.ProcessEnv, name: string, pattern: RegExp, label: string,
): string[] {
  const raw = env[name]?.trim();
  if (!raw) return [];
  const values = [...new Set(raw.split(",").map((v) => v.trim()).filter(Boolean))];
  if (values.length > MAX_PROACTIVE_TARGETS) {
    throw new Error(`${name} accepts at most ${MAX_PROACTIVE_TARGETS} ${label}`);
  }
  for (const value of values) {
    if (!pattern.test(value)) {
      throw new Error(`${name} contains an invalid ${label}: ${JSON.stringify(value)}`);
    }
  }
  return values;
}

/**
 * Parse proactive config from env. Default OFF; a typo'd flag or an
 * out-of-bounds interval fails fast instead of silently polling (or
 * not polling) at a rate the operator did not choose.
 */
export function proactiveConfigFromEnv(
  env: NodeJS.ProcessEnv = process.env,
): ProactiveConfig {
  const enabled = strictEnvFlag(env, "GUARDKO_PROACTIVE_CHECKS") === true;
  let intervalMs = DEFAULT_PROACTIVE_INTERVAL_MS;
  const rawInterval = env.GUARDKO_PROACTIVE_INTERVAL_MS?.trim();
  if (rawInterval) {
    intervalMs = Number(rawInterval);
    if (!Number.isInteger(intervalMs) ||
        intervalMs < MIN_PROACTIVE_INTERVAL_MS ||
        intervalMs > MAX_PROACTIVE_INTERVAL_MS) {
      throw new Error(
        `GUARDKO_PROACTIVE_INTERVAL_MS must be an integer within ` +
          `${MIN_PROACTIVE_INTERVAL_MS}..${MAX_PROACTIVE_INTERVAL_MS}`);
    }
  }
  // History ring lives in the data dir: beside BRAIN_STATE_PATH by
  // default (./data/proactive-history.json with default state path).
  const statePath = env.BRAIN_STATE_PATH?.trim() || "./data/brain-state.json";
  const historyPath = env.GUARDKO_PROACTIVE_HISTORY_PATH?.trim() ||
    join(dirname(statePath), "proactive-history.json");
  return {
    enabled,
    intervalMs,
    historyPath,
    historyCap: MAX_PROACTIVE_HISTORY_ENTRIES,
    wpSiteIds: parseTargets(env, "GUARDKO_PROACTIVE_WP_SITE_IDS",
      /^[A-Za-z0-9][A-Za-z0-9._-]{0,127}$/, "site id"),
    mailmonDomains: parseTargets(env, "GUARDKO_PROACTIVE_MAILMON_DOMAINS",
      /^(?=.{1,253}$)[A-Za-z0-9](?:[A-Za-z0-9-]{0,61}[A-Za-z0-9])?(?:\.[A-Za-z0-9](?:[A-Za-z0-9-]{0,61}[A-Za-z0-9])?)+$/,
      "domain"),
  };
}

/** Stable stringify (sorted keys, bounded) for dedupe fingerprints. */
function canonical(value: unknown, depth = 0): string {
  if (depth > 6) return '"<deep>"';
  if (value === null || typeof value !== "object") {
    return JSON.stringify(value) ?? "null";
  }
  if (Array.isArray(value)) {
    return `[${value.slice(0, 100).map((v) => canonical(v, depth + 1)).join(",")}]`;
  }
  const record = value as Record<string, unknown>;
  const keys = Object.keys(record).sort().slice(0, 100);
  return `{${keys.map((k) => `${JSON.stringify(k)}:${canonical(record[k], depth + 1)}`).join(",")}}`;
}

function fingerprint(text: string): string {
  return createHash("sha256").update(text).digest("hex").slice(0, 32);
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function num(value: unknown): number | null {
  return typeof value === "number" && Number.isFinite(value) ? value : null;
}

function str(value: unknown): string | null {
  return typeof value === "string" && value.trim() ? value.trim().slice(0, 80) : null;
}

interface Assessment {
  readonly severity: EventSeverity;
  readonly summary: string;
}

/**
 * Summarize what the source system REPORTS. This is briefing, not
 * detection: e.g. active threats are Kella's own findings, relayed.
 * Only known scalar fields are read; raw payloads are never dumped
 * into a brief (bounded, no surprise sensitive fields).
 */
function assess(target: PollTarget, data: unknown): Assessment {
  const d = isRecord(data) ? data : {};
  switch (target.toolId) {
    case "kella.get_active_threats": {
      const threats = Array.isArray(d.threats) ? d.threats : null;
      const count = num(d.count) ?? threats?.length ?? null;
      if (count === null) {
        return { severity: "warn", summary: "Kella reported active threats in an unrecognized shape; check Kella directly." };
      }
      return count > 0
        ? { severity: "critical", summary: `Kella reports ${count} active threat(s). Kella is the detection source of truth; review in Kella before acting.` }
        : { severity: "info", summary: "Kella reports no active threats." };
    }
    case "kella.audit_log_summary": {
      const events = num(d.events_24h);
      const blocked = num(d.blocked_24h);
      const parts = [
        events !== null ? `${events} event(s) in 24h` : null,
        blocked !== null ? `${blocked} blocked in 24h` : null,
      ].filter(Boolean);
      return {
        severity: "info",
        summary: `Kella audit summary: ${parts.length ? parts.join(", ") : "no counters reported"}.`,
      };
    }
    case "wp.site_health_check": {
      const site = target.params.site_id ?? "site";
      const status = (str(d.status) ?? "unknown").toLowerCase();
      if (["healthy", "ok", "up", "online"].includes(status)) {
        return { severity: "info", summary: `WP panel reports site ${site} healthy.` };
      }
      if (["down", "error", "critical", "unhealthy", "offline"].includes(status)) {
        return { severity: "critical", summary: `WP panel reports site ${site} status "${status}".` };
      }
      return { severity: "warn", summary: `WP panel reports site ${site} status "${status}".` };
    }
    case "mailmon.mail_queue_status": {
      const queued = num(d.queued) ?? 0;
      const deferred = num(d.deferred) ?? 0;
      const oldest = num(d.oldest_seconds);
      const summary = `Mailmon reports mail queue: ${queued} queued, ${deferred} deferred` +
        (oldest !== null ? `, oldest ${oldest}s` : "") + ".";
      return { severity: deferred > 0 ? "warn" : "info", summary };
    }
    case "mailmon.check_blacklist_dns": {
      const domain = target.params.domain ?? "domain";
      if (d.blacklisted === true) {
        return { severity: "critical", summary: `Mailmon reports ${domain} is blacklisted.` };
      }
      const bad = ["spf", "dkim", "dmarc"].filter((k) => {
        const v = str(d[k])?.toLowerCase();
        return v !== undefined && v !== null && v !== "ok" && v !== "pass";
      });
      if (bad.length > 0) {
        return { severity: "warn", summary: `Mailmon reports ${domain} DNS issue(s): ${bad.join(", ")} not ok.` };
      }
      return { severity: "info", summary: `Mailmon reports ${domain} not blacklisted, SPF/DKIM/DMARC ok.` };
    }
    default:
      return { severity: "info", summary: `${target.toolId} status polled.` };
  }
}

export class ProactivePoller {
  readonly #options: ProactiveOptions;
  readonly #now: () => number;
  readonly #log: (message: string) => void;
  #timer: ReturnType<typeof setInterval> | null = null;
  #polling = false;
  #history: ProactiveHistoryEntry[] = [];
  readonly #lastFingerprint = new Map<string, string>();
  readonly #loggedSkips = new Set<string>();
  #lastPollAt: string | null = null;
  #persistError: string | null = null;
  #sourcesPolled: ProactiveSource[] = [];
  #sourcesSkipped: string[] = [];

  constructor(options: ProactiveOptions) {
    if (!Number.isInteger(options.intervalMs) || options.intervalMs < 10) {
      throw new Error("proactive intervalMs must be an integer >= 10");
    }
    if (!Number.isInteger(options.historyCap) ||
        options.historyCap < 1 || options.historyCap > 10_000) {
      throw new Error("proactive historyCap must be an integer within 1..10000");
    }
    this.#options = options;
    this.#now = options.now ?? Date.now;
    this.#log = options.log ?? ((m) => console.log(m));
    this.#loadHistory();
  }

  get enabled(): boolean { return this.#options.enabled; }
  get running(): boolean { return this.#timer !== null; }
  history(): readonly ProactiveHistoryEntry[] { return [...this.#history]; }

  status(): ProactiveStatus {
    return {
      enabled: this.enabled,
      running: this.running,
      interval_ms: this.#options.intervalMs,
      sources_polled: [...this.#sourcesPolled],
      sources_skipped: [...this.#sourcesSkipped],
      history_entries: this.#history.length,
      last_poll_at: this.#lastPollAt,
      persist_error: this.#persistError,
    };
  }

  /** Start interval polling (immediate first poll). No-op when OFF. */
  start(): boolean {
    if (!this.enabled || this.#timer !== null) return false;
    this.#log(
      `Guardko proactive status polling ON every ${this.#options.intervalMs}ms ` +
        `(existing SILENT tools via the Kella gate; Kella remains the ` +
        `detection source of truth, Guardko only briefs/alerts).`);
    void this.pollOnce();
    this.#timer = setInterval(() => { void this.pollOnce(); },
      this.#options.intervalMs);
    this.#timer.unref();
    return true;
  }

  stop(): void {
    if (this.#timer !== null) clearInterval(this.#timer);
    this.#timer = null;
  }

  /** One poll cycle. Disabled = no gate/executor calls at all. */
  async pollOnce(): Promise<ProactivePollResult> {
    if (!this.enabled) return { polled: 0, emitted: 0, skipped: [], reason: "disabled" };
    if (this.#polling) {
      return { polled: 0, emitted: 0, skipped: [], reason: "already_running" };
    }
    this.#polling = true;
    try {
      const { targets, skipped } = this.#plan();
      this.#sourcesSkipped = skipped;
      this.#sourcesPolled = [...new Set(targets.map((t) => t.source))];
      let emitted = 0;
      for (const target of targets) {
        if (await this.#pollTarget(target)) emitted++;
      }
      this.#lastPollAt = new Date(this.#now()).toISOString();
      return { polled: targets.length, emitted, skipped };
    } finally {
      this.#polling = false;
    }
  }

  /** Build the poll plan: live connectors only, existing SILENT tools. */
  #plan(): { targets: PollTarget[]; skipped: string[] } {
    const modes = this.#options.connectorModes();
    const targets: PollTarget[] = [];
    const skipped: string[] = [];
    const plan: Record<ProactiveSource, PollTarget[]> = {
      kella: [
        { source: "kella", toolId: "kella.get_active_threats", params: {} },
        { source: "kella", toolId: "kella.audit_log_summary", params: {} },
      ],
      wp: this.#options.wpSiteIds.map((site_id) => ({
        source: "wp" as const, toolId: "wp.site_health_check" as const,
        params: { site_id },
      })),
      mailmon: [
        { source: "mailmon", toolId: "mailmon.mail_queue_status", params: {} },
        ...this.#options.mailmonDomains.map((domain) => ({
          source: "mailmon" as const,
          toolId: "mailmon.check_blacklist_dns" as const,
          params: { domain },
        })),
      ],
    };
    for (const source of ["kella", "wp", "mailmon"] as const) {
      const mode = modes[source];
      if (mode !== "live") {
        // Mock / not_configured status is never polled or briefed.
        const reason = `${source}:${mode}`;
        skipped.push(reason);
        this.#logOnce(reason,
          `Guardko proactive: skipping ${source} connector (mode ${mode}; ` +
            `only configured/live connectors are polled).`);
        continue;
      }
      if (source === "wp" && plan.wp.length === 0) {
        skipped.push("wp:no_site_ids");
        this.#logOnce("wp:no_site_ids",
          "Guardko proactive: WP connector is live but no " +
            "GUARDKO_PROACTIVE_WP_SITE_IDS configured; site health not polled.");
        continue;
      }
      // Defense in depth: the plan must only ever hold SILENT tools.
      for (const target of plan[source]) {
        if (getTool(target.toolId)?.risk !== "SILENT") {
          throw new Error(`proactive plan holds non-SILENT tool ${target.toolId}`);
        }
        targets.push(target);
      }
    }
    return { targets, skipped };
  }

  #logOnce(key: string, message: string): void {
    if (this.#loggedSkips.has(key)) return;
    this.#loggedSkips.add(key);
    this.#log(message);
  }

  async #pollTarget(target: PollTarget): Promise<boolean> {
    const key = `${target.toolId}\n${canonical(target.params)}`;
    let ok = false;
    let assessment: Assessment;
    let print: string;
    try {
      const result = await this.#options.gate.execute(
        { tool_id: target.toolId, risk_tier: "SILENT", params: target.params },
        this.#options.executor);
      const connector = isRecord(result.result) ? result.result : null;
      if (result.decision !== "ALLOW" || connector === null) {
        assessment = {
          severity: "warn",
          summary: `Proactive poll of ${target.toolId} was not allowed by the gate (${result.decision}).`,
        };
        print = fingerprint(`${key}\ngate:${result.decision}`);
      } else if (connector.mock === true) {
        // Live mode claimed but fixture returned: never brief as real.
        this.#logOnce(`${target.source}:mock_result`,
          `Guardko proactive: ${target.source} returned a mock-labelled ` +
            `result despite live mode; not briefed as real status.`);
        return false;
      } else if (connector.ok !== true) {
        const code = isRecord(connector.error) ? str(connector.error.code) : null;
        assessment = {
          severity: "warn",
          summary: `Proactive poll of ${target.toolId} failed (${code ?? "connector error"}); ${target.source} status unknown.`,
        };
        print = fingerprint(`${key}\nerror:${code ?? "unknown"}`);
      } else {
        ok = true;
        assessment = assess(target, connector.data);
        print = fingerprint(`${key}\n${canonical(connector.data)}`);
      }
    } catch {
      assessment = {
        severity: "warn",
        summary: `Proactive poll of ${target.toolId} failed unexpectedly; ${target.source} status unknown.`,
      };
      print = fingerprint(`${key}\nexception`);
    }
    const previous = this.#lastFingerprint.get(key);
    const changed = previous !== print;
    // Emit on change; first observation only when warn/critical (an
    // info baseline is history-only, no "all ok" brief spam on enable).
    const emitted = changed && (previous !== undefined || assessment.severity !== "info");
    this.#lastFingerprint.set(key, print);
    const entry: ProactiveHistoryEntry = {
      ts: new Date(this.#now()).toISOString(),
      source: target.source,
      tool_id: target.toolId,
      params: { ...target.params },
      ok,
      severity: assessment.severity,
      summary: assessment.summary.slice(0, MAX_SUMMARY_CHARS),
      fingerprint: print,
      emitted,
    };
    this.#history = [...this.#history, entry].slice(-this.#options.historyCap);
    this.#persistHistory();
    if (emitted) await this.#emit(target, entry);
    return emitted;
  }

  async #emit(target: PollTarget, entry: ProactiveHistoryEntry): Promise<void> {
    const event: EventContract = {
      source: `proactive:${target.source}`,
      severity: entry.severity,
      summary: entry.summary,
    };
    // ingestEvent briefs warn/critical and sets alert mood on critical;
    // an info change (e.g. recovery) still gets a catch-up brief entry.
    const brief = this.#options.state.ingestEvent(event);
    if (brief === null) {
      this.#options.state.addBriefEntry(entry.severity, entry.summary,
        `proactive:${target.source}`);
    }
    this.#options.bus.publish("event", event);
    this.#options.bus.publish("character", this.#options.state.characterState());
    if (entry.severity === "critical" && this.#options.onCriticalEvent) {
      await this.#options.onCriticalEvent(event).catch(() => undefined);
    }
  }

  #loadHistory(): void {
    try {
      const path = this.#options.historyPath;
      if (statSync(path).size > MAX_HISTORY_FILE_BYTES) {
        throw new Error("proactive history file too large");
      }
      const parsed: unknown = JSON.parse(readFileSync(path, "utf8"));
      if (!Array.isArray(parsed)) throw new Error("proactive history is not an array");
      this.#history = parsed
        .filter((e): e is ProactiveHistoryEntry =>
          isRecord(e) && typeof e.ts === "string" &&
          typeof e.tool_id === "string" && getTool(e.tool_id) !== undefined &&
          typeof e.fingerprint === "string" && typeof e.summary === "string" &&
          (e.severity === "info" || e.severity === "warn" || e.severity === "critical"))
        .slice(-this.#options.historyCap);
      // Restore dedupe state: unchanged status is not re-briefed
      // after a restart just because the process is new.
      for (const entry of this.#history) {
        const key = `${entry.tool_id}\n${canonical(entry.params ?? {})}`;
        this.#lastFingerprint.set(key, entry.fingerprint);
      }
    } catch { // missing/corrupt history: start empty, never crash
      this.#history = [];
    }
  }

  #persistHistory(): void {
    try {
      const path = this.#options.historyPath;
      mkdirSync(dirname(path), { recursive: true });
      const tmp = `${path}.tmp`;
      writeFileSync(tmp, JSON.stringify(this.#history), "utf8");
      renameSync(tmp, path);
      this.#persistError = null;
    } catch (error) {
      this.#persistError = error instanceof Error
        ? `proactive history persist failed: ${error.message}`
        : "proactive history persist failed";
      this.#logOnce("persist_error", `Guardko proactive: ${this.#persistError}`);
    }
  }
}
