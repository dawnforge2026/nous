import { isIP } from "node:net";
import { GuardrailError } from "@nous/core-engine";
import type { NetworkBoundary } from "@nous/protocol";

function parseIpv4Octets(ip: string): [number, number, number, number] | null {
  const parts = ip.split(".");
  if (parts.length !== 4) return null;
  const nums: number[] = [];
  for (const part of parts) {
    if (!/^\d{1,3}$/.test(part)) return null;
    const n = Number(part);
    if (!Number.isInteger(n) || n < 0 || n > 255) return null;
    nums.push(n);
  }
  return [nums[0]!, nums[1]!, nums[2]!, nums[3]!];
}

function parseIpv6Words(rawIp: string): number[] | null {
  const noZone = rawIp.split("%")[0]?.trim().toLowerCase() ?? "";
  if (!noZone) return null;
  let normalized = noZone;
  if (normalized.includes(".")) {
    const lastColon = normalized.lastIndexOf(":");
    if (lastColon < 0) return null;
    const v4 = parseIpv4Octets(normalized.slice(lastColon + 1));
    if (!v4) return null;
    const hi = ((v4[0] << 8) | v4[1]).toString(16);
    const lo = ((v4[2] << 8) | v4[3]).toString(16);
    normalized = `${normalized.slice(0, lastColon + 1)}${hi}:${lo}`;
  }
  const halves = normalized.split("::");
  if (halves.length > 2) return null;
  let groups: string[];
  if (halves.length === 2) {
    const left = halves[0] ? halves[0].split(":") : [];
    const right = halves[1] ? halves[1].split(":") : [];
    const missing = 8 - left.length - right.length;
    if (missing < 1) return null;
    groups = [...left, ...Array<string>(missing).fill("0"), ...right];
  } else {
    groups = normalized.split(":");
    if (groups.length !== 8) return null;
  }
  const words: number[] = [];
  for (const g of groups) {
    if (!/^[0-9a-f]{1,4}$/.test(g)) return null;
    words.push(parseInt(g, 16));
  }
  return words;
}

function isAlwaysBlockedIpv4(a: number, b: number, c: number, d: number): boolean {
  // 0.0.0.0/8 (unspecified), 169.254.0.0/16 (link-local & AWS/GCP/Azure IMDS),
  // 100.100.100.200 (Alibaba Cloud IMDS)
  return (
    a === 0 ||
    (a === 169 && b === 254) ||
    (a === 100 && b === 100 && c === 100 && d === 200)
  );
}

function isLoopbackIpv4(a: number): boolean {
  return a === 127;
}

function isPrivateOrIntranetIpv4(a: number, b: number): boolean {
  if (a === 127 || a === 10) return true;
  if (a === 172 && b >= 16 && b <= 31) return true;
  if (a === 192 && b === 168) return true;
  // Shared CGNAT / Tailscale 100.64.0.0/10 (100.100.100.200 is already blocked above)
  if (a === 100 && b >= 64 && b <= 127) return true;
  return false;
}

function extractEmbeddedIpv4(w: number[]): [number, number, number, number] | null {
  const isV4Mapped = w.slice(0, 5).every((x) => x === 0) && w[5] === 0xffff;
  const isV4Compat = w.slice(0, 6).every((x) => x === 0) && (w[6]! !== 0 || w[7]! > 1);
  const isNat64 = w[0] === 0x0064 && w[1] === 0xff9b && w.slice(2, 6).every((x) => x === 0);
  if (!isV4Mapped && !isV4Compat && !isNat64) return null;
  return [
    (w[6]! >> 8) & 0xff,
    w[6]! & 0xff,
    (w[7]! >> 8) & 0xff,
    w[7]! & 0xff,
  ];
}

function isMetadataHostname(host: string): boolean {
  return (
    host === "metadata" ||
    host === "metadata.google.internal" ||
    host.endsWith(".metadata.google.internal") ||
    host === "metadata.goog" ||
    host.endsWith(".metadata.goog") ||
    host === "metadata.azure.internal" ||
    host === "instance-data" ||
    host.startsWith("instance-data.") ||
    host.endsWith(".instance-data")
  );
}

function isLoopbackHost(host: string): boolean {
  if (host === "localhost" || host.endsWith(".localhost")) return true;
  const family = isIP(host);
  if (family === 4) {
    const octets = parseIpv4Octets(host);
    return Boolean(octets && isLoopbackIpv4(octets[0]));
  }
  if (family === 6) {
    const w = parseIpv6Words(host);
    if (!w) return false;
    if (w.slice(0, 7).every((x) => x === 0) && w[7] === 1) return true;
    const embedded = extractEmbeddedIpv4(w);
    return Boolean(embedded && isLoopbackIpv4(embedded[0]));
  }
  return false;
}

function isIntranetHost(host: string): boolean {
  if (isLoopbackHost(host)) return true;
  const family = isIP(host);
  if (family === 4) {
    const octets = parseIpv4Octets(host);
    return Boolean(octets && isPrivateOrIntranetIpv4(octets[0], octets[1]));
  }
  if (family === 6) {
    const w = parseIpv6Words(host);
    if (!w) return false;
    // fc00::/7 Unique Local Address (excluding fd00:ec2::254 already blocked)
    if ((w[0]! & 0xfe00) === 0xfc00) return true;
    const embedded = extractEmbeddedIpv4(w);
    return Boolean(embedded && isPrivateOrIntranetIpv4(embedded[0], embedded[1]));
  }
  // Single-label internal hostnames or well-known local/intranet DNS suffixes
  if (!host.includes(".")) return true;
  return (
    host.endsWith(".local") ||
    host.endsWith(".localhost") ||
    host.endsWith(".internal") ||
    host.endsWith(".intranet") ||
    host.endsWith(".lan") ||
    host.endsWith(".corp") ||
    host.endsWith(".home.arpa")
  );
}

export function isAlwaysBlockedSsrfIp(rawIp: string): boolean {
  const stripped = rawIp.trim().replace(/^\[|\]$/g, "").split("%")[0] ?? "";
  const family = isIP(stripped);
  if (family === 4) {
    const octets = parseIpv4Octets(stripped);
    return !octets || isAlwaysBlockedIpv4(octets[0], octets[1], octets[2], octets[3]);
  }
  if (family === 6) {
    const w = parseIpv6Words(stripped);
    if (!w) return true;
    if (w.every((x) => x === 0)) return true; // :: unspecified
    if ((w[0]! & 0xffc0) === 0xfe80) return true; // fe80::/10 link-local
    // AWS EC2 IPv6 IMDS fd00:ec2::254
    if (
      w[0] === 0xfd00 &&
      w[1] === 0x0ec2 &&
      w[2] === 0 &&
      w[3] === 0 &&
      w[4] === 0 &&
      w[5] === 0 &&
      w[6] === 0 &&
      w[7] === 0x0254
    ) {
      return true;
    }
    // Deprecated IPv4-translated SIIT prefix ::ffff:0:0:0/96
    if (w.slice(0, 4).every((x) => x === 0) && w[4] === 0xffff && w[5] === 0) return true;
    const embedded = extractEmbeddedIpv4(w);
    if (embedded && isAlwaysBlockedIpv4(embedded[0], embedded[1], embedded[2], embedded[3])) {
      return true;
    }
    return false;
  }
  return false;
}

/**
 * Shared outbound URL SSRF and `networkBoundary` guard used by both Hub Lifecycle Hooks
 * (`POST/PATCH /api/v1/hooks`) and Mobile Push endpoints (`PUT /api/v1/devices/:id/push`).
 */
export function assertSafeOutboundUrl(
  rawUrl: string,
  opts: {
    networkBoundary: NetworkBoundary;
    label?: string;
    errorCode?: string;
  },
): string {
  const label = opts.label ?? "Outbound URL";
  const code = opts.errorCode ?? "SSRF_URL_BLOCKED";
  let parsed: URL;
  try {
    parsed = new URL(rawUrl.trim());
  } catch {
    throw new GuardrailError(code, `${label} must be a valid http(s) URL`);
  }
  if (parsed.protocol !== "http:" && parsed.protocol !== "https:") {
    throw new GuardrailError(
      code,
      `${label} uses disallowed protocol "${parsed.protocol}"; only http: and https: are allowed`,
    );
  }
  if (parsed.username || parsed.password) {
    throw new GuardrailError(code, `${label} must not embed credentials`);
  }
  const hostname = parsed.hostname
    .trim()
    .replace(/^\[|\]$/g, "")
    .replace(/\.+$/, "")
    .toLowerCase();
  if (!hostname) {
    throw new GuardrailError(code, `${label} must specify a hostname`);
  }
  if (isMetadataHostname(hostname)) {
    throw new GuardrailError(
      code,
      `${label} host "${hostname}" is blocked by cloud metadata SSRF protection`,
    );
  }
  if (isIP(hostname) !== 0 && isAlwaysBlockedSsrfIp(hostname)) {
    throw new GuardrailError(
      code,
      `${label} IP "${hostname}" is blocked by link-local/metadata/unspecified SSRF protection`,
    );
  }

  if (opts.networkBoundary === "local_only" && !isLoopbackHost(hostname)) {
    throw new GuardrailError(
      code,
      `${label} host "${hostname}" is blocked under networkBoundary="local_only" (loopback targets only)`,
    );
  }
  if (opts.networkBoundary === "intranet_only" && !isIntranetHost(hostname)) {
    throw new GuardrailError(
      code,
      `${label} host "${hostname}" is blocked under networkBoundary="intranet_only" (private/intranet targets only)`,
    );
  }

  return parsed.toString();
}
