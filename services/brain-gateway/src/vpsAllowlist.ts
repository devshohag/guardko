/**
 * Brain-side VPS service allowlist (audit polish; mirrors the hardcoded
 * daemon allowlist in apps/vps-agent/allowlist.go, ROADMAP Phase 1.4).
 *
 * Defense in depth: the daemon still re-checks before any systemctl /
 * journalctl argv, but the Brain now rejects a non-allowlisted service
 * instantly at the Kella gate — before a pending approval is created,
 * before a command is queued, and before any caller waits on the
 * daemon — with a DENY audit entry. Keep this list in sync with the Go
 * daemon; both are exactly these 7 services.
 */
export const VPS_SERVICE_ALLOWLIST: readonly string[] = Object.freeze([
  "nginx",
  "postfix",
  "dovecot",
  "docker",
  "mysql",
  "mariadb",
  "php8.3-fpm",
]);

const ALLOWLIST_SET: ReadonlySet<string> = new Set(VPS_SERVICE_ALLOWLIST);

/** Tools whose `service` param must be on the allowlist. */
export const VPS_SERVICE_TOOLS: ReadonlySet<string> = new Set([
  "vps.tail_service_logs",
  "vps.restart_allowlisted_service",
]);

export function isAllowlistedVpsService(service: unknown): boolean {
  return typeof service === "string" && ALLOWLIST_SET.has(service);
}

/**
 * Returns a denial reason when the action targets a VPS service tool
 * with a non-allowlisted service, else null. Exact match only: unit
 * suffixes ("nginx.service"), instances ("mysql@x"), and case variants
 * are not allowlisted, matching the daemon.
 */
export function vpsServiceDenial(
  toolId: string,
  params: Readonly<Record<string, unknown>>,
): string | null {
  if (!VPS_SERVICE_TOOLS.has(toolId)) return null;
  if (isAllowlistedVpsService(params.service)) return null;
  return (
    `params.service blocked: service is not in the VPS allowlist ` +
    `(${VPS_SERVICE_ALLOWLIST.join(", ")})`
  );
}
