/**
 * Brain Gateway process entry (Phase 1.5).
 * Run: node services/brain-gateway/dist/server.js
 * Env: BRAIN_API_TOKEN (or BRAIN_GATEWAY_BEARER_SECRET), KELLA_APPROVAL_SECRET,
 *      PORT / BRAIN_GATEWAY_PORT, KELLA_AUDIT_LOG_PATH, BRAIN_STATE_PATH,
 *      BRAIN_HOST, product connector config (KELLA_API_URL/TOKEN,
 *      WP_PANEL_API_URL/TOKEN, MAILMON_API_URL/TOKEN) or
 *      GUARDKO_MOCK_CONNECTORS=1, GUARDKO_REQUIRE_LIVE_CONNECTORS=1
 *      (startup fails if any connector would run mock). Fails fast when
 *      secrets are missing/short
 *      or a connector is partially configured / non-https.
 */
import { pathToFileURL } from "node:url";
import { FileAuditLog } from "./auditLog.js";
import { connectorRegistryFromEnv } from "./connectors.js";
import { createBrainGateway, type BrainGateway } from "./httpServer.js";
import { KellaGate } from "./kellaGate.js";
import { BrainState } from "./state.js";

export function gatewayFromEnv(env: NodeJS.ProcessEnv = process.env): BrainGateway {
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
  return createBrainGateway({
    apiToken,
    gate,
    executor: connectors.executor,
    state,
    readAudit: (limit) => auditLog.readRecent(limit),
  });
}

async function main(): Promise<void> {
  const gateway = gatewayFromEnv();
  const port = Number(process.env.PORT ?? process.env.BRAIN_GATEWAY_PORT ?? "8787");
  const host = process.env.BRAIN_HOST ?? "127.0.0.1";
  const bound = await gateway.listen(port, host);
  console.log(`Guardko Brain Gateway listening on http://${host}:${bound} (phase 1.5)`);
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
