import { execFile } from "node:child_process";
import type { LookupAddress } from "node:dns";
import { lookup as dnsLookupDefault } from "node:dns/promises";
import { existsSync, readFileSync } from "node:fs";
import { readFile, stat } from "node:fs/promises";
import { isIP } from "node:net";
import { extname, join, resolve } from "node:path";
import { promisify } from "node:util";
import { inflateRawSync, inflateSync } from "node:zlib";
import type { ExtensionFactory, ToolDefinition } from "@earendil-works/pi-coding-agent";
import { PiWebSearchConfigSchema, type PiWebSearchConfig } from "@nous/protocol";
import { resolvePiToolPath } from "../permission-bridge.js";

const execFileAsync = promisify(execFile);

const DEFAULT_WEB_FETCH_MAX_CHARS = 20_000;
const MAX_WEB_FETCH_CHARS = 100_000;
const DEFAULT_WEB_FETCH_TIMEOUT_MS = 15_000;
const MAX_WEB_FETCH_TIMEOUT_MS = 60_000;
const MAX_WEB_FETCH_REDIRECTS = 5;
const MAX_WEB_FETCH_RESPONSE_BYTES = 2 * 1024 * 1024;

const DEFAULT_WEB_SEARCH_MAX_RESULTS = 5;
const MAX_WEB_SEARCH_RESULTS = 10;
const DEFAULT_WEB_SEARCH_TIMEOUT_MS = 15_000;

const DEFAULT_DOC_MAX_CHARS = 24_000;
const MAX_DOC_CHARS = 100_000;
export const MAX_DOCUMENT_UNCOMPRESSED_BYTES = 32 * 1024 * 1024;
const MAX_DOCUMENT_FILE_BYTES = 32 * 1024 * 1024;
const MAX_ZIP_ENTRIES = 4_096;

const BLOCKED_HOSTNAMES = new Set([
  "localhost",
  "localhost.localdomain",
  "ip6-localhost",
  "ip6-loopback",
  "metadata.google.internal",
  "metadata.goog",
  "instance-data",
  "0.0.0.0",
]);

export type DnsLookupFn = (
  hostname: string,
  options: { all: true; verbatim: true },
) => Promise<LookupAddress[]>;

export type FetchLike = typeof fetch;

export interface WebAndDocsExtensionOptions {
  cwd: string;
  agentDir: string;
  fetchImpl?: FetchLike;
  dnsLookup?: DnsLookupFn;
  env?: NodeJS.ProcessEnv;
}

function clampInt(raw: unknown, fallback: number, min: number, max: number): number {
  if (typeof raw !== "number" || !Number.isFinite(raw)) return fallback;
  return Math.max(min, Math.min(max, Math.trunc(raw)));
}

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

function isBlockedIpv4(ip: string): boolean {
  const octets = parseIpv4Octets(ip);
  if (!octets) return true;
  const [a, b] = octets;
  // 0.0.0.0/8 (this network / unspecified)
  if (a === 0) return true;
  // 10.0.0.0/8 (RFC1918)
  if (a === 10) return true;
  // 100.64.0.0/10 (CGNAT / Tailscale)
  if (a === 100 && b >= 64 && b <= 127) return true;
  // 127.0.0.0/8 (loopback)
  if (a === 127) return true;
  // 169.254.0.0/16 (link-local & cloud IMDS 169.254.169.254)
  if (a === 169 && b === 254) return true;
  // 172.16.0.0/12 (RFC1918)
  if (a === 172 && b >= 16 && b <= 31) return true;
  // 192.0.0.0/24 (IETF protocol assignments)
  if (a === 192 && b === 0 && octets[2] === 0) return true;
  // 192.168.0.0/16 (RFC1918)
  if (a === 192 && b === 168) return true;
  // 198.18.0.0/15 (benchmarking)
  if (a === 198 && (b === 18 || b === 19)) return true;
  // 224.0.0.0/4 (multicast) & 240.0.0.0/4 (reserved / broadcast)
  if (a >= 224) return true;
  return false;
}

function expandIpv6Groups(rawIp: string): number[] | null {
  const withoutZone = rawIp.split("%")[0]!.toLowerCase();
  const doubleColonParts = withoutZone.split("::");
  if (doubleColonParts.length > 2) return null;

  const parseSide = (side: string): number[] | null => {
    if (!side) return [];
    const tokens = side.split(":");
    const out: number[] = [];
    for (let i = 0; i < tokens.length; i += 1) {
      const tok = tokens[i]!;
      if (tok.includes(".")) {
        if (i !== tokens.length - 1) return null;
        const v4 = parseIpv4Octets(tok);
        if (!v4) return null;
        out.push((v4[0] << 8) | v4[1], (v4[2] << 8) | v4[3]);
      } else {
        if (!/^[0-9a-f]{1,4}$/.test(tok)) return null;
        out.push(Number.parseInt(tok, 16));
      }
    }
    return out;
  };

  const left = parseSide(doubleColonParts[0]!);
  const right = doubleColonParts.length === 2 ? parseSide(doubleColonParts[1]!) : [];
  if (!left || !right) return null;

  if (doubleColonParts.length === 1) {
    return left.length === 8 ? left : null;
  }

  const missing = 8 - (left.length + right.length);
  if (missing < 1) return null;
  return [...left, ...new Array<number>(missing).fill(0), ...right];
}

/**
 * Strict IPv4/IPv6 SSRF address classifier.
 * Blocks loopback, RFC1918 private networks, link-local / cloud metadata, ULA (`fc00::/7`,
 * including `fd00:ec2::254`), unspecified, multicast, CGNAT, and IPv4-mapped/NAT64 IPv6 encodings.
 */
export function isSsrfBlockedIp(rawAddress: string): boolean {
  const bare = rawAddress.trim().replace(/^\[|\]$/g, "").split("%")[0]!;
  const family = isIP(bare);
  if (family === 4) {
    return isBlockedIpv4(bare);
  }
  if (family === 6) {
    const groups = expandIpv6Groups(bare);
    if (!groups) return true;
    const isAllZero = groups.every((g) => g === 0);
    if (isAllZero) return true; // ::
    const isLoopback = groups.slice(0, 7).every((g) => g === 0) && groups[7] === 1;
    if (isLoopback) return true; // ::1

    // IPv4-mapped ::ffff:a.b.c.d or IPv4-compatible ::a.b.c.d
    const isIpv4Mapped =
      groups[0] === 0 &&
      groups[1] === 0 &&
      groups[2] === 0 &&
      groups[3] === 0 &&
      groups[4] === 0 &&
      (groups[5] === 0xffff || groups[5] === 0);
    // NAT64 well-known prefix 64:ff9b::/96
    const isNat64 =
      groups[0] === 0x0064 &&
      groups[1] === 0xff9b &&
      groups[2] === 0 &&
      groups[3] === 0 &&
      groups[4] === 0 &&
      groups[5] === 0;
    if (isIpv4Mapped || isNat64) {
      const a = (groups[6]! >> 8) & 0xff;
      const b = groups[6]! & 0xff;
      const c = (groups[7]! >> 8) & 0xff;
      const d = groups[7]! & 0xff;
      return isBlockedIpv4(`${a}.${b}.${c}.${d}`);
    }

    const first = groups[0]!;
    // fc00::/7 (Unique Local Addresses, includes AWS IMDSv2 fd00:ec2::254)
    if ((first & 0xfe00) === 0xfc00) return true;
    // fe80::/10 (Link-local)
    if ((first & 0xffc0) === 0xfe80) return true;
    // fec0::/10 (Deprecated site-local)
    if ((first & 0xffc0) === 0xfec0) return true;
    // ff00::/8 (Multicast)
    if ((first & 0xff00) === 0xff00) return true;

    return false;
  }
  return true;
}

/**
 * Validates that a URL is safe to fetch (http/https only, non-private/non-loopback/non-metadata
 * literal IP and DNS resolution).
 */
export async function assertSafeFetchUrl(
  rawUrl: string,
  dnsLookup: DnsLookupFn = dnsLookupDefault,
): Promise<URL> {
  let parsed: URL;
  try {
    parsed = new URL(rawUrl.trim());
  } catch {
    throw new Error(`Invalid URL: "${rawUrl}"`);
  }

  if (parsed.protocol !== "http:" && parsed.protocol !== "https:") {
    throw new Error(
      `SSRF blocked: unsupported protocol "${parsed.protocol}" (only http: and https: are allowed).`,
    );
  }

  const hostname = parsed.hostname.trim().toLowerCase();
  const bareHost = hostname.replace(/^\[|\]$/g, "");
  if (!bareHost) {
    throw new Error("SSRF blocked: URL hostname is empty.");
  }

  if (
    BLOCKED_HOSTNAMES.has(bareHost) ||
    bareHost.endsWith(".localhost") ||
    bareHost.endsWith(".local") ||
    bareHost.endsWith(".internal")
  ) {
    throw new Error(`SSRF blocked: forbidden host "${bareHost}".`);
  }

  if (isIP(bareHost) !== 0) {
    if (isSsrfBlockedIp(bareHost)) {
      throw new Error(`SSRF blocked: private/loopback/metadata IP "${bareHost}" is forbidden.`);
    }
    return parsed;
  }

  let addresses: LookupAddress[];
  try {
    addresses = await dnsLookup(bareHost, { all: true, verbatim: true });
  } catch (err) {
    throw new Error(
      `DNS lookup failed for "${bareHost}": ${err instanceof Error ? err.message : String(err)}`,
    );
  }

  if (!Array.isArray(addresses) || addresses.length === 0) {
    throw new Error(`DNS lookup returned no addresses for "${bareHost}".`);
  }

  for (const addr of addresses) {
    if (isSsrfBlockedIp(addr.address)) {
      throw new Error(
        `SSRF blocked: host "${bareHost}" resolved to forbidden IP "${addr.address}".`,
      );
    }
  }

  return parsed;
}

export function decodeHtmlEntities(input: string): string {
  return input
    .replace(/&nbsp;/gi, " ")
    .replace(/&amp;/gi, "&")
    .replace(/&lt;/gi, "<")
    .replace(/&gt;/gi, ">")
    .replace(/&quot;/gi, '"')
    .replace(/&#39;|&apos;/gi, "'")
    .replace(/&#x([0-9a-f]+);/gi, (_m, hex: string) => {
      const cp = Number.parseInt(hex, 16);
      return Number.isFinite(cp) && cp >= 0 && cp <= 0x10ffff ? String.fromCodePoint(cp) : "";
    })
    .replace(/&#(\d+);/g, (_m, dec: string) => {
      const cp = Number.parseInt(dec, 10);
      return Number.isFinite(cp) && cp >= 0 && cp <= 0x10ffff ? String.fromCodePoint(cp) : "";
    });
}

/**
 * Clean zero-dependency HTML-to-Markdown/plain-text converter.
 */
export function htmlToMarkdown(html: string): string {
  const titleMatch = /<title[^>]*>([\s\S]*?)<\/title>/i.exec(html);
  const title = titleMatch?.[1] ? decodeHtmlEntities(titleMatch[1]).replace(/\s+/g, " ").trim() : "";

  let text = html
    .replace(/<!--[\s\S]*?-->/g, "")
    .replace(/<(script|style|noscript|svg|template|head)\b[^>]*>[\s\S]*?<\/\1>/gi, "")
    .replace(/<h([1-6])\b[^>]*>([\s\S]*?)<\/h\1>/gi, (_m, lvl: string, inner: string) => {
      const hashes = "#".repeat(Math.max(1, Math.min(6, Number(lvl))));
      return `\n\n${hashes} ${inner.replace(/<[^>]+>/g, " ").trim()}\n\n`;
    })
    .replace(/<a\b[^>]*href=["']([^"']+)["'][^>]*>([\s\S]*?)<\/a>/gi, (_m, href: string, inner: string) => {
      const label = inner.replace(/<[^>]+>/g, " ").replace(/\s+/g, " ").trim();
      if (!label) return "";
      const cleanHref = href.trim();
      if (!cleanHref || cleanHref.startsWith("javascript:")) return label;
      return `[${label}](${cleanHref})`;
    })
    .replace(/<pre\b[^>]*>([\s\S]*?)<\/pre>/gi, (_m, inner: string) => {
      const code = decodeHtmlEntities(inner.replace(/<[^>]+>/g, ""));
      return `\n\n\`\`\`\n${code.trim()}\n\`\`\`\n\n`;
    })
    .replace(/<code\b[^>]*>([\s\S]*?)<\/code>/gi, (_m, inner: string) => {
      const code = inner.replace(/<[^>]+>/g, "").trim();
      return code ? `\`${code}\`` : "";
    })
    .replace(/<li\b[^>]*>/gi, "\n- ")
    .replace(/<br\s*\/?>/gi, "\n")
    .replace(/<\/(p|div|section|article|main|header|footer|ul|ol|blockquote|tr)>/gi, "\n\n")
    .replace(/<(td|th)\b[^>]*>/gi, " | ")
    .replace(/<[^>]+>/g, "");

  text = decodeHtmlEntities(text)
    .replace(/\r\n/g, "\n")
    .replace(/[ \t]+\n/g, "\n")
    .replace(/\n[ \t]+/g, "\n")
    .replace(/[ \t]{2,}/g, " ")
    .replace(/\n{3,}/g, "\n\n")
    .trim();

  if (title && !text.toLowerCase().startsWith(`# ${title.toLowerCase()}`)) {
    return `# ${title}\n\n${text}`.trim();
  }
  return text;
}

async function readBoundedResponseText(res: Response, maxBytes: number): Promise<{ text: string; truncated: boolean }> {
  if (!res.body) {
    const text = await res.text();
    const buf = Buffer.from(text, "utf-8");
    if (buf.length <= maxBytes) return { text, truncated: false };
    return { text: buf.subarray(0, maxBytes).toString("utf-8"), truncated: true };
  }

  const reader = res.body.getReader();
  const chunks: Uint8Array[] = [];
  let total = 0;
  let truncated = false;
  try {
    while (true) {
      const { done, value } = await reader.read();
      if (done) break;
      if (!value) continue;
      if (total + value.byteLength > maxBytes) {
        const remaining = Math.max(0, maxBytes - total);
        if (remaining > 0) {
          chunks.push(value.subarray(0, remaining));
          total += remaining;
        }
        truncated = true;
        await reader.cancel().catch(() => undefined);
        break;
      }
      chunks.push(value);
      total += value.byteLength;
    }
  } finally {
    reader.releaseLock();
  }

  return {
    text: Buffer.concat(chunks, total).toString("utf-8"),
    truncated,
  };
}

export async function executeWebFetch(
  params: { url: string; maxChars?: number; timeoutMs?: number },
  opts: { fetchImpl?: FetchLike; dnsLookup?: DnsLookupFn; signal?: AbortSignal } = {},
): Promise<{ url: string; status: number; contentType: string; content: string; truncated: boolean }> {
  const fetchImpl = opts.fetchImpl ?? globalThis.fetch;
  const dnsLookup = opts.dnsLookup ?? dnsLookupDefault;
  const maxChars = clampInt(params.maxChars, DEFAULT_WEB_FETCH_MAX_CHARS, 256, MAX_WEB_FETCH_CHARS);
  const timeoutMs = clampInt(params.timeoutMs, DEFAULT_WEB_FETCH_TIMEOUT_MS, 1_000, MAX_WEB_FETCH_TIMEOUT_MS);

  let currentUrl = await assertSafeFetchUrl(params.url, dnsLookup);

  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(new Error(`web_fetch timed out after ${timeoutMs}ms`)), timeoutMs);
  timer.unref?.();
  const onOuterAbort = () => controller.abort(opts.signal?.reason ?? new Error("Operation aborted"));
  if (opts.signal) {
    if (opts.signal.aborted) {
      clearTimeout(timer);
      throw new Error("Operation aborted");
    }
    opts.signal.addEventListener("abort", onOuterAbort, { once: true });
  }

  try {
    for (let redirectCount = 0; redirectCount <= MAX_WEB_FETCH_REDIRECTS; redirectCount += 1) {
      const response = await fetchImpl(currentUrl.toString(), {
        method: "GET",
        redirect: "manual",
        signal: controller.signal,
        headers: {
          "User-Agent": "NousPiAcp/0.9 (+https://github.com/dawnforge2026/nous)",
          Accept: "text/html,application/xhtml+xml,text/markdown,text/plain,application/json;q=0.9,*/*;q=0.5",
        },
      });

      if (
        response.status === 301 ||
        response.status === 302 ||
        response.status === 303 ||
        response.status === 307 ||
        response.status === 308
      ) {
        const location = response.headers.get("location");
        if (!location) {
          throw new Error(`Redirect (${response.status}) without Location header from ${currentUrl.toString()}`);
        }
        if (redirectCount >= MAX_WEB_FETCH_REDIRECTS) {
          throw new Error(`Too many redirects (>${MAX_WEB_FETCH_REDIRECTS}) while fetching ${params.url}`);
        }
        const nextRaw = new URL(location, currentUrl).toString();
        // Re-validate every redirect hop against SSRF!
        currentUrl = await assertSafeFetchUrl(nextRaw, dnsLookup);
        continue;
      }

      const contentType = (response.headers.get("content-type") ?? "text/plain").trim();
      const maxReadBytes = Math.min(MAX_WEB_FETCH_RESPONSE_BYTES, Math.max(maxChars * 4, 65_536));
      const { text: rawBody, truncated: bodyByteTruncated } = await readBoundedResponseText(
        response,
        maxReadBytes,
      );

      if (!response.ok) {
        throw new Error(`HTTP ${response.status} ${response.statusText} fetching ${currentUrl.toString()}`);
      }

      const lowerCt = contentType.toLowerCase();
      const extracted =
        lowerCt.includes("text/html") || lowerCt.includes("application/xhtml+xml")
          ? htmlToMarkdown(rawBody)
          : rawBody;

      const truncated = bodyByteTruncated || extracted.length > maxChars;
      const boundedContent =
        extracted.length > maxChars
          ? `${extracted.slice(0, maxChars)}\n\n[...truncated to ${maxChars} chars]`
          : bodyByteTruncated
            ? `${extracted}\n\n[...response truncated at byte limit]`
            : extracted;

      return {
        url: currentUrl.toString(),
        status: response.status,
        contentType,
        content: boundedContent,
        truncated,
      };
    }

    throw new Error(`Too many redirects while fetching ${params.url}`);
  } finally {
    clearTimeout(timer);
    if (opts.signal) {
      opts.signal.removeEventListener("abort", onOuterAbort);
    }
  }
}

export interface WebSearchResultItem {
  title: string;
  url: string;
  snippet: string;
}

/**
 * Loads `webSearch` configuration from `<agentDir>/settings.json`, validated by `PiWebSearchConfigSchema`.
 */
export function loadPiWebSearchConfig(agentDir: string): PiWebSearchConfig {
  const settingsPath = join(resolve(agentDir), "settings.json");
  if (!existsSync(settingsPath)) {
    return PiWebSearchConfigSchema.parse({});
  }
  try {
    const raw = readFileSync(settingsPath, "utf-8").replace(/^\uFEFF/, "");
    const parsed = JSON.parse(raw) as { webSearch?: unknown };
    if (!parsed || typeof parsed !== "object" || parsed.webSearch === undefined) {
      return PiWebSearchConfigSchema.parse({});
    }
    const validated = PiWebSearchConfigSchema.safeParse(parsed.webSearch);
    return validated.success ? validated.data : PiWebSearchConfigSchema.parse({});
  } catch {
    return PiWebSearchConfigSchema.parse({});
  }
}

function unwrapDuckDuckGoHref(rawHref: string): string {
  const decoded = decodeHtmlEntities(rawHref.trim());
  const normalized = decoded.startsWith("//") ? `https:${decoded}` : decoded;
  try {
    const u = new URL(normalized, "https://html.duckduckgo.com");
    const uddg = u.searchParams.get("uddg");
    if (uddg && /^https?:\/\//i.test(uddg)) {
      return uddg;
    }
    return u.toString();
  } catch {
    return decoded;
  }
}

/**
 * Pure-TS parser for DuckDuckGo HTML lite search results.
 * Never attempts to bypass CAPTCHAs or anti-bot challenges; returns a structured diagnostic instead.
 */
export function parseDuckDuckGoHtmlResults(
  html: string,
  maxResults: number = DEFAULT_WEB_SEARCH_MAX_RESULTS,
): { results: WebSearchResultItem[]; blockedReason?: string } {
  if (
    /anomaly-modal|captcha|challenge-form|botnet|unfortunately, bots use duckduckgo/i.test(html)
  ) {
    return {
      results: [],
      blockedReason:
        "DuckDuckGo returned an anti-bot/CAPTCHA challenge; configure a search provider (brave, tavily, searxng, custom) in settings.json.",
    };
  }

  const limit = clampInt(maxResults, DEFAULT_WEB_SEARCH_MAX_RESULTS, 1, MAX_WEB_SEARCH_RESULTS);
  const results: WebSearchResultItem[] = [];

  const linkRe =
    /<a\b[^>]*class=["'][^"']*\bresult__a\b[^"']*["'][^>]*href=["']([^"']+)["'][^>]*>([\s\S]*?)<\/a>/gi;
  const snippetRe =
    /<(?:a|div|span)\b[^>]*class=["'][^"']*\bresult__snippet\b[^"']*["'][^>]*>([\s\S]*?)<\/(?:a|div|span)>/gi;

  const links: Array<{ href: string; title: string; endIndex: number }> = [];
  let m: RegExpExecArray | null;
  while ((m = linkRe.exec(html)) !== null) {
    const href = unwrapDuckDuckGoHref(m[1]!);
    const title = decodeHtmlEntities(m[2]!.replace(/<[^>]+>/g, " ")).replace(/\s+/g, " ").trim();
    if (title && /^https?:\/\//i.test(href)) {
      links.push({ href, title, endIndex: linkRe.lastIndex });
    }
  }

  const snippets: Array<{ text: string; startIndex: number }> = [];
  while ((m = snippetRe.exec(html)) !== null) {
    const text = decodeHtmlEntities(m[1]!.replace(/<[^>]+>/g, " ")).replace(/\s+/g, " ").trim();
    snippets.push({ text, startIndex: m.index });
  }

  for (let i = 0; i < links.length && results.length < limit; i += 1) {
    const link = links[i]!;
    const nextLinkPos = i + 1 < links.length ? links[i + 1]!.endIndex : html.length;
    const matchedSnippet = snippets.find(
      (s) => s.startIndex >= link.endIndex && s.startIndex < nextLinkPos,
    );
    results.push({
      title: link.title,
      url: link.href,
      snippet: matchedSnippet?.text ?? "",
    });
  }

  return { results };
}

export async function executeWebSearch(
  params: { query: string; maxResults?: number },
  opts: {
    agentDir: string;
    configOverride?: PiWebSearchConfig;
    fetchImpl?: FetchLike;
    env?: NodeJS.ProcessEnv;
    signal?: AbortSignal;
  },
): Promise<{
  provider: string;
  query: string;
  enabled: boolean;
  results: WebSearchResultItem[];
  error?: string;
}> {
  const config = opts.configOverride ?? loadPiWebSearchConfig(opts.agentDir);
  const query = params.query.trim();
  const maxResults = clampInt(params.maxResults, DEFAULT_WEB_SEARCH_MAX_RESULTS, 1, MAX_WEB_SEARCH_RESULTS);

  if (!config.enabled) {
    return {
      provider: config.provider,
      query,
      enabled: false,
      results: [],
      error: "web_search is disabled (webSearch.enabled = false in settings.json).",
    };
  }

  const fetchImpl = opts.fetchImpl ?? globalThis.fetch;
  const env = opts.env ?? process.env;
  const timeoutMs = config.timeoutMs ?? DEFAULT_WEB_SEARCH_TIMEOUT_MS;

  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(new Error(`web_search timed out after ${timeoutMs}ms`)), timeoutMs);
  timer.unref?.();
  const onOuterAbort = () => controller.abort(opts.signal?.reason ?? new Error("Operation aborted"));
  if (opts.signal) {
    if (opts.signal.aborted) {
      clearTimeout(timer);
      throw new Error("Operation aborted");
    }
    opts.signal.addEventListener("abort", onOuterAbort, { once: true });
  }

  try {
    if (config.provider === "duckduckgo") {
      const endpoint = config.endpoint ?? "https://html.duckduckgo.com/html/";
      const url = new URL(endpoint);
      url.searchParams.set("q", query);
      const res = await fetchImpl(url.toString(), {
        method: "GET",
        signal: controller.signal,
        headers: {
          "User-Agent": "NousPiAcp/0.9 (+https://github.com/dawnforge2026/nous)",
          Accept: "text/html",
        },
      });
      if (res.status === 202 || res.status === 403 || res.status === 429) {
        return {
          provider: "duckduckgo",
          query,
          enabled: true,
          results: [],
          error: `DuckDuckGo search rate-limited or blocked (HTTP ${res.status}); configure brave, tavily, searxng, or custom in settings.json.`,
        };
      }
      if (!res.ok) {
        return {
          provider: "duckduckgo",
          query,
          enabled: true,
          results: [],
          error: `DuckDuckGo search returned HTTP ${res.status}.`,
        };
      }
      const { text: html } = await readBoundedResponseText(res, 512 * 1024);
      const parsed = parseDuckDuckGoHtmlResults(html, maxResults);
      return {
        provider: "duckduckgo",
        query,
        enabled: true,
        results: parsed.results,
        ...(parsed.blockedReason ? { error: parsed.blockedReason } : {}),
      };
    }

    if (config.provider === "brave") {
      const envKey = config.apiKeyEnv ?? "BRAVE_API_KEY";
      const apiKey = env[envKey]?.trim();
      if (!apiKey) {
        return {
          provider: "brave",
          query,
          enabled: true,
          results: [],
          error: `Brave search requires environment variable "${envKey}" to be set.`,
        };
      }
      const url = new URL(config.endpoint ?? "https://api.search.brave.com/res/v1/web/search");
      url.searchParams.set("q", query);
      url.searchParams.set("count", String(maxResults));
      const res = await fetchImpl(url.toString(), {
        method: "GET",
        signal: controller.signal,
        headers: {
          Accept: "application/json",
          "X-Subscription-Token": apiKey,
        },
      });
      if (!res.ok) {
        return {
          provider: "brave",
          query,
          enabled: true,
          results: [],
          error: `Brave search failed with HTTP ${res.status}.`,
        };
      }
      const data = (await res.json()) as {
        web?: { results?: Array<{ title?: unknown; url?: unknown; description?: unknown }> };
      };
      const results: WebSearchResultItem[] = (data.web?.results ?? [])
        .slice(0, maxResults)
        .map((r) => ({
          title: typeof r.title === "string" ? r.title : "",
          url: typeof r.url === "string" ? r.url : "",
          snippet: typeof r.description === "string" ? r.description : "",
        }))
        .filter((r) => r.title && r.url);
      return { provider: "brave", query, enabled: true, results };
    }

    if (config.provider === "tavily") {
      const envKey = config.apiKeyEnv ?? "TAVILY_API_KEY";
      const apiKey = env[envKey]?.trim();
      if (!apiKey) {
        return {
          provider: "tavily",
          query,
          enabled: true,
          results: [],
          error: `Tavily search requires environment variable "${envKey}" to be set.`,
        };
      }
      const res = await fetchImpl(config.endpoint ?? "https://api.tavily.com/search", {
        method: "POST",
        signal: controller.signal,
        headers: {
          "Content-Type": "application/json",
          Accept: "application/json",
        },
        body: JSON.stringify({
          api_key: apiKey,
          query,
          max_results: maxResults,
        }),
      });
      if (!res.ok) {
        return {
          provider: "tavily",
          query,
          enabled: true,
          results: [],
          error: `Tavily search failed with HTTP ${res.status}.`,
        };
      }
      const data = (await res.json()) as {
        results?: Array<{ title?: unknown; url?: unknown; content?: unknown }>;
      };
      const results: WebSearchResultItem[] = (data.results ?? [])
        .slice(0, maxResults)
        .map((r) => ({
          title: typeof r.title === "string" ? r.title : "",
          url: typeof r.url === "string" ? r.url : "",
          snippet: typeof r.content === "string" ? r.content : "",
        }))
        .filter((r) => r.title && r.url);
      return { provider: "tavily", query, enabled: true, results };
    }

    if (config.provider === "searxng" || config.provider === "custom") {
      if (!config.endpoint) {
        return {
          provider: config.provider,
          query,
          enabled: true,
          results: [],
          error: `${config.provider} search requires webSearch.endpoint in settings.json.`,
        };
      }
      const url = new URL(config.endpoint);
      url.searchParams.set("q", query);
      if (config.provider === "searxng") {
        url.searchParams.set("format", "json");
      } else {
        url.searchParams.set("limit", String(maxResults));
      }
      const headers: Record<string, string> = { Accept: "application/json" };
      if (config.apiKeyEnv) {
        const apiKey = env[config.apiKeyEnv]?.trim();
        if (apiKey) {
          headers.Authorization = `Bearer ${apiKey}`;
        }
      }
      const res = await fetchImpl(url.toString(), {
        method: "GET",
        signal: controller.signal,
        headers,
      });
      if (!res.ok) {
        return {
          provider: config.provider,
          query,
          enabled: true,
          results: [],
          error: `${config.provider} search failed with HTTP ${res.status}.`,
        };
      }
      const data = (await res.json()) as {
        results?: Array<Record<string, unknown>>;
        items?: Array<Record<string, unknown>>;
      };
      const rawItems = Array.isArray(data.results)
        ? data.results
        : Array.isArray(data.items)
          ? data.items
          : [];
      const results: WebSearchResultItem[] = rawItems
        .slice(0, maxResults)
        .map((r) => ({
          title: typeof r.title === "string" ? r.title : "",
          url:
            typeof r.url === "string"
              ? r.url
              : typeof r.link === "string"
                ? r.link
                : "",
          snippet:
            typeof r.snippet === "string"
              ? r.snippet
              : typeof r.content === "string"
                ? r.content
                : typeof r.description === "string"
                  ? r.description
                  : "",
        }))
        .filter((r) => r.title && r.url);
      return { provider: config.provider, query, enabled: true, results };
    }

    return {
      provider: config.provider,
      query,
      enabled: true,
      results: [],
      error: `Unsupported search provider "${String(config.provider)}".`,
    };
  } catch (err) {
    return {
      provider: config.provider,
      query,
      enabled: true,
      results: [],
      error: `web_search failed (${config.provider}): ${err instanceof Error ? err.message : String(err)}`,
    };
  } finally {
    clearTimeout(timer);
    if (opts.signal) {
      opts.signal.removeEventListener("abort", onOuterAbort);
    }
  }
}

// =============================================================================
// Pure-TS Bounded ZIP Reader & Document Extractors (.docx, .xlsx, .pptx, .pdf)
// =============================================================================

interface ZipCentralEntry {
  name: string;
  method: number;
  compressedSize: number;
  uncompressedSize: number;
  localHeaderOffset: number;
}

/**
 * Pure-TS ZIP central directory reader with strict zip-bomb uncompressed byte ceiling (<= 32 MB).
 */
export function readBoundedZipEntries(
  buffer: Buffer,
  maxTotalUncompressedBytes: number = MAX_DOCUMENT_UNCOMPRESSED_BYTES,
): Map<string, Buffer> {
  // Locate End of Central Directory (EOCD) signature 0x06054b50 from tail
  const minOffset = Math.max(0, buffer.length - 65_557);
  let eocdOffset = -1;
  for (let i = buffer.length - 22; i >= minOffset; i -= 1) {
    if (buffer.readUInt32LE(i) === 0x06054b50) {
      const commentLen = buffer.readUInt16LE(i + 20);
      if (i + 22 + commentLen === buffer.length) {
        eocdOffset = i;
        break;
      }
    }
  }
  if (eocdOffset < 0) {
    throw new Error("Invalid ZIP archive: End of Central Directory not found.");
  }

  const totalEntries = buffer.readUInt16LE(eocdOffset + 10);
  const centralDirSize = buffer.readUInt32LE(eocdOffset + 12);
  const centralDirOffset = buffer.readUInt32LE(eocdOffset + 16);

  if (totalEntries > MAX_ZIP_ENTRIES) {
    throw new Error(`ZIP archive exceeds maximum entry count (${totalEntries} > ${MAX_ZIP_ENTRIES}).`);
  }
  if (centralDirOffset + centralDirSize > buffer.length) {
    throw new Error("Invalid ZIP archive: central directory extends past end of file.");
  }

  const entries: ZipCentralEntry[] = [];
  let declaredTotalUncompressed = 0;
  let pos = centralDirOffset;
  const cdEnd = centralDirOffset + centralDirSize;

  for (let i = 0; i < totalEntries && pos + 46 <= cdEnd; i += 1) {
    if (buffer.readUInt32LE(pos) !== 0x02014b50) {
      throw new Error("Invalid ZIP archive: malformed Central Directory File Header.");
    }
    const method = buffer.readUInt16LE(pos + 10);
    const compressedSize = buffer.readUInt32LE(pos + 20);
    const uncompressedSize = buffer.readUInt32LE(pos + 24);
    const nameLen = buffer.readUInt16LE(pos + 28);
    const extraLen = buffer.readUInt16LE(pos + 30);
    const commentLen = buffer.readUInt16LE(pos + 32);
    const localHeaderOffset = buffer.readUInt32LE(pos + 42);

    const headerEnd = pos + 46 + nameLen + extraLen + commentLen;
    if (headerEnd > cdEnd) {
      throw new Error("Invalid ZIP archive: truncated Central Directory entry.");
    }

    const name = buffer.subarray(pos + 46, pos + 46 + nameLen).toString("utf-8").replace(/\\/g, "/");
    pos = headerEnd;

    if (name.startsWith("/") || name.split("/").includes("..")) {
      throw new Error(`Unsafe ZIP entry path rejected: "${name}".`);
    }

    declaredTotalUncompressed += uncompressedSize;
    if (
      uncompressedSize > maxTotalUncompressedBytes ||
      declaredTotalUncompressed > maxTotalUncompressedBytes
    ) {
      throw new Error(
        `Zip-bomb protection triggered: uncompressed archive size exceeds ${maxTotalUncompressedBytes} bytes.`,
      );
    }

    entries.push({
      name,
      method,
      compressedSize,
      uncompressedSize,
      localHeaderOffset,
    });
  }

  const out = new Map<string, Buffer>();
  let actualTotalUncompressed = 0;

  for (const entry of entries) {
    if (entry.name.endsWith("/")) continue;
    const lh = entry.localHeaderOffset;
    if (lh + 30 > buffer.length || buffer.readUInt32LE(lh) !== 0x04034b50) {
      throw new Error(`Invalid ZIP archive: malformed local file header for "${entry.name}".`);
    }
    const localNameLen = buffer.readUInt16LE(lh + 26);
    const localExtraLen = buffer.readUInt16LE(lh + 28);
    const dataStart = lh + 30 + localNameLen + localExtraLen;
    const dataEnd = dataStart + entry.compressedSize;
    if (dataEnd > buffer.length) {
      throw new Error(`Invalid ZIP archive: truncated data for "${entry.name}".`);
    }
    const rawSlice = buffer.subarray(dataStart, dataEnd);
    const remainingBudget = maxTotalUncompressedBytes - actualTotalUncompressed;
    if (remainingBudget < 0) {
      throw new Error(
        `Zip-bomb protection triggered: extracted bytes exceed ${maxTotalUncompressedBytes} bytes.`,
      );
    }

    let content: Buffer;
    if (entry.method === 0) {
      if (rawSlice.length > remainingBudget) {
        throw new Error(
          `Zip-bomb protection triggered: entry "${entry.name}" exceeds remaining byte budget.`,
        );
      }
      content = Buffer.from(rawSlice);
    } else if (entry.method === 8) {
      try {
        content = inflateRawSync(rawSlice, { maxOutputLength: remainingBudget });
      } catch (err) {
        const msg = err instanceof Error ? err.message : String(err);
        const code = (err as NodeJS.ErrnoException)?.code ?? "";
        if (
          code === "ERR_BUFFER_TOO_LARGE" ||
          /maxOutputLength|output length|Buffer larger than/i.test(msg)
        ) {
          throw new Error(
            `Zip-bomb protection triggered: inflated "${entry.name}" exceeds ${maxTotalUncompressedBytes} bytes.`,
          );
        }
        throw new Error(`Failed to inflate ZIP entry "${entry.name}": ${msg}`);
      }
    } else {
      continue;
    }

    actualTotalUncompressed += content.length;
    if (actualTotalUncompressed > maxTotalUncompressedBytes) {
      throw new Error(
        `Zip-bomb protection triggered: total extracted size exceeds ${maxTotalUncompressedBytes} bytes.`,
      );
    }
    out.set(entry.name, content);
  }

  return out;
}

function decodeXmlEntities(text: string): string {
  return decodeHtmlEntities(text);
}

function extractWordParagraphText(pXml: string): string {
  const normalized = pXml
    .replace(/<w:tab\b[^>]*\/>/g, "\t")
    .replace(/<w:br\b[^>]*\/>/g, "\n")
    .replace(/<w:cr\b[^>]*\/>/g, "\n");
  const runs: string[] = [];
  const tRe = /<w:t\b[^>]*>([\s\S]*?)<\/w:t>/g;
  let m: RegExpExecArray | null;
  while ((m = tRe.exec(normalized)) !== null) {
    runs.push(decodeXmlEntities(m[1]!));
  }
  return runs.join("");
}

function extractDocxText(entries: Map<string, Buffer>, startPage?: number, endPage?: number): string {
  const docBuf = entries.get("word/document.xml");
  if (!docBuf) {
    throw new Error("Invalid .docx file: word/document.xml not found.");
  }
  const xml = docBuf.toString("utf-8");
  const bodyMatch = /<w:body\b[^>]*>([\s\S]*?)<\/w:body>/.exec(xml);
  const bodyXml = bodyMatch?.[1] ?? xml;

  // Walk top-level <w:p> and <w:tbl> blocks in document order
  const pages: string[][] = [[]];
  const blockRe = /<w:tbl\b[^>]*>[\s\S]*?<\/w:tbl>|<w:p\b[^>]*>[\s\S]*?<\/w:p>/g;
  let m: RegExpExecArray | null;
  while ((m = blockRe.exec(bodyXml)) !== null) {
    const block = m[0]!;
    if (block.startsWith("<w:tbl")) {
      const rows: string[][] = [];
      const trRe = /<w:tr\b[^>]*>([\s\S]*?)<\/w:tr>/g;
      let trMatch: RegExpExecArray | null;
      while ((trMatch = trRe.exec(block)) !== null) {
        const cells: string[] = [];
        const tcRe = /<w:tc\b[^>]*>([\s\S]*?)<\/w:tc>/g;
        let tcMatch: RegExpExecArray | null;
        while ((tcMatch = tcRe.exec(trMatch[1]!)) !== null) {
          const paras: string[] = [];
          const pRe = /<w:p\b[^>]*>([\s\S]*?)<\/w:p>/g;
          let pMatch: RegExpExecArray | null;
          while ((pMatch = pRe.exec(tcMatch[1]!)) !== null) {
            const pt = extractWordParagraphText(pMatch[0]!).trim();
            if (pt) paras.push(pt);
          }
          cells.push(paras.join(" ").replace(/\|/g, "\\|"));
        }
        if (cells.length > 0) rows.push(cells);
      }
      if (rows.length > 0) {
        const colCount = Math.max(...rows.map((r) => r.length));
        const padded = rows.map((r) => [...r, ...new Array<string>(colCount - r.length).fill("")]);
        const mdLines = [
          `| ${padded[0]!.join(" | ")} |`,
          `| ${new Array<string>(colCount).fill("---").join(" | ")} |`,
          ...padded.slice(1).map((r) => `| ${r.join(" | ")} |`),
        ];
        pages[pages.length - 1]!.push(mdLines.join("\n"));
      }
    } else {
      const hasPageBreak =
        /<w:br\b[^>]*w:type=["']page["'][^>]*\/>|<w:lastRenderedPageBreak\b[^>]*\/>/.test(block);
      const text = extractWordParagraphText(block).trim();
      if (text) {
        pages[pages.length - 1]!.push(text);
      }
      if (hasPageBreak) {
        pages.push([]);
      }
    }
  }

  const nonEmptyPages = pages.filter((p) => p.length > 0);
  if (nonEmptyPages.length === 0) return "";
  const fromIdx = startPage ? Math.max(0, Math.trunc(startPage) - 1) : 0;
  const toIdx = endPage ? Math.min(nonEmptyPages.length, Math.trunc(endPage)) : nonEmptyPages.length;
  return nonEmptyPages
    .slice(fromIdx, toIdx)
    .map((p) => p.join("\n\n"))
    .join("\n\n---\n\n");
}

function columnLettersToIndex(letters: string): number {
  let idx = 0;
  for (const ch of letters.toUpperCase()) {
    idx = idx * 26 + (ch.charCodeAt(0) - 64);
  }
  return Math.max(0, idx - 1);
}

function extractXlsxText(entries: Map<string, Buffer>, requestedSheet?: string): string {
  // Parse shared strings if present
  const sharedStrings: string[] = [];
  const ssBuf = entries.get("xl/sharedStrings.xml");
  if (ssBuf) {
    const ssXml = ssBuf.toString("utf-8");
    const siRe = /<si\b[^>]*>([\s\S]*?)<\/si>/g;
    let siMatch: RegExpExecArray | null;
    while ((siMatch = siRe.exec(ssXml)) !== null) {
      const tRe = /<t\b[^>]*>([\s\S]*?)<\/t>/g;
      const parts: string[] = [];
      let tMatch: RegExpExecArray | null;
      while ((tMatch = tRe.exec(siMatch[1]!)) !== null) {
        parts.push(decodeXmlEntities(tMatch[1]!));
      }
      sharedStrings.push(parts.join(""));
    }
  }

  // Parse workbook relationships (rId -> target path)
  const relTargets = new Map<string, string>();
  const relsBuf = entries.get("xl/_rels/workbook.xml.rels");
  if (relsBuf) {
    const relsXml = relsBuf.toString("utf-8");
    const relRe = /<Relationship\b([^>]+?)\/?>/g;
    let rm: RegExpExecArray | null;
    while ((rm = relRe.exec(relsXml)) !== null) {
      const attrs = rm[1]!;
      const id = /\bId=["']([^"']+)["']/.exec(attrs)?.[1];
      const target = /\bTarget=["']([^"']+)["']/.exec(attrs)?.[1];
      if (id && target) {
        const cleanTarget = target.replace(/^\/+/, "");
        relTargets.set(id, cleanTarget.startsWith("xl/") ? cleanTarget : `xl/${cleanTarget}`);
      }
    }
  }

  // Discover sheets from workbook.xml
  const sheets: Array<{ name: string; path: string }> = [];
  const wbBuf = entries.get("xl/workbook.xml");
  if (wbBuf) {
    const wbXml = wbBuf.toString("utf-8");
    const sheetRe = /<sheet\b([^>]+?)\/?>/g;
    let sm: RegExpExecArray | null;
    let idx = 1;
    while ((sm = sheetRe.exec(wbXml)) !== null) {
      const attrs = sm[1]!;
      const name = decodeXmlEntities(/\bname=["']([^"']+)["']/.exec(attrs)?.[1] ?? `Sheet${idx}`);
      const rId = /\br:id=["']([^"']+)["']/.exec(attrs)?.[1];
      const targetPath = (rId ? relTargets.get(rId) : undefined) ?? `xl/worksheets/sheet${idx}.xml`;
      sheets.push({ name, path: targetPath });
      idx += 1;
    }
  }

  if (sheets.length === 0) {
    const fallbackPaths = [...entries.keys()]
      .filter((k) => /^xl\/worksheets\/sheet\d+\.xml$/i.test(k))
      .sort((a, b) => {
        const na = Number(/sheet(\d+)\.xml/i.exec(a)?.[1] ?? 0);
        const nb = Number(/sheet(\d+)\.xml/i.exec(b)?.[1] ?? 0);
        return na - nb;
      });
    for (let i = 0; i < fallbackPaths.length; i += 1) {
      sheets.push({ name: `Sheet${i + 1}`, path: fallbackPaths[i]! });
    }
  }

  if (sheets.length === 0) {
    throw new Error("Invalid .xlsx file: no worksheets found.");
  }

  let selected = sheets[0]!;
  if (requestedSheet && requestedSheet.trim()) {
    const wanted = requestedSheet.trim().toLowerCase();
    const byName = sheets.find((s) => s.name.toLowerCase() === wanted);
    if (byName) {
      selected = byName;
    } else if (/^\d+$/.test(wanted)) {
      const byIdx = sheets[Number.parseInt(wanted, 10) - 1];
      if (!byIdx) {
        throw new Error(
          `Worksheet "${requestedSheet}" not found. Available sheets: ${sheets.map((s) => s.name).join(", ")}`,
        );
      }
      selected = byIdx;
    } else {
      throw new Error(
        `Worksheet "${requestedSheet}" not found. Available sheets: ${sheets.map((s) => s.name).join(", ")}`,
      );
    }
  }

  const sheetBuf = entries.get(selected.path);
  if (!sheetBuf) {
    throw new Error(`Worksheet XML "${selected.path}" not found inside .xlsx archive.`);
  }

  const sheetXml = sheetBuf.toString("utf-8");
  const rows: string[][] = [];
  const rowRe = /<row\b[^>]*>([\s\S]*?)<\/row>/g;
  let rowMatch: RegExpExecArray | null;
  while ((rowMatch = rowRe.exec(sheetXml)) !== null) {
    const rowCells: string[] = [];
    const cellRe = /<c\b([^>]*)(?:\/>|>([\s\S]*?)<\/c>)/g;
    let cellMatch: RegExpExecArray | null;
    while ((cellMatch = cellRe.exec(rowMatch[1]!)) !== null) {
      const attrs = cellMatch[1] ?? "";
      const inner = cellMatch[2] ?? "";
      const refAttr = /\br=["']([A-Z]+)\d+["']/i.exec(attrs)?.[1];
      const cellType = /\bt=["']([^"']+)["']/.exec(attrs)?.[1] ?? "";
      const colIdx = refAttr ? columnLettersToIndex(refAttr) : rowCells.length;

      let value = "";
      if (cellType === "s") {
        const vMatch = /<v\b[^>]*>([\s\S]*?)<\/v>/.exec(inner);
        const sIdx = vMatch?.[1] ? Number.parseInt(vMatch[1].trim(), 10) : -1;
        value = sIdx >= 0 && sIdx < sharedStrings.length ? sharedStrings[sIdx]! : "";
      } else if (cellType === "inlineStr") {
        const tRe = /<t\b[^>]*>([\s\S]*?)<\/t>/g;
        const parts: string[] = [];
        let tm: RegExpExecArray | null;
        while ((tm = tRe.exec(inner)) !== null) {
          parts.push(decodeXmlEntities(tm[1]!));
        }
        value = parts.join("");
      } else if (cellType === "b") {
        const vMatch = /<v\b[^>]*>([\s\S]*?)<\/v>/.exec(inner);
        value = vMatch?.[1]?.trim() === "1" ? "TRUE" : "FALSE";
      } else {
        const vMatch = /<v\b[^>]*>([\s\S]*?)<\/v>/.exec(inner);
        value = vMatch?.[1] ? decodeXmlEntities(vMatch[1].trim()) : "";
      }

      while (rowCells.length < colIdx) rowCells.push("");
      rowCells[colIdx] = value.replace(/\r?\n/g, " ").replace(/\|/g, "\\|");
    }
    if (rowCells.some((c) => c.length > 0)) {
      rows.push(rowCells);
    }
  }

  const headerLines = [
    `Sheets: ${sheets.map((s) => s.name).join(", ")}`,
    `Active Sheet: ${selected.name}`,
    "",
  ];

  if (rows.length === 0) {
    return `${headerLines.join("\n")}(empty worksheet)`;
  }

  const colCount = Math.max(...rows.map((r) => r.length));
  const padded = rows.map((r) => [...r, ...new Array<string>(colCount - r.length).fill("")]);
  const mdLines = [
    `| ${padded[0]!.join(" | ")} |`,
    `| ${new Array<string>(colCount).fill("---").join(" | ")} |`,
    ...padded.slice(1).map((r) => `| ${r.join(" | ")} |`),
  ];

  return `${headerLines.join("\n")}${mdLines.join("\n")}`;
}

function extractPptxText(entries: Map<string, Buffer>, startPage?: number, endPage?: number): string {
  const slideEntries = [...entries.entries()]
    .map(([name, buf]) => {
      const m = /^ppt\/slides\/slide(\d+)\.xml$/i.exec(name);
      return m?.[1] ? { num: Number.parseInt(m[1], 10), buf } : null;
    })
    .filter((x): x is { num: number; buf: Buffer } => x !== null)
    .sort((a, b) => a.num - b.num);

  if (slideEntries.length === 0) {
    throw new Error("Invalid .pptx file: no ppt/slides/slide*.xml entries found.");
  }

  const minSlide = startPage ? Math.max(1, Math.trunc(startPage)) : 1;
  const maxSlide = endPage ? Math.max(minSlide, Math.trunc(endPage)) : Number.MAX_SAFE_INTEGER;

  const sections: string[] = [];
  for (const slide of slideEntries) {
    if (slide.num < minSlide || slide.num > maxSlide) continue;
    const xml = slide.buf.toString("utf-8");
    const paragraphs: string[] = [];
    const pRe = /<a:p\b[^>]*>([\s\S]*?)<\/a:p>/g;
    let pm: RegExpExecArray | null;
    while ((pm = pRe.exec(xml)) !== null) {
      const tRe = /<a:t\b[^>]*>([\s\S]*?)<\/a:t>/g;
      const runs: string[] = [];
      let tm: RegExpExecArray | null;
      while ((tm = tRe.exec(pm[1]!)) !== null) {
        runs.push(decodeXmlEntities(tm[1]!));
      }
      const line = runs.join("").trim();
      if (line) paragraphs.push(line);
    }
    sections.push(`## Slide ${slide.num}\n${paragraphs.join("\n")}`);
  }

  return sections.join("\n\n");
}

function unescapePdfLiteral(raw: string): string {
  let out = "";
  for (let i = 0; i < raw.length; i += 1) {
    const ch = raw[i]!;
    if (ch !== "\\") {
      out += ch;
      continue;
    }
    i += 1;
    if (i >= raw.length) break;
    const next = raw[i]!;
    if (next === "n") out += "\n";
    else if (next === "r") out += "\r";
    else if (next === "t") out += "\t";
    else if (next === "b") out += "\b";
    else if (next === "f") out += "\f";
    else if (next === "(" || next === ")" || next === "\\") out += next;
    else if (next === "\r" || next === "\n") {
      if (next === "\r" && raw[i + 1] === "\n") i += 1;
    } else if (/[0-7]/.test(next)) {
      let oct = next;
      for (let k = 0; k < 2 && i + 1 < raw.length && /[0-7]/.test(raw[i + 1]!); k += 1) {
        i += 1;
        oct += raw[i]!;
      }
      out += String.fromCharCode(Number.parseInt(oct, 8) & 0xff);
    } else {
      out += next;
    }
  }
  return out;
}

function decodePdfHexString(hex: string): string {
  const clean = hex.replace(/\s+/g, "");
  const padded = clean.length % 2 === 1 ? `${clean}0` : clean;
  const bytes = Buffer.from(padded, "hex");
  if (bytes.length >= 2 && bytes[0] === 0xfe && bytes[1] === 0xff) {
    // UTF-16BE BOM
    let out = "";
    for (let i = 2; i + 1 < bytes.length; i += 2) {
      out += String.fromCharCode((bytes[i]! << 8) | bytes[i + 1]!);
    }
    return out;
  }
  return bytes.toString("latin1");
}

function extractTextFromPdfContentStream(content: string): string {
  const lines: string[] = [];
  const btRe = /BT\b([\s\S]*?)\bET/g;
  let btMatch: RegExpExecArray | null;

  while ((btMatch = btRe.exec(content)) !== null) {
    const block = btMatch[1]!;
    const tokens: string[] = [];
    let i = 0;
    while (i < block.length) {
      const ch = block[i]!;
      if (ch === "(") {
        let depth = 1;
        let literal = "";
        i += 1;
        while (i < block.length && depth > 0) {
          const c = block[i]!;
          if (c === "\\") {
            literal += c;
            if (i + 1 < block.length) {
              i += 1;
              literal += block[i]!;
            }
          } else if (c === "(") {
            depth += 1;
            literal += c;
          } else if (c === ")") {
            depth -= 1;
            if (depth > 0) literal += c;
          } else {
            literal += c;
          }
          i += 1;
        }
        tokens.push(unescapePdfLiteral(literal));
        continue;
      }
      if (ch === "<" && block[i + 1] !== "<") {
        const end = block.indexOf(">", i + 1);
        if (end > i) {
          tokens.push(decodePdfHexString(block.slice(i + 1, end)));
          i = end + 1;
          continue;
        }
      }
      if (ch === "T" && (block[i + 1] === "*" || block[i + 1] === "d" || block[i + 1] === "D")) {
        if (tokens.length > 0 && tokens[tokens.length - 1] !== "\n") {
          tokens.push("\n");
        }
        i += 2;
        continue;
      }
      i += 1;
    }
    const joined = tokens.join("").replace(/[ \t]+\n/g, "\n").trim();
    if (joined) lines.push(joined);
  }

  return lines.join("\n").trim();
}

/**
 * Pure-TS bounded PDF text/FlateDecode stream extractor (never exceeds 32 MB total inflated budget).
 */
export function extractPdfTextPureTs(
  buffer: Buffer,
  opts: { startPage?: number; endPage?: number } = {},
): string {
  const latin1 = buffer.toString("latin1");
  const pages: string[] = [];
  let totalInflated = 0;

  const streamRe = /stream\r?\n/g;
  let m: RegExpExecArray | null;
  while ((m = streamRe.exec(latin1)) !== null) {
    const streamStart = m.index + m[0].length;
    const endIdx = latin1.indexOf("endstream", streamStart);
    if (endIdx < 0) break;

    const dictLookback = latin1.slice(Math.max(0, m.index - 512), m.index);
    let streamEnd = endIdx;
    while (streamEnd > streamStart && (buffer[streamEnd - 1] === 0x0a || buffer[streamEnd - 1] === 0x0d)) {
      streamEnd -= 1;
    }
    const rawSlice = buffer.subarray(streamStart, streamEnd);
    const isFlate = /\/FlateDecode\b/.test(dictLookback);
    let decodedText = "";

    if (isFlate) {
      const remaining = MAX_DOCUMENT_UNCOMPRESSED_BYTES - totalInflated;
      if (remaining <= 0) break;
      try {
        const inflated = inflateSync(rawSlice, { maxOutputLength: remaining });
        totalInflated += inflated.length;
        decodedText = inflated.toString("latin1");
      } catch {
        // Ignore non-standard / image / encrypted streams
        continue;
      }
    } else {
      decodedText = rawSlice.toString("latin1");
    }

    if (decodedText.includes("BT") && decodedText.includes("ET")) {
      const extracted = extractTextFromPdfContentStream(decodedText);
      if (extracted) {
        pages.push(extracted);
      }
    }
    streamRe.lastIndex = endIdx + "endstream".length;
  }

  if (pages.length === 0) return "";
  const fromIdx = opts.startPage ? Math.max(0, Math.trunc(opts.startPage) - 1) : 0;
  const toIdx = opts.endPage ? Math.min(pages.length, Math.trunc(opts.endPage)) : pages.length;
  return pages.slice(fromIdx, toIdx).join("\n\n--- Page Break ---\n\n");
}

async function tryPdfToTextCli(
  absPath: string,
  opts: { startPage?: number; endPage?: number },
): Promise<string | null> {
  const args: string[] = [];
  if (typeof opts.startPage === "number" && Number.isFinite(opts.startPage) && opts.startPage >= 1) {
    args.push("-f", String(Math.trunc(opts.startPage)));
  }
  if (typeof opts.endPage === "number" && Number.isFinite(opts.endPage) && opts.endPage >= 1) {
    args.push("-l", String(Math.trunc(opts.endPage)));
  }
  args.push(absPath, "-");

  try {
    const { stdout } = await execFileAsync("pdftotext", args, {
      timeout: 10_000,
      maxBuffer: 2 * 1024 * 1024,
      windowsHide: true,
    });
    return typeof stdout === "string" && stdout.trim().length > 0 ? stdout.trim() : null;
  } catch {
    return null;
  }
}

export async function executeReadDocument(params: {
  path: string;
  cwd: string;
  startPage?: number;
  endPage?: number;
  sheet?: string;
  maxChars?: number;
}): Promise<{ path: string; format: string; content: string; truncated: boolean }> {
  const absPath = resolvePiToolPath(params.path, params.cwd);
  const st = await stat(absPath);
  if (!st.isFile()) {
    throw new Error(`Document path is not a regular file: "${params.path}"`);
  }
  if (st.size > MAX_DOCUMENT_FILE_BYTES) {
    throw new Error(
      `Document file exceeds maximum allowed size (${st.size} > ${MAX_DOCUMENT_FILE_BYTES} bytes).`,
    );
  }

  const maxChars = clampInt(params.maxChars, DEFAULT_DOC_MAX_CHARS, 256, MAX_DOC_CHARS);
  const ext = extname(absPath).toLowerCase();
  const buffer = await readFile(absPath);

  let extracted = "";
  if (ext === ".docx") {
    const entries = readBoundedZipEntries(buffer, MAX_DOCUMENT_UNCOMPRESSED_BYTES);
    extracted = extractDocxText(entries, params.startPage, params.endPage);
  } else if (ext === ".xlsx") {
    const entries = readBoundedZipEntries(buffer, MAX_DOCUMENT_UNCOMPRESSED_BYTES);
    extracted = extractXlsxText(entries, params.sheet);
  } else if (ext === ".pptx") {
    const entries = readBoundedZipEntries(buffer, MAX_DOCUMENT_UNCOMPRESSED_BYTES);
    extracted = extractPptxText(entries, params.startPage, params.endPage);
  } else if (ext === ".pdf") {
    extracted = extractPdfTextPureTs(buffer, {
      startPage: params.startPage,
      endPage: params.endPage,
    });
    if (!extracted.trim()) {
      const cliFallback = await tryPdfToTextCli(absPath, {
        startPage: params.startPage,
        endPage: params.endPage,
      });
      if (cliFallback) {
        extracted = cliFallback;
      } else {
        extracted =
          "[No extractable text found in PDF. The document may be scanned/image-only or use an unsupported font encoding.]";
      }
    }
  } else {
    throw new Error(
      `Unsupported document format "${ext || "(none)"}". Supported formats: .docx, .xlsx, .pptx, .pdf.`,
    );
  }

  const truncated = extracted.length > maxChars;
  const content = truncated
    ? `${extracted.slice(0, maxChars)}\n\n[...truncated to ${maxChars} chars]`
    : extracted;

  return {
    path: absPath,
    format: ext.slice(1),
    content,
    truncated,
  };
}

const WEB_FETCH_SCHEMA = {
  type: "object",
  properties: {
    url: { type: "string", description: "Public HTTP or HTTPS URL to fetch." },
    maxChars: {
      type: "number",
      description: "Maximum characters to return (default 20000, max 100000).",
    },
    timeoutMs: {
      type: "number",
      description: "Request timeout in milliseconds (default 15000, max 60000).",
    },
  },
  required: ["url"],
  additionalProperties: false,
} as unknown as ToolDefinition["parameters"];

const WEB_SEARCH_SCHEMA = {
  type: "object",
  properties: {
    query: { type: "string", description: "Search query string." },
    maxResults: {
      type: "number",
      description: "Maximum number of results to return (default 5, max 10).",
    },
  },
  required: ["query"],
  additionalProperties: false,
} as unknown as ToolDefinition["parameters"];

const READ_DOCUMENT_SCHEMA = {
  type: "object",
  properties: {
    path: {
      type: "string",
      description: "Path to a .docx, .xlsx, .pptx, or .pdf document.",
    },
    startPage: {
      type: "number",
      description: "Optional 1-indexed start page/slide number.",
    },
    endPage: {
      type: "number",
      description: "Optional 1-indexed end page/slide number (inclusive).",
    },
    sheet: {
      type: "string",
      description: "Optional worksheet name or 1-indexed number for .xlsx files.",
    },
    maxChars: {
      type: "number",
      description: "Maximum characters to return (default 24000, max 100000).",
    },
  },
  required: ["path"],
  additionalProperties: false,
} as unknown as ToolDefinition["parameters"];

/**
 * Extension 3: Zero-dependency SSRF-guarded `web_fetch`, pluggable `web_search`,
 * and bounded pure-TS `read_document` (.docx / .xlsx / .pptx / .pdf).
 */
export function createWebAndDocsExtension(options: WebAndDocsExtensionOptions): ExtensionFactory {
  return (pi) => {
    pi.registerTool({
      name: "web_fetch",
      label: "web_fetch",
      description:
        "Fetch a public HTTP(S) URL with strict SSRF protection (blocks loopback, private networks, cloud metadata, and unsafe redirects) and convert HTML to clean Markdown/text.",
      promptSnippet: "Fetch a public HTTP(S) URL and extract clean Markdown/text",
      parameters: WEB_FETCH_SCHEMA,
      async execute(_toolCallId, rawParams, signal) {
        const params = (rawParams ?? {}) as {
          url?: unknown;
          maxChars?: unknown;
          timeoutMs?: unknown;
        };
        const url = typeof params.url === "string" ? params.url.trim() : "";
        if (!url) {
          throw new Error("web_fetch requires a non-empty url");
        }
        const res = await executeWebFetch(
          {
            url,
            maxChars: typeof params.maxChars === "number" ? params.maxChars : undefined,
            timeoutMs: typeof params.timeoutMs === "number" ? params.timeoutMs : undefined,
          },
          {
            fetchImpl: options.fetchImpl,
            dnsLookup: options.dnsLookup,
            signal,
          },
        );
        return {
          content: [
            {
              type: "text",
              text: `URL: ${res.url}\nStatus: ${res.status} (${res.contentType})\n\n${res.content}`,
            },
          ],
          details: {
            url: res.url,
            status: res.status,
            contentType: res.contentType,
            truncated: res.truncated,
          },
        };
      },
    });

    pi.registerTool({
      name: "web_search",
      label: "web_search",
      description:
        "Search the web using the configured provider in settings.json (default zero-key DuckDuckGo HTML lite, or brave/tavily/searxng/custom).",
      promptSnippet: "Search the web for documentation, references, or current information",
      parameters: WEB_SEARCH_SCHEMA,
      async execute(_toolCallId, rawParams, signal) {
        const params = (rawParams ?? {}) as { query?: unknown; maxResults?: unknown };
        const query = typeof params.query === "string" ? params.query.trim() : "";
        if (!query) {
          throw new Error("web_search requires a non-empty query");
        }
        const res = await executeWebSearch(
          {
            query,
            maxResults: typeof params.maxResults === "number" ? params.maxResults : undefined,
          },
          {
            agentDir: options.agentDir,
            fetchImpl: options.fetchImpl,
            env: options.env,
            signal,
          },
        );
        return {
          content: [{ type: "text", text: JSON.stringify(res, null, 2) }],
          details: res,
        };
      },
    });

    pi.registerTool({
      name: "read_document",
      label: "read_document",
      description:
        "Extract bounded readable text or Markdown tables from .docx, .xlsx, .pptx, or .pdf files safely with zip-bomb protection.",
      promptSnippet: "Read and extract text/tables from .docx, .xlsx, .pptx, and .pdf files",
      parameters: READ_DOCUMENT_SCHEMA,
      async execute(_toolCallId, rawParams, signal, _onUpdate, ctx) {
        if (signal?.aborted) {
          throw new Error("Operation aborted");
        }
        const params = (rawParams ?? {}) as {
          path?: unknown;
          startPage?: unknown;
          endPage?: unknown;
          sheet?: unknown;
          maxChars?: unknown;
        };
        const rawPath = typeof params.path === "string" ? params.path.trim() : "";
        if (!rawPath) {
          throw new Error("read_document requires a non-empty path");
        }
        const baseCwd = ctx?.cwd || options.cwd;
        const res = await executeReadDocument({
          path: rawPath,
          cwd: baseCwd,
          startPage: typeof params.startPage === "number" ? params.startPage : undefined,
          endPage: typeof params.endPage === "number" ? params.endPage : undefined,
          sheet: typeof params.sheet === "string" ? params.sheet : undefined,
          maxChars: typeof params.maxChars === "number" ? params.maxChars : undefined,
        });
        return {
          content: [{ type: "text", text: res.content }],
          details: {
            path: res.path,
            format: res.format,
            truncated: res.truncated,
          },
        };
      },
    });
  };
}
