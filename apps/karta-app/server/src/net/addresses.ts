/**
 * The guard's address policy (rule 13, D-094): which IP addresses an outbound
 * request may connect to, and the operator's allowlist of internal hosts for
 * the remote-layer proxy (`KARTA_PROXY_ALLOW_PRIVATE`).
 */
import { BlockList, isIP } from "node:net";

/**
 * Cloud metadata endpoints: refused always, even with allowPrivate or an
 * allowlist entry, because reaching them from the server hands out the
 * instance's credentials (D-094). AWS, GCP, Azure and most others use
 * 169.254.169.254, with neighbours for DNS, time and container credentials in
 * 169.254.169.0/24 and 169.254.170.0/24 (ECS, EKS pod identity); AWS also
 * fd00:ec2::254 and fd00:ec2::23 over IPv6; Alibaba 100.100.100.200; Oracle
 * 192.0.0.192; GCP fd20:ce::254 over IPv6. Azure's 168.63.129.16, its virtual
 * machines' way to the platform, is a public address by its number (D-223).
 */
const METADATA = new BlockList();
METADATA.addSubnet("169.254.169.0", 24, "ipv4");
METADATA.addSubnet("169.254.170.0", 24, "ipv4");
METADATA.addAddress("100.100.100.200", "ipv4");
METADATA.addAddress("192.0.0.192", "ipv4");
METADATA.addAddress("fd00:ec2::254", "ipv6");
METADATA.addAddress("fd00:ec2::23", "ipv6");
METADATA.addAddress("168.63.129.16", "ipv4");
METADATA.addAddress("fd20:ce::254", "ipv6");

const PRIVATE_V4 = new BlockList();
for (const [net, prefix] of [
  ["0.0.0.0", 8], // "this" network
  ["10.0.0.0", 8], // private
  ["100.64.0.0", 10], // carrier-grade NAT
  ["127.0.0.0", 8], // loopback
  ["169.254.0.0", 16], // link-local, cloud metadata
  ["172.16.0.0", 12], // private
  ["192.0.0.0", 24], // IETF protocol assignments
  ["192.0.2.0", 24], // TEST-NET-1
  ["192.168.0.0", 16], // private
  ["198.18.0.0", 15], // benchmarking
  ["198.51.100.0", 24], // TEST-NET-2
  ["203.0.113.0", 24], // TEST-NET-3
  ["224.0.0.0", 4], // multicast
  ["240.0.0.0", 4], // reserved, includes 255.255.255.255 (broadcast)
] as const) {
  PRIVATE_V4.addSubnet(net, prefix, "ipv4");
}
PRIVATE_V4.addAddress("255.255.255.255", "ipv4");

const PRIVATE_V6 = new BlockList();
for (const [net, prefix] of [
  ["::", 128], // unspecified
  ["::1", 128], // loopback
  ["::", 96], // IPv4-compatible (deprecated); embedded v4 is checked first
  ["::ffff:0:0", 96], // IPv4-mapped; embedded v4 is checked first
  ["64:ff9b::", 96], // NAT64 well-known; embedded v4 is checked first
  ["64:ff9b:1::", 48], // NAT64 local use
  ["100::", 64], // discard-only
  ["2001::", 32], // Teredo (embeds an obfuscated IPv4)
  ["2001:db8::", 32], // documentation
  ["3fff::", 20], // documentation
  ["fc00::", 7], // unique local
  ["fe80::", 10], // link-local
  ["fec0::", 10], // site-local (deprecated)
  ["ff00::", 8], // multicast
] as const) {
  PRIVATE_V6.addSubnet(net, prefix, "ipv6");
}

/** Parses an IPv6 address into its eight 16-bit groups. */
function ipv6Groups(address: string): number[] | undefined {
  let text = address;
  // A dotted IPv4 tail (::ffff:1.2.3.4) becomes two hex groups.
  const lastColon = text.lastIndexOf(":");
  const tail = text.slice(lastColon + 1);
  if (tail.includes(".")) {
    if (isIP(tail) !== 4) return undefined;
    const [a = 0, b = 0, c = 0, d = 0] = tail.split(".").map(Number);
    text = `${text.slice(0, lastColon + 1)}${((a << 8) | b).toString(16)}:${((c << 8) | d).toString(16)}`;
  }
  const halves = text.split("::");
  if (halves.length > 2) return undefined;
  const parse = (part: string | undefined): number[] =>
    part ? part.split(":").map((g) => Number.parseInt(g, 16)) : [];
  const head = parse(halves[0]);
  const rest = parse(halves[1]);
  const fill = halves.length === 2 ? 8 - head.length - rest.length : 0;
  const groups = [...head, ...new Array<number>(Math.max(fill, 0)).fill(0), ...rest];
  if (groups.length !== 8 || groups.some((g) => !Number.isInteger(g) || g < 0 || g > 0xffff)) {
    return undefined;
  }
  return groups;
}

function v4FromGroups(hi: number, lo: number): string {
  return `${hi >> 8}.${hi & 0xff}.${lo >> 8}.${lo & 0xff}`;
}

/**
 * The IPv4 address an IPv6 address stands for, when it embeds one in a way
 * that routes to that IPv4 host: IPv4-mapped (::ffff:a.b.c.d), IPv4-translated
 * (::ffff:0:a.b.c.d), IPv4-compatible (::a.b.c.d), NAT64 well-known prefix (64:ff9b::a.b.c.d) and 6to4
 * (2002:aabb:ccdd::).
 */
function embeddedIPv4(address: string): string | undefined {
  const g = ipv6Groups(address);
  if (!g) return undefined;
  const [g0 = 0, g1 = 0, g2 = 0, g3 = 0, g4 = 0, g5 = 0, g6 = 0, g7 = 0] = g;
  const zeroMiddle = g2 === 0 && g3 === 0 && g4 === 0;
  if (g0 === 0 && g1 === 0 && zeroMiddle && (g5 === 0xffff || g5 === 0)) {
    return v4FromGroups(g6, g7);
  }
  if (g0 === 0 && g1 === 0 && g2 === 0 && g3 === 0 && g4 === 0xffff && g5 === 0) {
    return v4FromGroups(g6, g7);
  }
  if (g0 === 0x64 && g1 === 0xff9b && zeroMiddle && g5 === 0) return v4FromGroups(g6, g7);
  if (g0 === 0x2002) return v4FromGroups(g1, g2);
  return undefined;
}

/**
 * What counts as one client for a rate limit (D-223): an IPv4 address, or the
 * /64 of an IPv6 one, since a home or a server has all of those addresses. An
 * IPv6 address that stands for an IPv4 one counts as that. A port is left out.
 * Anything that is no address stays as it is.
 */
export function clientBlock(address: string): string {
  const bare = /^\[(.+)\](?::\d+)?$/.exec(address)?.[1] ?? address.replace(/^([\d.]+):\d+$/, "$1");
  const { ip, family } = normalise(bare);
  if (family === 4) return ip;
  const groups = family === 6 ? ipv6Groups(ip) : undefined;
  if (!groups) return address;
  const network = groups.slice(0, 4).map((group) => group.toString(16));
  return embeddedIPv4(ip) ?? `${network.join(":")}::/64`;
}

/** An IP address without a zone id, lower-cased, with its family (0: not an IP). */
function normalise(address: string): { ip: string; family: 0 | 4 | 6 } {
  const ip = (address.split("%")[0] ?? "").toLowerCase();
  return { ip, family: isIP(ip) as 0 | 4 | 6 };
}

/** Whether the address is a cloud metadata endpoint, in any IPv6 disguise. */
export function isMetadataAddress(address: string): boolean {
  const { ip, family } = normalise(address);
  if (family === 4) return METADATA.check(ip, "ipv4");
  if (family === 6) {
    const v4 = embeddedIPv4(ip);
    if (v4 !== undefined) return METADATA.check(v4, "ipv4");
    return METADATA.check(ip, "ipv6");
  }
  return false;
}

/** Whether a connection to this IP address is allowed. Not for host names. */
export function isAllowedAddress(address: string, allowPrivate: boolean): boolean {
  const { ip, family } = normalise(address);
  if (family === 0) return false;
  if (isMetadataAddress(ip)) return false;
  if (allowPrivate) return true;
  if (family === 4) return !PRIVATE_V4.check(ip, "ipv4");
  const v4 = embeddedIPv4(ip);
  if (v4 !== undefined) return isAllowedAddress(v4, false);
  return !PRIVATE_V6.check(ip, "ipv6");
}

// ---------------------------------------------------------------------------
// The operator's allowlist (D-094)

/**
 * Internal hosts the remote-layer proxy and its probes may reach anyway
 * (D-094). A host name allows whatever it resolves to; a CIDR (or a single
 * address) allows the addresses inside it. Metadata addresses stay refused.
 */
export interface AllowPrivate {
  /** The entries as configured, normalised. */
  readonly entries: readonly string[];
  /** Whether the host itself is listed, by its name. */
  names(hostname: string): boolean;
  /**
   * Whether a private address may be reached, given the host name the
   * request named (the address itself, for a literal-IP URL).
   */
  allows(hostname: string, address: string): boolean;
}

/** Lower case, without brackets or a trailing dot. */
function normaliseHost(host: string): string {
  let h = host.trim().toLowerCase();
  if (h.startsWith("[") && h.endsWith("]")) h = h.slice(1, -1);
  if (h.endsWith(".")) h = h.slice(0, -1);
  return h;
}

const HOST_NAME =
  /^(?=.{1,253}$)[a-z0-9_](?:[a-z0-9_-]{0,61}[a-z0-9_])?(?:\.[a-z0-9_](?:[a-z0-9_-]{0,61}[a-z0-9_])?)*$/;

/**
 * Parses `KARTA_PROXY_ALLOW_PRIVATE`: host names (exact, case-insensitive),
 * IPv4 or IPv6 addresses and CIDR ranges, separated by commas or spaces.
 * Throws an Error naming the first bad entry.
 */
export function parseAllowPrivate(text: string | undefined): AllowPrivate {
  const hosts = new Set<string>();
  const v4 = new BlockList();
  const v6 = new BlockList();
  const entries: string[] = [];
  for (const raw of (text ?? "").split(/[\s,]+/)) {
    if (raw === "") continue;
    const entry = normaliseHost(raw);
    const slash = entry.indexOf("/");
    if (slash >= 0) {
      const net = normaliseHost(entry.slice(0, slash));
      const prefixText = entry.slice(slash + 1);
      const family = isIP(net);
      const max = family === 4 ? 32 : 128;
      const prefix = /^\d{1,3}$/.test(prefixText) ? Number(prefixText) : Number.NaN;
      if (family === 0 || !(prefix >= 0 && prefix <= max)) {
        throw new Error(`"${raw}" is not a valid CIDR range`);
      }
      (family === 4 ? v4 : v6).addSubnet(net, prefix, family === 4 ? "ipv4" : "ipv6");
      entries.push(`${net}/${prefix}`);
      continue;
    }
    const family = isIP(entry);
    if (family === 4) v4.addAddress(entry, "ipv4");
    else if (family === 6) v6.addAddress(entry, "ipv6");
    else if (/^[\d.]+$/.test(entry) || !HOST_NAME.test(entry)) {
      // Digits and dots that are not a valid address (127.1) would never match.
      throw new Error(`"${raw}" is not a host name, an IP address or a CIDR range`);
    } else hosts.add(entry);
    entries.push(entry);
  }

  function inRanges(address: string): boolean {
    const { ip, family } = normalise(address);
    if (family === 4) return v4.check(ip, "ipv4");
    if (family === 6) {
      const embedded = embeddedIPv4(ip);
      if (embedded !== undefined && v4.check(embedded, "ipv4")) return true;
      return v6.check(ip, "ipv6");
    }
    return false;
  }

  return {
    entries,
    names: (hostname) => hosts.has(normaliseHost(hostname)),
    allows(hostname, address) {
      if (isMetadataAddress(address) || normalise(address).family === 0) return false;
      return hosts.has(normaliseHost(hostname)) || inRanges(address);
    },
  };
}

/** An empty allowlist: nothing private is reachable. */
export const NO_PRIVATE: AllowPrivate = parseAllowPrivate("");
