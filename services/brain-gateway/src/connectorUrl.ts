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

function isPrivateOrNonPublicIpv4(octets: readonly number[]): boolean {
  const [a, b, c] = octets as [number, number, number, number];
  return (
    a === 0 || // 0.0.0.0/8 "this host"
    a === 10 || // RFC1918
    (a === 100 && b >= 64 && b <= 127) || // CGNAT shared address space
    a === 127 || // loopback
    (a === 169 && b === 254) || // link-local / metadata
    (a === 172 && b >= 16 && b <= 31) || // RFC1918
    (a === 192 && b === 0 && (c === 0 || c === 2)) || // IETF special / TEST-NET-1
    (a === 192 && b === 88 && c === 99) || // deprecated 6to4 relay anycast
    (a === 192 && b === 168) || // RFC1918
    (a === 198 && (b === 18 || b === 19)) || // benchmarking
    (a === 198 && b === 51 && c === 100) || // TEST-NET-2
    (a === 203 && b === 0 && c === 113) || // TEST-NET-3
    a >= 224 // multicast + reserved (incl. broadcast)
  );
}

/**
 * Literal private/non-public destinations: loopback, RFC1918, CGNAT,
 * link-local, IPv6 ULA/link-local/multicast, IPv4-mapped/NAT64 forms of
 * private IPv4, localhost, internal-only suffixes, and single-label
 * hostnames. This is a literal-host check; it cannot see DNS answers, so
 * operators must still only configure base URLs they trust.
 */
export function isPrivateOrNonPublicHost(hostname: string): boolean {
  const host = hostname.toLowerCase().replace(/^\[|\]$/g, "").replace(/\.$/, "");
  if (!host) return true;
  if (isLoopbackHost(host)) return true;
  if (!host.includes(".") && !host.includes(":")) return true; // intranet label
  if (/\.(local|internal|lan|home|corp|intranet)$/.test(host)) return true;
  const ipv4 = host.match(/^(\d{1,3})\.(\d{1,3})\.(\d{1,3})\.(\d{1,3})$/);
  if (ipv4) {
    const octets = ipv4.slice(1).map(Number);
    return octets.some((o) => o > 255) || isPrivateOrNonPublicIpv4(octets);
  }
  if (host.includes(":")) {
    const g = expandIpv6(host);
    if (!g) return true; // unparseable IPv6 literal: fail closed
    if (g.every((x) => x === 0)) return true; // :: unspecified
    if (g.slice(0, 7).every((x) => x === 0) && g[7] === 1) return true; // ::1
    if ((g[0]! & 0xfe00) === 0xfc00) return true; // fc00::/7 ULA
    if ((g[0]! & 0xffc0) === 0xfe80) return true; // fe80::/10 link-local
    if ((g[0]! & 0xff00) === 0xff00) return true; // multicast
    if (g[0] === 0x2001 && g[1] === 0x0db8) return true; // documentation
    const embeddedIpv4 = (hi: number, lo: number): boolean =>
      isPrivateOrNonPublicIpv4([hi >> 8, hi & 0xff, lo >> 8, lo & 0xff]);
    // Deprecated IPv4-compatible ::a.b.c.d is never a public destination.
    if (g.slice(0, 6).every((x) => x === 0)) return true;
    // IPv4-mapped ::ffff:a.b.c.d inherits the embedded address class.
    if (g.slice(0, 5).every((x) => x === 0) && g[5] === 0xffff) {
      return embeddedIpv4(g[6]!, g[7]!);
    }
    // NAT64 well-known prefix 64:ff9b::/96 embeds an IPv4 address.
    if (g[0] === 0x0064 && g[1] === 0xff9b && g.slice(2, 6).every((x) => x === 0)) {
      return embeddedIpv4(g[6]!, g[7]!);
    }
    // 6to4 2002:xxxx:xxxx::/48 embeds an IPv4 address in groups 1-2.
    if (g[0] === 0x2002) return embeddedIpv4(g[1]!, g[2]!);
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

