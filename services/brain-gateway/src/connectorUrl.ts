/**
 * Connector base-URL validation (Phase 1.5 QA hardening): https only
 * (http loopback), no credentials/query/fragment, port 1-65535, no
 * dot-segment paths, never link-local / cloud-metadata destinations.
 */

function isLoopbackHost(hostname: string): boolean {
  const host = hostname.toLowerCase().replace(/^\[|\]$/g, "");
  return (
    host === "localhost" || host.endsWith(".localhost") ||
    host === "::1" || /^127\.\d{1,3}\.\d{1,3}\.\d{1,3}$/.test(host)
  );
}

/** Expand an IPv6 literal to 8 groups, or null if unparseable. */
function expandIpv6(host: string): number[] | null {
  let addr = host.toLowerCase().replace(/^\[|\]$/g, "");
  const v4 = addr.match(/(\d+)\.(\d+)\.(\d+)\.(\d+)$/);
  if (v4) {
    const hi = (Number(v4[1]) << 8) | Number(v4[2]);
    const lo = (Number(v4[3]) << 8) | Number(v4[4]);
    addr = `${addr.slice(0, v4.index)}${hi.toString(16)}:${lo.toString(16)}`;
  }
  const [leftRaw, rightRaw, ...rest] = addr.split("::");
  if (rest.length > 0) return null;
  const left = leftRaw ? leftRaw.split(":").filter(Boolean) : [];
  const right = rightRaw ? rightRaw.split(":").filter(Boolean) : [];
  if (rightRaw === undefined && left.length !== 8) return null;
  if (left.length + right.length > 8) return null;
  const groups = [...left, ...Array(8 - left.length - right.length).fill("0"), ...right];
  const parsed = groups.map((g) => parseInt(g, 16));
  return parsed.length === 8 && parsed.every((g) => Number.isFinite(g) && g >= 0 && g <= 0xffff)
    ? parsed : null;
}

/**
 * Link-local / cloud-metadata destinations are never legitimate product
 * APIs, even over https: 169.254.0.0/16 (incl. 169.254.169.254),
 * fe80::/10, fd00:ec2::254, and IPv4-mapped forms of the v4 range.
 */
function isLinkLocalOrMetadataHost(hostname: string): boolean {
  const host = hostname.toLowerCase().replace(/^\[|\]$/g, "");
  if (/^169\.254\.\d{1,3}\.\d{1,3}$/.test(host)) return true;
  if (host.includes(":")) {
    const g = expandIpv6(host);
    if (!g) return true; // unparseable IPv6 literal: fail closed
    if ((g[0]! & 0xffc0) === 0xfe80) return true; // fe80::/10
    if (g[0] === 0xfd00 && g[1] === 0x0ec2 && g.slice(2, 7).every((x) => x === 0) && g[7] === 0x254) {
      return true; // fd00:ec2::254
    }
    // IPv4-mapped ::ffff:a.b.c.d (URL normalizes to ::ffff:xxxx:xxxx)
    if (g.slice(0, 5).every((x) => x === 0) && g[5] === 0xffff && (g[6]! >> 8) === 169 &&
        (g[6]! & 0xff) === 254) return true;
  }
  return false;
}

/**
 * https required; plain http only to loopback. No creds/query/fragment,
 * no link-local/metadata hosts, port 1-65535, no dot-segment paths.
 */
export function validateConnectorBaseUrl(name: string, raw: string): string {
  let url: URL;
  try {
    url = new URL(raw);
  } catch {
    throw new Error(`${name} must be a valid https URL (http only for loopback)`);
  }
  const invalid = new Error(
    `${name} must be an https URL without credentials, query or fragment ` +
      "(http is allowed only for loopback; link-local/metadata hosts are rejected)",
  );
  if (url.username || url.password || url.search || url.hash) throw invalid;
  if (url.protocol === "http:") {
    if (!isLoopbackHost(url.hostname)) throw invalid;
  } else if (url.protocol !== "https:") {
    throw invalid;
  }
  if (!url.hostname) throw invalid;
  if (isLinkLocalOrMetadataHost(url.hostname)) throw invalid;
  if (url.port !== "") {
    const port = Number(url.port);
    if (!Number.isInteger(port) || port < 1 || port > 65535) throw invalid;
  }
  // Inspect the raw path: URL parsing normalizes /a/../b away, hiding it.
  const rawPath = raw.replace(/^[a-z][a-z0-9+.-]*:\/\/[^/?#]*/i, "").split(/[?#]/)[0] ?? "";
  if (/%2e|%2f|%5c/i.test(rawPath) || rawPath.includes("\\")) throw invalid;
  for (const segment of rawPath.split("/")) {
    let decoded = segment;
    try { decoded = decodeURIComponent(segment); } catch { throw invalid; }
    if (decoded === "." || decoded === "..") throw invalid;
  }
  const cleanPath = url.pathname.replace(/\/{2,}/g, "/").replace(/\/+$/, "");
  return `${url.origin}${cleanPath === "/" ? "" : cleanPath}`;
}

