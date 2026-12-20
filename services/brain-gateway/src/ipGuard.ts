/**
 * kella.block_ip guardrail (Batch C security): never block a
 * non-public address. Blocking loopback/private/link-local would cut
 * off the operator's own infrastructure (or the Brain/VPS itself);
 * multicast/reserved/documentation/unspecified addresses can never
 * be a real attacker source, so a request to block one is a bug or
 * an injection attempt and is DENY at the Kella gate — before
 * NEEDS_APPROVAL, token issuance, or any connector call.
 *
 * Classification is literal-address only (params.ip is already
 * format-validated by sanitize.ts). IPv4-mapped / NAT64 / 6to4 forms
 * inherit the class of their embedded IPv4 address.
 */

export type NonPublicIpCategory =
  | "unspecified"
  | "loopback"
  | "private"
  | "link-local"
  | "multicast"
  | "reserved";

function classifyIpv4(octets: readonly number[]): NonPublicIpCategory | null {
  const [a, b, c] = octets as [number, number, number, number];
  if (a === 0) return "unspecified"; // 0.0.0.0/8 "this host" (incl. 0.0.0.0)
  if (a === 127) return "loopback";
  if (a === 10 || (a === 172 && b >= 16 && b <= 31) || (a === 192 && b === 168)) {
    return "private"; // RFC1918
  }
  if (a === 100 && b >= 64 && b <= 127) return "private"; // CGNAT shared space
  if (a === 169 && b === 254) return "link-local"; // incl. cloud metadata
  if (a >= 224 && a <= 239) return "multicast";
  if (a >= 240) return "reserved"; // incl. 255.255.255.255 broadcast
  if (
    (a === 192 && b === 0 && (c === 0 || c === 2)) || // IETF special / TEST-NET-1
    (a === 192 && b === 88 && c === 99) || // deprecated 6to4 relay anycast
    (a === 198 && (b === 18 || b === 19)) || // benchmarking
    (a === 198 && b === 51 && c === 100) || // TEST-NET-2
    (a === 203 && b === 0 && c === 113) // TEST-NET-3
  ) {
    return "reserved";
  }
  return null;
}

/** Expand an IPv6 literal to 8 groups, or null if unparseable. */
function expandIpv6(value: string): number[] | null {
  let addr = value.toLowerCase();
  const v4 = addr.match(/(\d+)\.(\d+)\.(\d+)\.(\d+)$/);
  if (v4) {
    const octets = v4.slice(1).map(Number);
    if (octets.some((o) => o > 255)) return null;
    const hi = ((octets[0] as number) << 8) | (octets[1] as number);
    const lo = ((octets[2] as number) << 8) | (octets[3] as number);
    addr = `${addr.slice(0, v4.index)}${hi.toString(16)}:${lo.toString(16)}`;
  }
  const halves = addr.split("::");
  if (halves.length > 2) return null;
  const left = halves[0] ? halves[0].split(":") : [];
  const right = halves.length === 2 && halves[1] ? halves[1].split(":") : [];
  if (halves.length === 1 && left.length !== 8) return null;
  if (left.length + right.length > 8) return null;
  const groups = [
    ...left,
    ...Array<string>(8 - left.length - right.length).fill("0"),
    ...right,
  ].map((g) => (/^[0-9a-f]{1,4}$/.test(g) ? parseInt(g, 16) : Number.NaN));
  return groups.length === 8 && groups.every((g) => Number.isFinite(g))
    ? groups
    : null;
}

function embeddedIpv4(hi: number, lo: number): NonPublicIpCategory | null {
  return classifyIpv4([hi >> 8, hi & 0xff, lo >> 8, lo & 0xff]);
}

function classifyIpv6(value: string): NonPublicIpCategory | null {
  const g = expandIpv6(value);
  if (!g) return "reserved"; // unparseable: fail closed
  const [g0, g1] = g as [number, number, ...number[]];
  if (g.every((x) => x === 0)) return "unspecified"; // ::
  if (g.slice(0, 7).every((x) => x === 0) && g[7] === 1) return "loopback"; // ::1
  if ((g0 & 0xff00) === 0xff00) return "multicast"; // ff00::/8
  if ((g0 & 0xffc0) === 0xfe80) return "link-local"; // fe80::/10
  if ((g0 & 0xfe00) === 0xfc00) return "private"; // fc00::/7 ULA
  if ((g0 & 0xffc0) === 0xfec0) return "private"; // fec0::/10 site-local (deprecated)
  if (g0 === 0x0100 && g1 === 0 && g[2] === 0 && g[3] === 0) {
    return "reserved"; // 100::/64 discard-only
  }
  if (g0 === 0x2001 && g1 === 0x0db8) return "reserved"; // documentation
  if (g0 === 0x3fff && (g1 & 0xf000) === 0) return "reserved"; // 3fff::/20 documentation
  if (g0 === 0x2001 && g1 === 0x0000) return "reserved"; // Teredo 2001::/32
  if (g0 === 0x2001 && g1 === 0x0002) return "reserved"; // benchmarking 2001:2::/48
  if (g0 === 0x2001 && (g1 & 0xfff0) === 0x0020) return "reserved"; // ORCHIDv2 2001:20::/28
  if (g0 === 0x5f00) return "reserved"; // SRv6 SIDs 5f00::/16
  // IPv4-mapped ::ffff:a.b.c.d inherits the embedded class.
  if (g.slice(0, 5).every((x) => x === 0) && g[5] === 0xffff) {
    return embeddedIpv4(g[6] as number, g[7] as number);
  }
  // Deprecated IPv4-compatible ::a.b.c.d is never a public source.
  if (g.slice(0, 6).every((x) => x === 0)) return "reserved";
  // NAT64 64:ff9b::/96 and local-use 64:ff9b:1::/48 embed an IPv4.
  if (g0 === 0x0064 && g1 === 0xff9b) {
    if (g[2] === 1) return "reserved";
    if (g.slice(2, 6).every((x) => x === 0)) {
      return embeddedIpv4(g[6] as number, g[7] as number);
    }
    return "reserved";
  }
  // 6to4 2002:xxxx:xxxx::/48 embeds an IPv4 in groups 1-2.
  if (g0 === 0x2002) return embeddedIpv4(g1, g[2] as number);
  return null;
}

/**
 * Category when `ip` is a non-public address that must never be
 * blocked, else null for a public unicast address. Unparseable
 * input fails closed as "reserved" (format validation runs first;
 * this is defense in depth).
 */
export function nonPublicIpCategory(ip: unknown): NonPublicIpCategory | null {
  if (typeof ip !== "string" || !ip.trim()) return "reserved";
  const value = ip.trim();
  if (value.includes(":")) return classifyIpv6(value);
  const parts = value.split(".");
  if (parts.length !== 4 ||
      parts.some((p) => !/^\d{1,3}$/.test(p) || Number(p) > 255)) {
    return "reserved";
  }
  return classifyIpv4(parts.map(Number));
}

/**
 * Gate denial reason for kella.block_ip on a non-public IP, else
 * null. Mirrors vpsServiceDenial: instant audited DENY in #prepare.
 */
export function blockIpDenial(
  toolId: string,
  params: Readonly<Record<string, unknown>>,
): string | null {
  if (toolId !== "kella.block_ip") return null;
  const category = nonPublicIpCategory(params.ip);
  if (category === null) return null;
  return (
    `params.ip blocked: kella.block_ip refuses ${category} IP addresses ` +
    "(loopback/private/reserved/link-local/multicast/unspecified can " +
    "never be blocked; only public unicast addresses are allowed)"
  );
}
