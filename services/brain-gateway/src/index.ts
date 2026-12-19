/**
 * Brain Gateway skeleton (Phase 1.1).
 * The HTTP/WebSocket API, event bus, and Kella Policy Gate arrive in
 * Phases 1.2-1.3. This entry point only proves monorepo wiring to the
 * shared contracts; it starts no server and executes no tools.
 */
import { V1_TOOLS } from "@guardko/contracts";

export const BRAIN_GATEWAY_SKELETON = Object.freeze({
  phase: "1.1",
  status: "skeleton",
  toolCount: V1_TOOLS.length,
});
