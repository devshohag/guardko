/**
 * V1 product connectors (ROADMAP Phase 1.5): adapter HTTP clients for the
 * 9 product tools (Kella / WP Manage Panel / Email Monitor) plus a VPS
 * command bus. This registry is only ever invoked as the executor inside
 * KellaGate.execute(), so every tool routes through the Policy Gate before
 * any external API call (DENY / NEEDS_APPROVAL never reach fetch).
 *
 * Real product API shapes are not known yet, so endpoint paths below are a
 * documented adapter contract (see README "Product connectors") to adjust
 * when the real APIs land. Mock mode (GUARDKO_MOCK_CONNECTORS=1, or a
 * connector with no config while the flag is unset) returns deterministic
 * fixtures labelled mock:true and works fully offline. Explicit
 * GUARDKO_MOCK_CONNECTORS=0 is production mode: an unconfigured connector
 * fails closed with CONNECTOR_NOT_CONFIGURED, never mock data.
 */
import { randomUUID } from "node:crypto";
import {
  CONNECTOR_MODES, getTool,
  type ActionContract, type ConnectorMode, type ConnectorModeSummary,
  type ToolSource,
} from "@guardko/contracts";
import { ConnectorHttpClient, type FetchImpl } from "./httpClient.js";
import { validateConnectorBaseUrl } from "./connectorUrl.js";
import { strictEnvFlag } from "./envFlag.js";

export {
  isPrivateOrNonPublicHost,
  validateConnectorBaseUrl,
} from "./connectorUrl.js";
import type { ToolExecutor } from "./kellaGate.js";
import {
  isVpsCommandBus, RESTART_TOOL_ID,
  type VpsCommandQueue, type VpsQueuedCommand,
} from "./vpsCommands.js";
import { vpsServiceDenial } from "./vpsAllowlist.js";
import { PersonalAssistant, personalAssistantFromEnv } from "./personalAssistant.js";
import { PcCommandBus, classifyPcOutcome, validatePcParams } from "./pcCommands.js";

export type { VpsCommandQueue, VpsQueuedCommand } from "./vpsCommands.js";

export interface ConnectorResult {
  readonly ok: boolean;
  readonly tool_id: string;
  readonly source: ToolSource | "unknown";
  readonly mock: boolean;
  readonly data?: unknown;
  readonly error?: {
    readonly code: string;
    readonly message: string;
    readonly status: number | null;
    readonly retryable: boolean;
  };
  readonly attempts?: number;
}

export interface ProductConnectorConfig {
  readonly baseUrl: string;
  readonly token: string;
}

export interface ConnectorRegistryOptions {
  readonly kella?: ProductConnectorConfig;
  readonly wp?: ProductConnectorConfig;
  readonly mailmon?: ProductConnectorConfig;
  /** Force mock fixtures for every product connector. */
  readonly mockAll?: boolean;
  /**
   * Production mode (GUARDKO_MOCK_CONNECTORS=0): unconfigured product
   * connectors return CONNECTOR_NOT_CONFIGURED instead of mock fixtures.
   * Unset flag keeps the labelled-mock dev fallback.
   */
  readonly failClosedUnconfigured?: boolean;
  /**
   * Fail construction when any product connector is unconfigured (would
   * run labelled mock) or mockAll is set. Production guard against a
   * silently-mocked deployment (GUARDKO_REQUIRE_LIVE_CONNECTORS=1).
   */
  readonly requireLiveConnectors?: boolean;
  readonly fetchImpl?: FetchImpl;
  readonly timeoutMs?: number;
  readonly maxRetries?: number;
  readonly maxResponseBytes?: number;
  readonly baseBackoffMs?: number;
  readonly maxBackoffMs?: number;
  readonly sleep?: (ms: number) => Promise<void>;
  readonly random?: () => number;
  readonly newIdempotencyKey?: () => string;
  readonly now?: () => Date;
  /** Without a queue, vps.* returns structured vps_daemon_not_connected. */
  readonly vpsQueue?: VpsCommandQueue;
  /** How long a vps.* caller waits for the daemon result (default 20s;
   *  restart waits up to 50s, inside the 60s approval-token window). */
  readonly vpsWaitMs?: number;
  /** Phase 2 personal assistant (mail/jobs/report). */
  readonly personalAssistant?: PersonalAssistant;
  /** Step 4 PC/browser command bus (shared with HTTP poll routes). */
  readonly pcCommands?: PcCommandBus;
}

type ProductSource = "kella" | "wp" | "mailmon";

interface EndpointSpec {
  readonly method: "GET" | "POST";
  readonly path: (params: Readonly<Record<string, unknown>>) => string;
  readonly body?: (params: Readonly<Record<string, unknown>>) => Record<string, unknown>;
}

const enc = (value: unknown): string => encodeURIComponent(String(value ?? ""));

/** Adapter contract — adjust paths here when real product APIs are known. */
export const CONNECTOR_ENDPOINTS: Readonly<Record<string, EndpointSpec>> = Object.freeze({
  "kella.get_active_threats": { method: "GET", path: () => "/threats/active" },
  "kella.audit_log_summary": { method: "GET", path: () => "/audit/summary" },
  "kella.block_ip": {
    method: "POST", path: () => "/block-ip", body: (p) => ({ ip: p.ip }),
  },
  "wp.site_health_check": {
    method: "GET", path: (p) => `/sites/${enc(p.site_id)}/health`,
  },
  "wp.clear_cache": {
    method: "POST", path: (p) => `/sites/${enc(p.site_id)}/clear-cache`, body: () => ({}),
  },
  "wp.backup_or_update_site": {
    method: "POST",
    path: (p) => `/sites/${enc(p.site_id)}/backup-or-update`,
    body: (p) => ({ operation: p.operation }),
  },
  "mailmon.check_blacklist_dns": {
    method: "GET", path: (p) => `/blacklist-dns?domain=${enc(p.domain)}`,
  },
  "mailmon.mail_queue_status": { method: "GET", path: () => "/mail-queue/status" },
  "mailmon.pause_sending": {
    method: "POST", path: () => "/pause-sending", body: (p) => ({ domain: p.domain }),
  },
});

/** Deterministic offline fixtures, always labelled mock:true.
 *  checked:false + warning: an LLM must never read these zeros as
 *  "all clear / safe / healthy" (Mouse live test). */
export function mockFixture(action: ActionContract): Record<string, unknown> {
  const p = action.params;
  const nc = { checked: false, configured: false,
    warning: "MOCK DATA: connector not configured, nothing was checked. Do NOT report clear/safe/healthy." };
  switch (action.tool_id) {
    case "kella.get_active_threats":
      return { ...nc, threats: null, count: null };
    case "kella.audit_log_summary":
      return { ...nc, events_24h: null, blocked_24h: null, last_event_at: null };
    case "kella.block_ip":
      return { ...nc, blocked: false, ip: p.ip };
    case "wp.site_health_check":
      return { ...nc, site_id: p.site_id, status: "unknown", checks: null };
    case "wp.clear_cache":
      return { ...nc, site_id: p.site_id, cache_cleared: false };
    case "wp.backup_or_update_site":
      return { ...nc, site_id: p.site_id, operation: p.operation, accepted: false };
    case "mailmon.check_blacklist_dns":
      return { ...nc, domain: p.domain, blacklisted: null, spf: null, dkim: null, dmarc: null };
    case "mailmon.mail_queue_status":
      return { ...nc, queued: null, deferred: null, oldest_seconds: null };
    case "mailmon.pause_sending":
      return { ...nc, domain: p.domain, sending_paused: false };
    case "vps.metrics":
      return { ...nc, cpu_percent: null, ram_percent: null, disk_percent: null };
    case "vps.tail_service_logs":
      return { ...nc, service: p.service, lines: null };
    case "vps.restart_allowlisted_service":
      return { ...nc, service: p.service, restarted: false };
    default:
      return {};
  }
}

/**
 * Aggregate per-connector modes for client status honesty. Unknown or
 * missing values count as not_configured (never assume live). Any
 * not_configured/not_connected wins over mock (setup needed first);
 * otherwise any mock makes the aggregate mock; "live" requires every
 * connector live, with VPS polling as its live mode.
 */
export function connectorModeSummary(
  modes: Readonly<Record<string, string>> | null | undefined,
): ConnectorModeSummary {
  const mode = (key: string): ConnectorMode => {
    const value = modes?.[key];
    return typeof value === "string" &&
        CONNECTOR_MODES.includes(value as ConnectorMode)
      ? value as ConnectorMode
      : "not_configured";
  };
  const summary = {
    kella: mode("kella"), wp: mode("wp"),
    mailmon: mode("mailmon"), vps: mode("vps"),
  };
  const values = Object.values(summary);
  const aggregate = values.some(
      (v) => v === "not_configured" || v === "not_connected")
    ? "not_configured" as const
    : values.some((v) => v === "mock")
      ? "mock" as const
      : "live" as const;
  return { ...summary, aggregate };
}

export class ConnectorRegistry {
  readonly #clients: Partial<Record<ProductSource, ConnectorHttpClient>>;
  readonly #mockAll: boolean;
  readonly #failClosedUnconfigured: boolean;
  readonly #newIdempotencyKey: () => string;
  readonly #now: () => Date;
  readonly #vpsQueue: VpsCommandQueue | undefined;
  readonly #assistant: PersonalAssistant;
  readonly #pc: PcCommandBus;
  readonly #vpsWaitMs: number;

  constructor(options: ConnectorRegistryOptions = {}) {
    this.#mockAll = options.mockAll ?? false;
    this.#failClosedUnconfigured = options.failClosedUnconfigured ?? false;
    if (this.#mockAll && this.#failClosedUnconfigured) {
      throw new Error(
        "mockAll conflicts with failClosedUnconfigured " +
          "(GUARDKO_MOCK_CONNECTORS cannot be both 1 and 0)");
    }
    this.#newIdempotencyKey = options.newIdempotencyKey ?? (() => randomUUID());
    this.#now = options.now ?? (() => new Date());
    this.#vpsQueue = options.vpsQueue;
    this.#assistant = options.personalAssistant ?? new PersonalAssistant({
      mockAll: this.#mockAll, failClosedUnconfigured: this.#failClosedUnconfigured,
    });
    this.#assistant.setSecuritySummary(async () => {
      const r = await this.execute({ tool_id: "kella.get_active_threats",
        risk_tier: "SILENT", params: {} });
      return { mock: r.mock, data: r.ok ? r.data : { error: r.error?.code } };
    });
    this.#pc = options.pcCommands ?? new PcCommandBus();
    this.#vpsWaitMs = options.vpsWaitMs ?? 20_000;
    if (!Number.isFinite(this.#vpsWaitMs) || this.#vpsWaitMs < 1 || this.#vpsWaitMs > 55_000) {
      throw new Error("vpsWaitMs must be finite within 1..55000");
    }
    this.#clients = {};
    const configs: Record<ProductSource, ProductConnectorConfig | undefined> = {
      kella: options.kella, wp: options.wp, mailmon: options.mailmon,
    };
    for (const source of Object.keys(configs) as ProductSource[]) {
      const config = configs[source];
      if (!config) continue; // unconfigured -> mock (dev) or fail-closed (=0)
      if (!config.token || config.token.length < 16 || /\s/.test(config.token)) {
        throw new Error(
          `${source} connector token must be at least 16 characters without whitespace`);
      }
      this.#clients[source] = new ConnectorHttpClient({
        baseUrl: validateConnectorBaseUrl(`${source} connector base URL`, config.baseUrl),
        token: config.token,
        ...(options.fetchImpl ? { fetchImpl: options.fetchImpl } : {}),
        ...(options.timeoutMs !== undefined ? { timeoutMs: options.timeoutMs } : {}),
        ...(options.maxRetries !== undefined ? { maxRetries: options.maxRetries } : {}),
        ...(options.maxResponseBytes !== undefined
          ? { maxResponseBytes: options.maxResponseBytes } : {}),
        ...(options.baseBackoffMs !== undefined ? { baseBackoffMs: options.baseBackoffMs } : {}),
        ...(options.maxBackoffMs !== undefined ? { maxBackoffMs: options.maxBackoffMs } : {}),
        ...(options.sleep ? { sleep: options.sleep } : {}),
        ...(options.random ? { random: options.random } : {}),
      });
    }
    if (options.requireLiveConnectors) {
      if (this.#mockAll) {
        throw new Error(
          "GUARDKO_REQUIRE_LIVE_CONNECTORS=1 conflicts with mock connectors " +
            "(GUARDKO_MOCK_CONNECTORS/mockAll): disable mock mode for live deployment");
      }
      const missing = (Object.keys(configs) as ProductSource[])
        .filter((source) => !this.#clients[source]);
      if (missing.length > 0) {
        throw new Error(
          `GUARDKO_REQUIRE_LIVE_CONNECTORS=1 but connector(s) unconfigured ` +
            `(would run mock): ${missing.join(", ")} — set their ` +
            `*_API_URL/*_API_TOKEN env pairs or unset the flag`);
      }
    }
  }

  /** Per-source mode, never includes URLs with credentials or tokens. */
  describe(): Record<string, string> {
    const mode = (source: ProductSource): string =>
      this.#clients[source] && !this.#mockAll ? "live"
        : this.#mockAll ? "mock"
        : this.#failClosedUnconfigured ? "not_configured" : "mock";
    return {
      kella: mode("kella"),
      wp: mode("wp"),
      mailmon: mode("mailmon"),
      vps: this.#mockAll ? "mock" : this.#vpsQueue ? "polling" : "not_connected",
      pc: this.#pc.desktopSeenRecently ? "live" : "not_connected", // local desktop is real even when product connectors mock
      ...this.#assistant.describe(),
    };
  }

  get assistant(): PersonalAssistant { return this.#assistant; }
  /** Mode summary for character state / client status honesty. */
  modeSummary(): ConnectorModeSummary {
    return connectorModeSummary(this.describe());
  }

  /** ToolExecutor for KellaGate.execute — gate decides ALLOW before this runs. */
  readonly executor: ToolExecutor<ConnectorResult> = async (action) => this.execute(action);

  async execute(action: ActionContract): Promise<ConnectorResult> {
    const tool = getTool(action.tool_id);
    if (!tool) {
      return this.#error(action, "unknown", false, "unknown_tool",
        `unknown tool ${action.tool_id}`, null, false);
    }
    if (tool.source === "vps") return this.#executeVps(action);
    if (tool.source === "pc") return this.#executePc(action);
    if (tool.source === "mail" || tool.source === "jobs" || tool.source === "assistant") {
      const r = await this.#assistant.execute(action);
      return r.ok
        ? { ok: true, tool_id: action.tool_id, source: tool.source, mock: r.mock, data: r.data }
        : this.#error(action, tool.source, r.mock, r.error?.code ?? "assistant_error",
            r.error?.message ?? "assistant tool failed", null, false);
    }
    const source = tool.source as ProductSource;
    const client = this.#clients[source];
    if (this.#mockAll) {
      return {
        ok: true, tool_id: action.tool_id, source, mock: true,
        data: mockFixture(action),
      };
    }
    if (!client) {
      if (this.#failClosedUnconfigured) {
        return this.#error(action, source, false, "CONNECTOR_NOT_CONFIGURED",
          `${source} connector is not configured and mock connectors are ` +
            `disabled (GUARDKO_MOCK_CONNECTORS=0): set its *_API_URL/` +
            `*_API_TOKEN env pair, or set GUARDKO_MOCK_CONNECTORS=1 for ` +
            `labelled offline fixtures`,
          null, false);
      }
      return {
        ok: true, tool_id: action.tool_id, source, mock: true,
        data: mockFixture(action),
      };
    }
    const endpoint = CONNECTOR_ENDPOINTS[action.tool_id];
    if (!endpoint) {
      return this.#error(action, source, false, "no_endpoint",
        `no connector endpoint mapped for ${action.tool_id}`, null, false);
    }
    const isWrite = endpoint.method === "POST";
    const result = await client.request({
      method: endpoint.method,
      path: endpoint.path(action.params),
      ...(endpoint.body ? { body: endpoint.body(action.params) } : {}),
      // Reads retry on 429/5xx/network; writes never auto-retry.
      idempotent: !isWrite,
      ...(isWrite ? { idempotencyKey: this.#newIdempotencyKey() } : {}),
      toolId: action.tool_id,
    });
    if (result.ok) {
      return {
        ok: true, tool_id: action.tool_id, source, mock: false,
        data: result.data, attempts: result.attempts,
      };
    }
    return {
      ...this.#error(action, source, false, result.code, result.message,
        result.status, result.retryable),
      attempts: result.attempts,
    };
  }

  async #executePc(action: ActionContract): Promise<ConnectorResult> {
    const invalid = validatePcParams(action.tool_id, action.params as Record<string, unknown>);
    if (invalid) return this.#error(action, "pc", false, "pc_action_blocked", invalid, null, false);
    // PC is the user's local desktop: product-connector mock mode must
    // never fake it (Mouse: Full PC Downloads said "mock mode").
    if (!this.#pc.desktopSeenRecently) {
      return this.#error(action, "pc", false, "desktop_not_connected",
        "Guardko desktop is not polling; open the desktop app (isolated browser is default, full PC needs opt-in in settings)", null, true);
    }
    const outcome = await this.#pc.enqueueAndWait(action.tool_id, action.params as Record<string, unknown>);
    if (outcome.kind !== "result") {
      return this.#error(action, "pc", false, outcome.kind,
        outcome.kind === "timeout" ? "desktop did not finish the PC action in time; check the PC before retrying" : "PC command queue full",
        null, true);
    }
    const kind = classifyPcOutcome(outcome.result);
    return outcome.result.ok
      ? { ok: true, tool_id: action.tool_id, source: "pc", mock: false,
          data: { ...(outcome.result.output as Record<string, unknown> ?? {}), outcome: kind } }
      : { ...this.#error(action, "pc", false, "pc_action_failed", outcome.result.error ?? "PC action failed", null, false),
          data: { outcome: kind } };
  }

  async #executeVps(action: ActionContract): Promise<ConnectorResult> {
    // Defense in depth if the registry is ever called without the gate:
    // non-allowlisted services never reach mock fixtures or the queue.
    // (Through the gate this is an instant audited DENY before here.)
    const denial = vpsServiceDenial(action.tool_id, action.params);
    if (denial) {
      return this.#error(action, "vps", false, "vps_service_not_allowlisted",
        denial, null, false);
    }
    if (this.#mockAll) {
      return {
        ok: true, tool_id: action.tool_id, source: "vps", mock: true,
        data: mockFixture(action),
      };
    }
    if (!this.#vpsQueue) {
      // No command bus wired: fail structured, never fake success.
      return this.#error(action, "vps", false, "vps_daemon_not_connected",
        "VPS daemon command bus is not wired (outbound-only daemon polls " +
          "the Brain; production server wiring provides the bus)",
        null, false);
    }
    if (!isVpsCommandBus(this.#vpsQueue)) {
      // Legacy enqueue-only transport: queued, result unknown.
      const now = this.#now();
      const command: VpsQueuedCommand = {
        command_id: this.#newIdempotencyKey(),
        tool_id: action.tool_id,
        params: { ...action.params },
        queued_at: now.toISOString(),
        expires_at: new Date(now.getTime() + 60_000).toISOString(),
      };
      await this.#vpsQueue.enqueue(command);
      return {
        ok: true, tool_id: action.tool_id, source: "vps", mock: false,
        data: { queued: true, command_id: command.command_id, queued_at: command.queued_at },
      };
    }
    // Real bus: queue + wait for the daemon to poll, execute, and post
    // the result back. The signed approval token travels ONLY inside a
    // restart command so the daemon can verify it before restarting;
    // the gate has already verified + consumed it here.
    const isRestart = action.tool_id === RESTART_TOOL_ID;
    const outcome = await this.#vpsQueue.enqueueAndWait(
      {
        tool_id: action.tool_id,
        params: action.params,
        ...(isRestart && action.approval_token
          ? { approval_token: action.approval_token } : {}),
      },
      isRestart && this.#vpsWaitMs === 20_000 ? 50_000 : this.#vpsWaitMs,
    );
    if (outcome.kind === "queue_full") {
      return this.#error(action, "vps", false, "vps_queue_full",
        "VPS command queue is full; daemon may be offline", null, true);
    }
    if (outcome.kind === "waiter_limit") {
      return this.#error(action, "vps", false, "vps_waiter_limit",
        "too many callers already waiting on VPS commands; retry shortly", null, true);
    }
    if (outcome.kind === "timeout") {
      return this.#error(action, "vps", false, "vps_daemon_timeout",
        `VPS daemon did not return a result in time (command ${outcome.command.command_id}); ` +
          "it may be offline — the command expires within 60s; before " +
          "re-confirming a restart, check the catch-up brief/audit: a " +
          "claimed command may still report its result in the grace " +
          "window, and re-confirming could restart twice",
        null, true);
    }
    const { result, command } = outcome;
    if (!result.ok) {
      return this.#error(action, "vps", false, "vps_command_failed",
        result.error ?? "VPS daemon reported failure", null, false);
    }
    return {
      ok: true, tool_id: action.tool_id, source: "vps", mock: false,
      data: {
        command_id: command.command_id,
        completed_at: result.completed_at,
        output: result.output ?? null,
      },
    };
  }

  #error(
    action: ActionContract, source: ToolSource | "unknown", mock: boolean,
    code: string, message: string, status: number | null, retryable: boolean,
  ): ConnectorResult {
    return {
      ok: false, tool_id: action.tool_id, source, mock,
      error: { code, message, status, retryable },
    };
  }
}

const ENV_KEYS: Record<ProductSource, { url: string[]; token: string[] }> = {
  kella: { url: ["KELLA_API_URL", "KELLA_API_BASE_URL"], token: ["KELLA_API_TOKEN", "KELLA_API_KEY"] },
  wp: { url: ["WP_PANEL_API_URL", "WP_PANEL_API_BASE_URL"], token: ["WP_PANEL_API_TOKEN", "WP_PANEL_API_KEY"] },
  mailmon: { url: ["MAILMON_API_URL", "MAILMON_API_BASE_URL"], token: ["MAILMON_API_TOKEN", "MAILMON_API_KEY"] },
};

function firstEnv(env: NodeJS.ProcessEnv, keys: string[]): string {
  for (const key of keys) {
    const value = env[key]?.trim();
    if (value) return value;
  }
  return "";
}

/**
 * Build a registry from env. Missing config per connector -> labelled mock
 * while GUARDKO_MOCK_CONNECTORS is unset; partial config (URL without
 * token or vice versa) fails fast, as does a non-https non-loopback URL.
 * GUARDKO_MOCK_CONNECTORS=1 forces mock; =0 is production mode and an
 * unconfigured connector fails closed at call time with
 * CONNECTOR_NOT_CONFIGURED (never mock:true).
 * GUARDKO_REQUIRE_LIVE_CONNECTORS=1 is stricter: startup fails when any
 * connector is unconfigured or mock mode is on.
 */
export function connectorRegistryFromEnv(
  env: NodeJS.ProcessEnv = process.env,
  overrides: ConnectorRegistryOptions = {},
): ConnectorRegistry {
  const options: { -readonly [K in keyof ConnectorRegistryOptions]: ConnectorRegistryOptions[K] } =
    { ...overrides };
  const mockFlag = strictEnvFlag(env, "GUARDKO_MOCK_CONNECTORS");
  if (mockFlag !== undefined && options.mockAll === undefined) options.mockAll = mockFlag;
  if (mockFlag === false && options.failClosedUnconfigured === undefined &&
      options.mockAll !== true) {
    options.failClosedUnconfigured = true;
  }
  const requireLive = strictEnvFlag(env, "GUARDKO_REQUIRE_LIVE_CONNECTORS");
  if (requireLive !== undefined && options.requireLiveConnectors === undefined) {
    options.requireLiveConnectors = requireLive;
  }
  for (const source of Object.keys(ENV_KEYS) as ProductSource[]) {
    if (options[source]) continue;
    const url = firstEnv(env, ENV_KEYS[source].url);
    const token = firstEnv(env, ENV_KEYS[source].token);
    if (!url && !token) continue;
    if (!url || !token) {
      throw new Error(
        `${source} connector is partially configured: set both ` +
          `${ENV_KEYS[source].url[0]} and ${ENV_KEYS[source].token[0]}, or neither (mock)`,
      );
    }
    options[source] = { baseUrl: url, token };
  }
  if (!options.personalAssistant) {
    options.personalAssistant = personalAssistantFromEnv(env, {
      mockAll: options.mockAll ?? false,
      failClosedUnconfigured: options.failClosedUnconfigured ?? false,
    });
  }
  return new ConnectorRegistry(options);
}
