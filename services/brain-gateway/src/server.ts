/**
 * Brain Gateway process entry (Phase 1.7).
 * Run: node services/brain-gateway/dist/server.js
 * Env: BRAIN_API_TOKEN (or BRAIN_GATEWAY_BEARER_SECRET), KELLA_APPROVAL_SECRET,
 *      PORT / BRAIN_GATEWAY_PORT, KELLA_AUDIT_LOG_PATH, BRAIN_STATE_PATH,
 *      BRAIN_HOST, product connector config (KELLA_API_URL/TOKEN,
 *      WP_PANEL_API_URL/TOKEN, MAILMON_API_URL/TOKEN) or
 *      GUARDKO_MOCK_CONNECTORS=1, GUARDKO_REQUIRE_LIVE_CONNECTORS=1
 *      (startup fails if any connector would run mock),
 *      GUARDKO_LLM_PROVIDER (gemini|claude|openai|groq|deepseek) +
 *      BYO key (GEMINI/ANTHROPIC/OPENAI/GROQ/DEEPSEEK_API_KEY) +
 *      GUARDKO_LLM_SMALL_MODEL/BIG_MODEL/TASK_BUDGET_TOKENS for the
 *      minimal-cost chat API router (cloud only, no local model), VPS_AGENT_TOKEN (dedicated daemon
 *      poll/result token; unset falls back to BRAIN_API_TOKEN by
 *      explicit choice — when set it must be distinct, see below),
 *      MOBILE_LINK_SECRET (unset = ephemeral per-process secret +
 *      warning, never another secret's value;
 *      GUARDKO_STRICT_PRODUCTION=1 fails startup instead),
 *      GUARDKO_TRUST_PROXY=1 (X-Forwarded-For first hop is the
 *      rate-limit IP; only behind a proxy that sets the header),
 *      KELLA_AUDIT_MAX_BYTES / KELLA_AUDIT_MAX_FILES (audit rotation),
 *      GUARDKO_PROACTIVE_CHECKS=1 (optional status polling of existing
 *      SILENT Kella/WP/mailmon tools via the gate; default OFF; Kella
 *      remains the detection source of truth) +
 *      GUARDKO_PROACTIVE_INTERVAL_MS (60000..86400000, default 300000),
 *      All four secrets must be pairwise distinct when set.
 *      VPS_COMMAND_WAIT_MS, GUARDKO_CORS_ORIGINS (extra exact CORS origins; Tauri + loopback always allowed), SUPABASE_URL + SUPABASE_SERVICE_ROLE_KEY
 *      (optional Postgres mirror for audit/brief/chat; local JSONL/JSON
 *      stays the default and audit remains fail-closed).
 *      Fails fast when
 *      secrets are missing/short
 *      or a connector is partially configured / non-https.
 */
import { dirname, join } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { CompositeAuditLog, FileAuditLog, type AuditLog } from "./auditLog.js";
import { connectorRegistryFromEnv } from "./connectors.js";
import { createBrainGateway, type BrainGateway } from "./httpServer.js";
import { KellaGate } from "./kellaGate.js";
import { BrainState } from "./state.js";
import { whatsappFromEnv } from "./whatsapp.js";
import { llmRouterFromEnv } from "./apiRouter.js";
import { validateConnectorBaseUrl } from "./connectorUrl.js";
import { VpsCommandBus } from "./vpsCommands.js";
import { PcCommandBus } from "./pcCommands.js";
import { createDefaultVpsBus } from "./vpsHttp.js";
import { EventBus } from "./eventBus.js";
import { supabaseFromEnv } from "./supabaseStore.js";
import { corsOriginsFromEnv } from "./cors.js";
import { loadDotEnv } from "./envFile.js";
import { assertDistinctSecrets, resolveMobileLinkSecret } from "./secrets.js";
import { strictEnvFlag } from "./envFlag.js";
import { ProactivePoller, proactiveConfigFromEnv } from "./proactive.js";
import { DailyDigest, digestConfigFromEnv } from "./dailyDigest.js";

export type EnvBrainGateway = BrainGateway & {
  /** Present only when Supabase is configured; resolves after hydration. */
  readonly supabaseHydration?: Promise<void>;
  /** Optional proactive status poller (default OFF; see proactive.ts). */
  readonly proactive: ProactivePoller;
};

function positiveIntEnv(env: NodeJS.ProcessEnv, name: string): number | undefined {
  const raw = env[name]?.trim();
  if (!raw) return undefined;
  const value = Number(raw);
  if (!Number.isInteger(value) || value < 1) {
    throw new Error(`${name} must be a positive integer`);
  }
  return value;
}

function nonNegativeIntEnv(env: NodeJS.ProcessEnv, name: string): number | undefined {
  const raw = env[name]?.trim();
  if (!raw) return undefined;
  const value = Number(raw);
  if (!Number.isInteger(value) || value < 0) {
    throw new Error(`${name} must be a non-negative integer`);
  }
  return value;
}

export function gatewayFromEnv(env: NodeJS.ProcessEnv = process.env): EnvBrainGateway {
  // Require-live WhatsApp checked first so a required live escalation
  // channel fails startup immediately on mock/missing config.
  const whatsapp = whatsappFromEnv(env);
  const llm = llmRouterFromEnv(env);
  const apiToken = env.BRAIN_API_TOKEN ?? env.BRAIN_GATEWAY_BEARER_SECRET ?? "";
  const approvalSecret = env.KELLA_APPROVAL_SECRET ?? "";
  if (apiToken.length < 16) {
    throw new Error("BRAIN_API_TOKEN is required (>=16 chars; use a 32-byte random value)");
  }
  if (approvalSecret.length < 16) {
    throw new Error("KELLA_APPROVAL_SECRET is required (>=16 chars; use openssl rand -hex 32)");
  }
  const vpsAgentToken = env.VPS_AGENT_TOKEN?.trim() || undefined;
  if (vpsAgentToken !== undefined &&
      (vpsAgentToken.length < 16 || /\s/.test(vpsAgentToken))) {
    throw new Error("VPS_AGENT_TOKEN must be at least 16 characters without whitespace");
  }
  // No default secret reuse: mobile link secret is configured or
  // ephemeral (strict production fails), never the approval/API secret.
  const mobileLink = resolveMobileLinkSecret(env);
  // Any pair of set secrets sharing a value fails startup.
  assertDistinctSecrets([
    { name: "BRAIN_API_TOKEN", value: apiToken },
    { name: "KELLA_APPROVAL_SECRET", value: approvalSecret },
    { name: "MOBILE_LINK_SECRET", value: env.MOBILE_LINK_SECRET },
    { name: "VPS_AGENT_TOKEN", value: vpsAgentToken },
  ]);
  const trustProxy = strictEnvFlag(env, "GUARDKO_TRUST_PROXY") === true;
  // Parsed (and validated) even when OFF so a typo fails fast.
  const proactiveConfig = proactiveConfigFromEnv(env);
  const auditMaxBytes = positiveIntEnv(env, "KELLA_AUDIT_MAX_BYTES");
  const auditMaxFiles = nonNegativeIntEnv(env, "KELLA_AUDIT_MAX_FILES");
  const fileAuditLog = new FileAuditLog(
    env.KELLA_AUDIT_LOG_PATH ?? "./data/kella-audit.jsonl",
    {
      ...(auditMaxBytes !== undefined ? { maxBytes: auditMaxBytes } : {}),
      ...(auditMaxFiles !== undefined ? { maxFiles: auditMaxFiles } : {}),
    });
  // Optional Supabase mirror: local JSONL stays first; the composite
  // rejects if either sink fails, so LOGGED/CONFIRMED fail closed.
  // Chain seeded from the file log so prev_hash continues on restart.
  const supabase = supabaseFromEnv(env);
  const auditLog: AuditLog = supabase
    ? new CompositeAuditLog([fileAuditLog, supabase],
        { chainSeed: fileAuditLog.lastHash })
    : fileAuditLog;
  const gate = new KellaGate({ secret: approvalSecret, auditLog });
  const state = new BrainState({
    ...(env.BRAIN_STATE_PATH ? { persistPath: env.BRAIN_STATE_PATH } : {}),
    ...(supabase ? { remote: supabase } : {}),
  });
  let vpsWaitMs: number | undefined;
  if (env.VPS_COMMAND_WAIT_MS !== undefined && env.VPS_COMMAND_WAIT_MS.trim() !== "") {
    vpsWaitMs = Number(env.VPS_COMMAND_WAIT_MS);
    if (!Number.isFinite(vpsWaitMs) || vpsWaitMs < 1_000 || vpsWaitMs > 55_000) {
      throw new Error("VPS_COMMAND_WAIT_MS must be within 1000..55000");
    }
  }
  // One shared bus: connector queues vps.* commands, daemon polls them.
  const bus = new EventBus();
  const vpsCommands: VpsCommandBus = createDefaultVpsBus({
    state, bus,
    publishCharacter: () => bus.publish("character", state.characterState()),
    appendAudit: (entry) => auditLog.append(entry),
  });
  const pcCommands = new PcCommandBus();
  const connectors = connectorRegistryFromEnv(env, {
    vpsQueue: vpsCommands, pcCommands,
    ...(vpsWaitMs !== undefined ? { vpsWaitMs } : {}),
  });
  const publicBaseUrl = env.GUARDKO_PUBLIC_BASE_URL
    ? validateConnectorBaseUrl("GUARDKO_PUBLIC_BASE_URL", env.GUARDKO_PUBLIC_BASE_URL)
    : undefined;
  if (!whatsapp.mock && !publicBaseUrl) {
    throw new Error(
      "GUARDKO_PUBLIC_BASE_URL is required for live WhatsApp escalation links");
  }
  const pwaDir = env.GUARDKO_PWA_DIR ??
    join(dirname(fileURLToPath(import.meta.url)), "../../../apps/mobile-pwa");
  let offlineAfter: number | undefined;
  if (env.DESKTOP_OFFLINE_AFTER_MS !== undefined &&
      env.DESKTOP_OFFLINE_AFTER_MS.trim() !== "") {
    offlineAfter = Number(env.DESKTOP_OFFLINE_AFTER_MS);
    if (!Number.isFinite(offlineAfter) || offlineAfter < 1_000) {
      throw new Error(
        "DESKTOP_OFFLINE_AFTER_MS must be a finite number >= 1000");
    }
  }
  let ackTimeout: number | undefined;
  if (env.ESCALATION_ACK_TIMEOUT_MS !== undefined &&
      env.ESCALATION_ACK_TIMEOUT_MS.trim() !== "") {
    ackTimeout = Number(env.ESCALATION_ACK_TIMEOUT_MS);
    if (!Number.isFinite(ackTimeout) || ackTimeout < 1_000 || ackTimeout >= 60_000) {
      throw new Error(
        "ESCALATION_ACK_TIMEOUT_MS must be a number >= 1000 and < 60000 " +
        "(initial pending confirm window is 60s)");
    }
  }
  const gateway = createBrainGateway({
    apiToken,
    gate,
    executor: connectors.executor,
    connectorModes: () => connectors.modeSummary(),
    cvStore: connectors.assistant.cv,
    profileStore: connectors.assistant.profile,
    state,
    bus,
    vpsCommands, pcCommands,
    ...(vpsAgentToken ? { vpsAgentToken } : {}),
    appendAudit: (entry) => auditLog.append(entry),
    readAudit: (limit) => fileAuditLog.readRecent(limit),
    whatsapp,
    llm,
    corsOrigins: corsOriginsFromEnv(env),
    mobileLinkSecret: mobileLink.secret,
    trustProxy,
    pwaDir,
    ...(publicBaseUrl ? { publicBaseUrl } : {}),
    ...(offlineAfter !== undefined
      ? { desktopOfflineAfterMs: offlineAfter } : {}),
    ...(ackTimeout !== undefined ? { ackTimeoutMs: ackTimeout } : {}),
  });
  // Optional proactive polling (Batch D): existing SILENT status tools
  // of live connectors only, through the gate; Kella detects, Guardko
  // briefs/alerts. Starts on listen(), stops on close(); OFF by default.
  const proactive = new ProactivePoller({
    ...proactiveConfig,
    gate,
    executor: connectors.executor,
    connectorModes: () => connectors.modeSummary(),
    state,
    bus,
    onCriticalEvent: (event) => gateway.escalation.onCriticalEvent(event, null),
  });
  const digest = new DailyDigest(digestConfigFromEnv(env), async () => {
    const result = await gate.execute(
      { tool_id: "assistant.daily_report", risk_tier: "SILENT",
        params: env.GUARDKO_JOB_KEYWORDS?.trim()
          ? { query: env.GUARDKO_JOB_KEYWORDS.trim() } : {} },
      connectors.executor);
    const data = (result as { result?: { data?: { report?: string } } })
      .result?.data;
    const report = data?.report ?? "Daily report unavailable";
    state.addBriefEntry("info", report.slice(0, 500), "daily-digest");
    bus.publish("character", state.characterState());
    return report;
  });
  const envGateway: EnvBrainGateway = {
    ...gateway,
    proactive,
    async listen(port: number, host?: string): Promise<number> {
      const bound = await gateway.listen(port, host);
      proactive.start(); digest.start();
      return bound;
    },
    async close(): Promise<void> {
      proactive.stop(); digest.stop();
      try {
        await gateway.close();
      } finally {
        // Release the audit file descriptor even if HTTP close fails.
        await auditLog.close?.();
      }
    },
  };
  if (supabase) {
    // Startup hydration from Postgres (unread brief + recent chat).
    // Read failure is surfaced, not fatal: local state still serves and
    // audit writes remain fail-closed on every action.
    const hydration = (async (): Promise<void> => {
      const [brief, chat] = await Promise.all([
        supabase.readBrief(), supabase.readChat(),
      ]);
      state.hydrateRemote({ brief, chat });
    })();
    hydration.catch((error: unknown) => {
      console.error("Supabase hydration failed:",
        error instanceof Error ? error.message : "unknown error");
    });
    return Object.assign(envGateway, { supabaseHydration: hydration });
  }
  return envGateway;
}

async function main(): Promise<void> {
  // .env (cwd, else repo root; $GUARDKO_ENV_FILE overrides the path)
  // fills in only variables the real environment does not already set.
  // Log path + count only, never values.
  const dotenv = loadDotEnv();
  if (dotenv.path !== null) {
    console.log(`Loaded ${dotenv.applied.length} var(s) from ${dotenv.path}`);
  }
  const gateway = gatewayFromEnv();
  await gateway.supabaseHydration?.catch(() => undefined);
  const port = Number(process.env.PORT ?? process.env.BRAIN_GATEWAY_PORT ?? "8787");
  const host = process.env.BRAIN_HOST ?? "127.0.0.1";
  const bound = await gateway.listen(port, host);
  console.log(`Guardko Brain Gateway listening on http://${host}:${bound} (phase 1.8)`);
  const shutdown = (signal: string): void => {
    console.log(`Received ${signal}, shutting down...`);
    void gateway.close().then(() => process.exit(0));
  };
  process.on("SIGINT", () => shutdown("SIGINT"));
  process.on("SIGTERM", () => shutdown("SIGTERM"));
}

const isMain =
  process.argv[1] !== undefined && import.meta.url === pathToFileURL(process.argv[1]).href;
if (isMain) {
  main().catch((error: unknown) => {
    console.error(error instanceof Error ? error.message : "failed to start Brain Gateway");
    process.exit(1);
  });
}
