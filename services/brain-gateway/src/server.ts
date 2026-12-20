/**
 * Brain Gateway process entry (Phase 1.7).
 * Run: node services/brain-gateway/dist/server.js
 * Env: BRAIN_API_TOKEN (or BRAIN_GATEWAY_BEARER_SECRET), KELLA_APPROVAL_SECRET,
 *      PORT / BRAIN_GATEWAY_PORT, KELLA_AUDIT_LOG_PATH, BRAIN_STATE_PATH,
 *      BRAIN_HOST, product connector config (KELLA_API_URL/TOKEN,
 *      WP_PANEL_API_URL/TOKEN, MAILMON_API_URL/TOKEN) or
 *      GUARDKO_MOCK_CONNECTORS=1, GUARDKO_REQUIRE_LIVE_CONNECTORS=1
 *      (startup fails if any connector would run mock), GEMINI_API_KEY /
 *      GEMINI_MODEL / GEMINI_ALLOW_PRIVATE_BASE / GUARDKO_REQUIRE_LLM
 *      for the chat LLM router.
 *      Fails fast when
 *      secrets are missing/short
 *      or a connector is partially configured / non-https.
 */
import { dirname, join } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { FileAuditLog } from "./auditLog.js";
import { connectorRegistryFromEnv } from "./connectors.js";
import { createBrainGateway, type BrainGateway } from "./httpServer.js";
import { KellaGate } from "./kellaGate.js";
import { BrainState } from "./state.js";
import { whatsappFromEnv } from "./whatsapp.js";
import { geminiLlmFromEnv } from "./llmGemini.js";
import { validateConnectorBaseUrl } from "./connectorUrl.js";

export function gatewayFromEnv(env: NodeJS.ProcessEnv = process.env): BrainGateway {
  // Require-live WhatsApp checked first so a required live escalation
  // channel fails startup immediately on mock/missing config.
  const whatsapp = whatsappFromEnv(env);
  const llm = geminiLlmFromEnv(env);
  const apiToken = env.BRAIN_API_TOKEN ?? env.BRAIN_GATEWAY_BEARER_SECRET ?? "";
  const approvalSecret = env.KELLA_APPROVAL_SECRET ?? "";
  if (apiToken.length < 16) {
    throw new Error("BRAIN_API_TOKEN is required (>=16 chars; use a 32-byte random value)");
  }
  if (approvalSecret.length < 16) {
    throw new Error("KELLA_APPROVAL_SECRET is required (>=16 chars; use openssl rand -hex 32)");
  }
  const auditLog = new FileAuditLog(env.KELLA_AUDIT_LOG_PATH ?? "./data/kella-audit.jsonl");
  const gate = new KellaGate({ secret: approvalSecret, auditLog });
  const state = new BrainState(
    env.BRAIN_STATE_PATH ? { persistPath: env.BRAIN_STATE_PATH } : {},
  );
  const connectors = connectorRegistryFromEnv(env);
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
  return createBrainGateway({
    apiToken,
    gate,
    executor: connectors.executor,
    state,
    readAudit: (limit) => auditLog.readRecent(limit),
    whatsapp,
    llm,
    mobileLinkSecret: env.MOBILE_LINK_SECRET ?? approvalSecret,
    pwaDir,
    ...(publicBaseUrl ? { publicBaseUrl } : {}),
    ...(offlineAfter !== undefined
      ? { desktopOfflineAfterMs: offlineAfter } : {}),
    ...(ackTimeout !== undefined ? { ackTimeoutMs: ackTimeout } : {}),
  });
}

async function main(): Promise<void> {
  const gateway = gatewayFromEnv();
  const port = Number(process.env.PORT ?? process.env.BRAIN_GATEWAY_PORT ?? "8787");
  const host = process.env.BRAIN_HOST ?? "127.0.0.1";
  const bound = await gateway.listen(port, host);
  console.log(`Guardko Brain Gateway listening on http://${host}:${bound} (phase 1.7)`);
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
