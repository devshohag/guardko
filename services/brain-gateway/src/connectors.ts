/**
 * V1 product connectors (ROADMAP Phase 1.5): adapter HTTP clients for the
 * 9 product tools (Kella / WP Manage Panel / Email Monitor) plus a VPS
 * dispatch stub. This registry is only ever invoked as the executor inside
 * KellaGate.execute(), so every tool routes through the Policy Gate before
 * any external API call (DENY / NEEDS_APPROVAL never reach fetch).
 *
 * Real product API shapes are not known yet, so endpoint paths below are a
 * documented adapter contract (see README "Product connectors") to adjust
 * when the real APIs land. Mock mode (GUARDKO_MOCK_CONNECTORS=1, or a
 * connector with no config) returns deterministic fixtures labelled
 * mock:true and works fully offline.
 */
import { randomUUID } from "node:crypto";
import { getTool, type ActionContract, type ToolSource } from "@guardko/contracts";
import { ConnectorHttpClient, type FetchImpl } from "./httpClient.js";
import { validateConnectorBaseUrl } from "./connectorUrl.js";

export { validateConnectorBaseUrl } from "./connectorUrl.js";
import type { ToolExecutor } from "./kellaGate.js";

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

/** Queued VPS command for the outbound-only daemon to poll (future phase). */
export interface VpsQueuedCommand {
  readonly command_id: string;
  readonly tool_id: string;
  readonly params: Readonly<Record<string, unknown>>;
  readonly queued_at: string;
}
export interface VpsCommandQueue {
  enqueue(command: VpsQueuedCommand): void | Promise<void>;
}

export interface ConnectorRegistryOptions {
  readonly kella?: ProductConnectorConfig;
  readonly wp?: ProductConnectorConfig;
  readonly mailmon?: ProductConnectorConfig;
  /** Force mock fixtures for every product connector. */
  readonly mockAll?: boolean;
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

/** Deterministic offline fixtures, always labelled mock:true. */
export function mockFixture(action: ActionContract): Record<string, unknown> {
  const p = action.params;
  switch (action.tool_id) {
    case "kella.get_active_threats":
      return { threats: [], count: 0 };
    case "kella.audit_log_summary":
      return { events_24h: 0, blocked_24h: 0, last_event_at: null };
    case "kella.block_ip":
      return { blocked: true, ip: p.ip };
    case "wp.site_health_check":
      return { site_id: p.site_id, status: "healthy", checks: { http: "ok", ssl: "ok" } };
    case "wp.clear_cache":
      return { site_id: p.site_id, cache_cleared: true };
    case "wp.backup_or_update_site":
      return { site_id: p.site_id, operation: p.operation, accepted: true };
    case "mailmon.check_blacklist_dns":
      return { domain: p.domain, blacklisted: false, spf: "ok", dkim: "ok", dmarc: "ok" };
    case "mailmon.mail_queue_status":
      return { queued: 0, deferred: 0, oldest_seconds: 0 };
    case "mailmon.pause_sending":
      return { domain: p.domain, sending_paused: true };
    case "vps.metrics":
      return { cpu_percent: 0, ram_percent: 0, disk_percent: 0 };
    case "vps.tail_service_logs":
      return { service: p.service, lines: [] };
    case "vps.restart_allowlisted_service":
      return { service: p.service, restarted: true };
    default:
      return {};
  }
}

export class ConnectorRegistry {
  readonly #clients: Partial<Record<ProductSource, ConnectorHttpClient>>;
  readonly #mockAll: boolean;
  readonly #newIdempotencyKey: () => string;
  readonly #now: () => Date;
  readonly #vpsQueue: VpsCommandQueue | undefined;

  constructor(options: ConnectorRegistryOptions = {}) {
    this.#mockAll = options.mockAll ?? false;
    this.#newIdempotencyKey = options.newIdempotencyKey ?? (() => randomUUID());
    this.#now = options.now ?? (() => new Date());
    this.#vpsQueue = options.vpsQueue;
    this.#clients = {};
    const configs: Record<ProductSource, ProductConnectorConfig | undefined> = {
      kella: options.kella, wp: options.wp, mailmon: options.mailmon,
    };
    for (const source of Object.keys(configs) as ProductSource[]) {
      const config = configs[source];
      if (!config) continue; // unconfigured -> labelled mock for that source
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
      this.#mockAll || !this.#clients[source] ? "mock" : "live";
    return {
      kella: mode("kella"),
      wp: mode("wp"),
      mailmon: mode("mailmon"),
      vps: this.#mockAll ? "mock" : this.#vpsQueue ? "queued" : "not_connected",
    };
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
    const source = tool.source as ProductSource;
    const client = this.#clients[source];
    if (this.#mockAll || !client) {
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

  async #executeVps(action: ActionContract): Promise<ConnectorResult> {
    if (this.#mockAll) {
      return {
        ok: true, tool_id: action.tool_id, source: "vps", mock: true,
        data: mockFixture(action),
      };
    }
    if (!this.#vpsQueue) {
      // Daemon is outbound-only (spec section 1): brain cannot call into it.
      // Until a daemon poll/queue transport exists, fail structured — never
      // pretend the action ran. Note a CONFIRMED restart approval is already
      // consumed by the gate at this point; re-approve once connected.
      return this.#error(action, "vps", false, "vps_daemon_not_connected",
        "VPS daemon dispatch is not connected yet (outbound-only daemon; " +
          "queued-command transport is a later phase)",
        null, false);
    }
    const command: VpsQueuedCommand = {
      command_id: this.#newIdempotencyKey(),
      tool_id: action.tool_id,
      params: { ...action.params },
      queued_at: this.#now().toISOString(),
    };
    await this.#vpsQueue.enqueue(command);
    return {
      ok: true, tool_id: action.tool_id, source: "vps", mock: false,
      data: { queued: true, command_id: command.command_id, queued_at: command.queued_at },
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
 * Strict boolean env flag: 1/true -> true, 0/false -> false, unset/empty
 * -> undefined. A typo ("yes", "on", "2") fails fast instead of silently
 * running the opposite mode from what the operator believed.
 */
function strictEnvFlag(env: NodeJS.ProcessEnv, name: string): boolean | undefined {
  const value = env[name]?.trim().toLowerCase();
  if (!value) return undefined;
  if (value === "1" || value === "true") return true;
  if (value === "0" || value === "false") return false;
  throw new Error(`${name} must be 1/true/0/false or unset, got ${JSON.stringify(value)}`);
}

/**
 * Build a registry from env. Missing config per connector -> labelled mock;
 * partial config (URL without token or vice versa) fails fast, as does a
 * non-https non-loopback URL. GUARDKO_MOCK_CONNECTORS=1 forces mock.
 * GUARDKO_REQUIRE_LIVE_CONNECTORS=1 fails startup when any connector is
 * unconfigured (would mock) or mock mode is on.
 */
export function connectorRegistryFromEnv(
  env: NodeJS.ProcessEnv = process.env,
  overrides: ConnectorRegistryOptions = {},
): ConnectorRegistry {
  const options: { -readonly [K in keyof ConnectorRegistryOptions]: ConnectorRegistryOptions[K] } =
    { ...overrides };
  const mockFlag = strictEnvFlag(env, "GUARDKO_MOCK_CONNECTORS");
  if (mockFlag !== undefined && options.mockAll === undefined) options.mockAll = mockFlag;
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
  return new ConnectorRegistry(options);
}
