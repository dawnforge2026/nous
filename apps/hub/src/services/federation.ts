import { randomBytes } from "node:crypto";
import { existsSync, readFileSync } from "node:fs";
import http from "node:http";
import https from "node:https";
import { homedir } from "node:os";
import { join, resolve } from "node:path";
import {
  E2eeRelayPeerClient,
  generateIdentityKeyPair,
  loadOrCreateIdentityKeyPair,
  type IdentityKeyPair,
} from "@nous/cloud-relay";
import {
  DEFAULT_FEDERATION_PROGRESS_INTERVAL_MS,
  GuardrailError,
  type FederationCancelRemoteOutboxPayload,
  type FederationNotifyCallbackOutboxPayload,
  type OutboxRetryableError,
  type RetiredRunSummary,
  type SessionRecord,
} from "@nous/core-engine";
import { redactSecrets } from "@nous/knowledge";
import {
  CLOUD_PORT_FORBIDDEN_BY_BOUNDARY,
  EXTERNAL_DELEGATION_SUMMARY_MAX_CHARS,
  EXTERNAL_DELEGATION_TITLE_MAX_CHARS,
  FederationDelegateBatchInputSchema,
  FederationDelegateInputSchema,
  FederationPeerConfigSchema,
  isExternalDelegationTerminalStatus,
  isLoopbackHostname,
  isSafeFederationHttpUrl,
  type ExternalDelegationStatus,
  type FederationDelegateBatchInputRaw,
  type FederationDelegateInput,
  type FederationDelegateInputRaw,
  type FederationPeerConfig,
  type FederationPeerSummary,
} from "@nous/protocol";
import type {
  FederationDelegateBatchResult,
  FederationDelegateBatchTaskError,
  FederationDelegateResult,
  FederationLivenessReconcileSummary,
  FederationServiceFacade,
  HubContext,
  HubFederationPeerRuntimeConfig,
} from "../context.js";
import {
  broadcastExternalDelegationUpdated,
  buildExternalDelegationCallbackUrl,
  dispatchExternalDelegationWakeup,
  emitFederationCompletedHook,
} from "../routes/federation.js";

const DEFAULT_FEDERATION_HTTP_TIMEOUT_MS = 15_000;
export const DEFAULT_FEDERATION_LIVENESS_INTERVAL_MS = 60_000;
export const DEFAULT_FEDERATION_STALE_THRESHOLD_MS = 10 * 60_000;
export const DEFAULT_FEDERATION_RELAY_POLL_INTERVAL_MS = 3_000;
const MAX_REMOTE_ROLLOVER_HOPS = 5;
const BATCH_DISPATCH_CONCURRENCY = 4;

interface RemoteBotInfo {
  id: string;
  name: string;
  slug?: string;
  homeDir?: string;
}

export interface FederationHttpResponse {
  ok: boolean;
  status: number;
  text(): Promise<string>;
  json(): Promise<unknown>;
}

/**
 * Retryable/fail-fast error raised by the `federation.notify_callback` Outbox handler.
 * HTTP 401/403/404 fail fast (`outboxRetryable = false`); transient 5xx/network errors
 * retry with standard Outbox exponential backoff.
 */
export class FederationCallbackDeliveryError extends Error implements OutboxRetryableError {
  public readonly outboxRetryable: boolean;
  public readonly outboxMaxAttempts?: number;
  public readonly statusCode?: number;

  constructor(
    message: string,
    opts: { retryable: boolean; statusCode?: number; maxAttempts?: number },
  ) {
    super(message);
    this.name = "FederationCallbackDeliveryError";
    this.outboxRetryable = opts.retryable;
    this.statusCode = opts.statusCode;
    this.outboxMaxAttempts = opts.maxAttempts;
  }
}

interface BuiltinDlpRule {
  name: string;
  regex: RegExp;
}

const BUILTIN_FEDERATION_DLP_RULES: readonly BuiltinDlpRule[] = [
  {
    name: "builtin:pem_private_key",
    regex: /-----BEGIN [A-Z0-9 ]*PRIVATE KEY-----/,
  },
  {
    name: "builtin:github_token",
    regex: /\b(?:gh[pousr]_[A-Za-z0-9_]{12,}|github_pat_[A-Za-z0-9_]{12,})\b/,
  },
  {
    name: "builtin:nous_api_token_env",
    regex: /\bNOUS_API_TOKEN\s*=\s*(?!\[REDACTED)(?!<)(?!\$\{)(?!\$[A-Z_])\S+/i,
  },
  {
    name: "builtin:nous_api_token",
    regex: /\bnous_(?:enroll_|dev_|hk_)?[a-f0-9]{16,}\b/i,
  },
  {
    name: "builtin:extcb_token",
    regex: /\bextcb_[a-f0-9]{16,}\b/i,
  },
  {
    name: "builtin:camelcase_secret_assignment",
    regex:
      /(?<!\b(?:const|let|var)\s+)\b(?:(?:callback|access|auth|api|bearer|webhook|refresh|bot)Token|(?:signing|webhook|client|app|api)Secret)["']?\s*[:=]\s*["']?(?!\[REDACTED(?:_[A-Z0-9]+)?\])(?![^\s"'`]*\.\.\.)(?!<)(?!\$\{)(?!\$[A-Z_])(?![A-Za-z_][A-Za-z0-9_.]*\()[A-Za-z0-9_\-.+/@!$%^&*:=]{8,}/i,
  },
  {
    name: "builtin:bearer_token",
    regex:
      /\bBearer[ \t]+(?!\[REDACTED(?:_[A-Z0-9]+)?\])(?!<)(?!\$\{)(?!\$[A-Z_])[A-Za-z0-9._~+/-]{12,}=*/i,
  },
  {
    name: "builtin:api_key_sk",
    regex: /\bsk-(?:ant-[A-Za-z0-9_-]{12,}|[A-Za-z0-9_-]{16,})\b/,
  },
  {
    name: "builtin:aws_access_key",
    regex: /\bAKIA[0-9A-Z]{16}\b/,
  },
  {
    name: "builtin:slack_token",
    regex: /\bxox[baprs]-[A-Za-z0-9-]{10,}\b/,
  },
  {
    name: "builtin:jwt_token",
    regex:
      /(?<![A-Za-z0-9_-])eyJ[A-Za-z0-9_-]{10,}\.[A-Za-z0-9_-]{10,}\.[A-Za-z0-9_-]{10,}(?![A-Za-z0-9_-])/,
  },
];

export interface DlpViolationFinding {
  rule: string;
  field: string;
  lines: number[];
}

interface CompiledPeerEntry {
  config: FederationPeerConfig;
  customDlpRules: Array<{ name: string; regex: RegExp }>;
}

/**
 * Extracts the first safe `https://.../pull/<n>` pull request URL from text,
 * rejecting non-HTTPS schemes and URLs containing embedded credentials.
 */
export function extractFirstSafePullRequestUrl(text: string): string | undefined {
  if (!text) return undefined;
  const matches = text.match(/https:\/\/[^\s<>()[\]"'`]+\/pull\/\d+(?:[/?#][^\s<>()[\]"'`]*)?/gi);
  if (!matches) return undefined;
  for (const raw of matches) {
    const cleaned = raw.replace(/[.,;:!?]+$/, "");
    if (!isSafeFederationHttpUrl(cleaned)) continue;
    try {
      const parsed = new URL(cleaned);
      if (parsed.protocol === "https:" && /\/pull\/\d+(?:\/|$)/.test(parsed.pathname)) {
        return cleaned;
      }
    } catch {
      // ignore malformed URL candidate
    }
  }
  return undefined;
}

function isLoopbackOrPrivateLanHost(rawHostname: string): boolean {
  const host = rawHostname.trim().toLowerCase().replace(/^\[|\]$/g, "");
  if (!host) return false;
  if (host === "localhost" || host === "127.0.0.1" || host === "::1") return true;
  if (host.startsWith("127.")) return true;
  if (host.startsWith("10.")) return true;
  if (host.startsWith("192.168.")) return true;
  if (host.startsWith("169.254.")) return true;
  const m172 = /^172\.(\d{1,3})\./.exec(host);
  if (m172) {
    const second = Number.parseInt(m172[1]!, 10);
    if (second >= 16 && second <= 31) return true;
  }
  if (host.startsWith("fc") || host.startsWith("fd") || host.startsWith("fe80:")) {
    return true;
  }
  return false;
}

function directNodeHttpRequest(
  urlStr: string,
  opts: {
    method: "GET" | "POST";
    headers?: Record<string, string>;
    body?: string;
    timeoutMs: number;
  },
): Promise<FederationHttpResponse> {
  return new Promise((resolvePromise, rejectPromise) => {
    const parsed = new URL(urlStr);
    const mod = parsed.protocol === "https:" ? https : http;
    const reqHeaders: Record<string, string> = { ...(opts.headers ?? {}) };
    if (opts.body !== undefined) {
      reqHeaders["content-length"] = String(Buffer.byteLength(opts.body, "utf8"));
    }

    let settled = false;
    const req = mod.request(
      parsed,
      {
        method: opts.method,
        headers: reqHeaders,
        timeout: opts.timeoutMs,
      },
      (res) => {
        const chunks: Buffer[] = [];
        res.on("data", (chunk: Buffer | string) => {
          chunks.push(typeof chunk === "string" ? Buffer.from(chunk, "utf8") : chunk);
        });
        res.on("end", () => {
          if (settled) return;
          settled = true;
          const rawText = Buffer.concat(chunks).toString("utf8");
          const status = res.statusCode ?? 0;
          resolvePromise({
            ok: status >= 200 && status < 300,
            status,
            text: async () => rawText,
            json: async () => JSON.parse(rawText) as unknown,
          });
        });
        res.on("error", (err) => {
          if (settled) return;
          settled = true;
          rejectPromise(err);
        });
      },
    );

    req.on("timeout", () => {
      req.destroy(new Error(`Federation HTTP request timed out after ${opts.timeoutMs}ms`));
    });
    req.on("error", (err) => {
      if (settled) return;
      settled = true;
      rejectPromise(err);
    });

    if (opts.body !== undefined) {
      req.write(opts.body);
    }
    req.end();
  });
}

/**
 * Performs an outbound federation HTTP request with timeout protection.
 * - Uses injected `customFetch` when provided (deterministic tests).
 * - For loopback and private RFC1918/ULA LAN hosts, uses direct `node:http`/`node:https`
 *   so system HTTP_PROXY/HTTPS_PROXY settings never hijack local/LAN Hub communication.
 * - For public hosts, uses standard `fetch`.
 */
export async function federationHttpRequest(
  urlStr: string,
  opts: {
    method: "GET" | "POST";
    headers?: Record<string, string>;
    body?: string;
    timeoutMs?: number;
  },
  customFetch?: typeof fetch,
): Promise<FederationHttpResponse> {
  const timeoutMs = opts.timeoutMs ?? DEFAULT_FEDERATION_HTTP_TIMEOUT_MS;
  if (customFetch) {
    const res = await customFetch(urlStr, {
      method: opts.method,
      headers: opts.headers,
      ...(opts.body !== undefined ? { body: opts.body } : {}),
      signal: AbortSignal.timeout(timeoutMs),
    });
    return {
      ok: res.ok,
      status: res.status,
      text: () => res.text(),
      json: () => res.json(),
    };
  }

  const parsed = new URL(urlStr);
  if (isLoopbackOrPrivateLanHost(parsed.hostname)) {
    return directNodeHttpRequest(urlStr, { ...opts, timeoutMs });
  }

  const res = await fetch(urlStr, {
    method: opts.method,
    headers: opts.headers,
    ...(opts.body !== undefined ? { body: opts.body } : {}),
    signal: AbortSignal.timeout(timeoutMs),
  });
  return {
    ok: res.ok,
    status: res.status,
    text: () => res.text(),
    json: () => res.json(),
  };
}

function parseSimpleDotEnvFile(raw: string): Record<string, string> {
  const clean = raw.startsWith("\uFEFF") ? raw.slice(1) : raw;
  const out: Record<string, string> = {};
  for (const rawLine of clean.split(/\r?\n/)) {
    const line = rawLine.trim();
    if (!line || line.startsWith("#")) continue;
    const eqIdx = line.indexOf("=");
    if (eqIdx <= 0) continue;
    const key = line.slice(0, eqIdx).trim();
    let val = line.slice(eqIdx + 1).trim();
    if (
      (val.startsWith('"') && val.endsWith('"')) ||
      (val.startsWith("'") && val.endsWith("'"))
    ) {
      val = val.slice(1, -1);
    }
    if (key && val) {
      out[key] = val;
    }
  }
  return out;
}

function resolveTokenFilePath(rawPath: string): string {
  const trimmed = rawPath.trim();
  if (trimmed === "~") return homedir();
  if (trimmed.startsWith("~/") || trimmed.startsWith("~\\")) {
    return join(homedir(), trimmed.slice(2));
  }
  return resolve(trimmed);
}

function normalizeIdentifier(raw: string | null | undefined): string {
  return typeof raw === "string" ? raw.trim().toLowerCase() : "";
}

function matchesBotAllowlist(
  allowlist: readonly string[],
  candidates: Array<string | null | undefined>,
): boolean {
  if (allowlist.length === 0) return true;
  const normalizedAllow = new Set(allowlist.map((a) => normalizeIdentifier(a)).filter(Boolean));
  if (normalizedAllow.size === 0) return true;
  return candidates.some((c) => {
    const norm = normalizeIdentifier(c);
    return norm.length > 0 && normalizedAllow.has(norm);
  });
}

function deriveDefaultDelegationTitle(prompt: string): string {
  const firstLine =
    prompt
      .replace(/\r\n/g, "\n")
      .split("\n")
      .map((l) => l.trim())
      .find((l) => l.length > 0) ?? prompt.trim();
  const compact = firstLine.replace(/\s+/g, " ").trim();
  if (!compact) return "Federated task";
  if (compact.length <= 120) return compact;
  return `${compact.slice(0, 119).trimEnd()}…`;
}

function findMatchingLines(text: string, regex: RegExp): number[] {
  const lines = text.replace(/\r\n/g, "\n").split("\n");
  const matchedLines: number[] = [];
  for (let i = 0; i < lines.length; i++) {
    regex.lastIndex = 0;
    if (regex.test(lines[i]!)) {
      matchedLines.push(i + 1);
    }
  }
  if (matchedLines.length === 0) {
    // Fallback for multi-line regexes spanning line breaks
    regex.lastIndex = 0;
    const match = regex.exec(text.replace(/\r\n/g, "\n"));
    if (match) {
      const prefix = text.replace(/\r\n/g, "\n").slice(0, match.index);
      const startLine = prefix.split("\n").length;
      matchedLines.push(startLine);
    }
  }
  return matchedLines;
}

/**
 * Scans outbound cross-Hub fields against built-in high-confidence secret patterns
 * and peer-configured `dlp.blockPatterns`. Throws `GuardrailError("DLP_BLOCKED", ...)`
 * reporting ONLY rule names, field names, and 1-indexed line numbers — NEVER echoing
 * any matched secret value or raw custom regex pattern.
 */
export function scanFederationOutboundDlp(
  entry: CompiledPeerEntry,
  fields: {
    title: string;
    prompt: string;
    summary?: string | null;
    branchName?: string | null;
  },
): void {
  const dlpEnabled = entry.config.dlp?.enabled !== false;
  if (!dlpEnabled) return;

  const maxPromptChars = entry.config.dlp?.maxPromptChars;
  if (typeof maxPromptChars === "number" && fields.prompt.length > maxPromptChars) {
    throw new GuardrailError(
      "DLP_BLOCKED",
      `DLP_BLOCKED: Outbound federation delegation to peer "${entry.config.id}" blocked by DLP gate: prompt length ${fields.prompt.length} exceeds maxPromptChars (${maxPromptChars})`,
    );
  }

  const scanTargets: Array<{ field: string; text: string }> = [
    { field: "title", text: fields.title },
    { field: "prompt", text: fields.prompt },
  ];
  if (typeof fields.summary === "string" && fields.summary.length > 0) {
    scanTargets.push({ field: "summary", text: fields.summary });
  }
  if (typeof fields.branchName === "string" && fields.branchName.length > 0) {
    scanTargets.push({ field: "branchName", text: fields.branchName });
  }

  const allRules: Array<{ name: string; regex: RegExp }> = [
    ...BUILTIN_FEDERATION_DLP_RULES,
    ...entry.customDlpRules,
  ];

  const findings: DlpViolationFinding[] = [];
  for (const target of scanTargets) {
    for (const rule of allRules) {
      const lines = findMatchingLines(target.text, rule.regex);
      if (lines.length > 0) {
        findings.push({
          rule: rule.name,
          field: target.field,
          lines,
        });
      }
    }
  }

  if (findings.length > 0) {
    const summaryParts = findings.slice(0, 8).map((f) => {
      const lineDesc =
        f.lines.length === 1 ? `line ${f.lines[0]}` : `lines ${f.lines.slice(0, 5).join(",")}`;
      return `${f.rule} (${f.field}: ${lineDesc})`;
    });
    const extra = findings.length > 8 ? ` (+${findings.length - 8} more)` : "";
    throw new GuardrailError(
      "DLP_BLOCKED",
      `DLP_BLOCKED: Outbound federation delegation to peer "${entry.config.id}" blocked by DLP gate: ${summaryParts.join("; ")}${extra}`,
    );
  }
}

export interface FederationServiceOptions {
  peers?: HubFederationPeerRuntimeConfig[];
  peerCredentials?: Record<string, string>;
  fetchImpl?: typeof fetch;
  progressCallbackIntervalMs?: number;
  /** Interval (ms) for periodic stale external delegation liveness sweeps. Default 60_000ms (0 disables). */
  livenessIntervalMs?: number;
  /** Inactivity threshold (ms) after which a `running` external delegation is probed on its Peer Hub. Default 10 minutes. */
  staleThresholdMs?: number;
  /** Poll interval (ms) for active relay-backed delegations when no inbound callback path is reachable. Default 3_000ms (0 disables). */
  relayPollIntervalMs?: number;
  /** Pre-loaded Hub Ed25519 relay identity keypair reused when dialing relay-backed federation peers. */
  relayIdentity?: IdentityKeyPair;
  /** Default path for lazily loading/creating the caller Hub's Ed25519 relay identity keypair (`0600`). */
  defaultRelayIdentityKeyPath?: string;
}

interface CachedRelayPeerConnection {
  client: E2eeRelayPeerClient;
  connectPromise: Promise<void> | null;
  connected: boolean;
}

const NON_PUBLIC_CALLBACK_HOST_SUFFIXES = [
  ".local",
  ".internal",
  ".localhost",
  ".localdomain",
  ".home.arpa",
  ".lan",
] as const;

function parseIpv4Octets(host: string): [number, number, number, number] | null {
  const m = /^(\d{1,3})\.(\d{1,3})\.(\d{1,3})\.(\d{1,3})$/.exec(host);
  if (!m) return null;
  const octets = [Number(m[1]), Number(m[2]), Number(m[3]), Number(m[4])] as const;
  if (octets.some((n) => !Number.isInteger(n) || n < 0 || n > 255)) {
    return null;
  }
  return [octets[0], octets[1], octets[2], octets[3]];
}

function isNonPublicIpv4Octets(octets: readonly [number, number, number, number]): boolean {
  const [a, b] = octets;
  if (a === 0) return true; // 0.0.0.0/8 ("this host on this network")
  if (a === 10) return true; // 10.0.0.0/8 (RFC 1918 private)
  if (a === 100 && b >= 64 && b <= 127) return true; // 100.64.0.0/10 (RFC 6598 CGNAT)
  if (a === 127) return true; // 127.0.0.0/8 (loopback)
  if (a === 169 && b === 254) return true; // 169.254.0.0/16 (link-local)
  if (a === 172 && b >= 16 && b <= 31) return true; // 172.16.0.0/12 (RFC 1918 private)
  if (a === 192 && b === 168) return true; // 192.168.0.0/16 (RFC 1918 private)
  if (a >= 224) return true; // multicast (224.0.0.0/4) & reserved/broadcast (240.0.0.0/4)
  return false;
}

function parseIpv6Groups(host: string): number[] | null {
  let working = host;
  // Support embedded dotted-quad IPv4 suffix (e.g. ::ffff:192.168.1.1)
  const lastColon = working.lastIndexOf(":");
  if (lastColon !== -1 && working.slice(lastColon + 1).includes(".")) {
    const octets = parseIpv4Octets(working.slice(lastColon + 1));
    if (!octets) return null;
    const hi = ((octets[0] << 8) | octets[1]).toString(16);
    const lo = ((octets[2] << 8) | octets[3]).toString(16);
    working = `${working.slice(0, lastColon)}:${hi}:${lo}`;
  }

  const doubleColonIdx = working.indexOf("::");
  if (doubleColonIdx !== -1 && working.indexOf("::", doubleColonIdx + 2) !== -1) {
    return null;
  }

  const parseSegment = (seg: string): number | null => {
    if (!/^[0-9a-f]{1,4}$/.test(seg)) return null;
    return Number.parseInt(seg, 16);
  };

  if (doubleColonIdx === -1) {
    const parts = working.split(":");
    if (parts.length !== 8) return null;
    const groups: number[] = [];
    for (const part of parts) {
      const n = parseSegment(part);
      if (n === null) return null;
      groups.push(n);
    }
    return groups;
  }

  const leftStr = working.slice(0, doubleColonIdx);
  const rightStr = working.slice(doubleColonIdx + 2);
  const leftParts = leftStr.length > 0 ? leftStr.split(":") : [];
  const rightParts = rightStr.length > 0 ? rightStr.split(":") : [];
  const missing = 8 - (leftParts.length + rightParts.length);
  if (missing < 1) return null;

  const groups: number[] = [];
  for (const part of leftParts) {
    const n = parseSegment(part);
    if (n === null) return null;
    groups.push(n);
  }
  for (let i = 0; i < missing; i++) {
    groups.push(0);
  }
  for (const part of rightParts) {
    const n = parseSegment(part);
    if (n === null) return null;
    groups.push(n);
  }
  return groups;
}

function isNonPublicIpv6Groups(g: readonly number[]): boolean {
  const firstSevenZero =
    g[0] === 0 &&
    g[1] === 0 &&
    g[2] === 0 &&
    g[3] === 0 &&
    g[4] === 0 &&
    g[5] === 0 &&
    g[6] === 0;
  // Unspecified (::) and loopback (::1)
  if (firstSevenZero && (g[7] === 0 || g[7] === 1)) return true;

  // IPv4-mapped IPv6 (::ffff:0:0/96)
  if (
    g[0] === 0 &&
    g[1] === 0 &&
    g[2] === 0 &&
    g[3] === 0 &&
    g[4] === 0 &&
    g[5] === 0xffff
  ) {
    return isNonPublicIpv4Octets([
      (g[6]! >> 8) & 0xff,
      g[6]! & 0xff,
      (g[7]! >> 8) & 0xff,
      g[7]! & 0xff,
    ]);
  }

  // Unique Local Addresses (fc00::/7)
  if ((g[0]! & 0xfe00) === 0xfc00) return true;
  // Link-Local Unicast (fe80::/10)
  if ((g[0]! & 0xffc0) === 0xfe80) return true;
  // Deprecated Site-Local (fec0::/10)
  if ((g[0]! & 0xffc0) === 0xfec0) return true;
  // Multicast (ff00::/8)
  if ((g[0]! & 0xff00) === 0xff00) return true;

  return false;
}

/**
 * Returns `true` when `rawUrl` points to a loopback, RFC 1918 LAN, CGNAT,
 * link-local, IPv6 ULA/link-local, `.local`/`.internal`, single-label intranet,
 * or invalid callback endpoint that a remote Hub reached across an E2EE Blind
 * Relay on another network cannot dial back.
 */
export function isCallbackUrlUnreachableAcrossRelay(rawUrl: string): boolean {
  try {
    const parsed = new URL(rawUrl);
    if (parsed.protocol !== "http:" && parsed.protocol !== "https:") {
      return true;
    }
    const rawHost = parsed.hostname.trim().toLowerCase();
    if (!rawHost) return true;

    const host = rawHost
      .replace(/^\[|\]$/g, "")
      .replace(/%.*$/, "")
      .replace(/\.+$/, "");
    if (!host) return true;

    if (isLoopbackHostname(host)) {
      return true;
    }

    const ipv4 = parseIpv4Octets(host);
    if (ipv4) {
      return isNonPublicIpv4Octets(ipv4);
    }

    if (host.includes(":")) {
      const ipv6 = parseIpv6Groups(host);
      return ipv6 ? isNonPublicIpv6Groups(ipv6) : true;
    }

    // Single-label intranet hostnames without a public TLD
    if (!host.includes(".")) {
      return true;
    }

    if (NON_PUBLIC_CALLBACK_HOST_SUFFIXES.some((suffix) => host.endsWith(suffix))) {
      return true;
    }

    return false;
  } catch {
    return true;
  }
}

function normalizeHubUrlForMatch(rawUrl: string | null | undefined): string {
  return typeof rawUrl === "string" ? rawUrl.trim().replace(/\/+$/, "").toLowerCase() : "";
}

const ACTIVE_REMOTE_SESSION_STATUSES = new Set([
  "running",
  "queued",
  "awaiting_approval",
  "checkpointing",
  "paused",
]);

const ACTIVE_REMOTE_DERIVED_STATES = new Set([
  "running",
  "needs_you",
  "waiting_delegation",
  "waiting_wakeup",
]);

const TERMINAL_REMOTE_SESSION_STATUSES = new Set([
  "idle",
  "closed",
  "error",
  "failed",
  "cancelled",
  "interrupted_unknown",
]);

export class FederationService implements FederationServiceFacade {
  private readonly peersById = new Map<string, CompiledPeerEntry>();
  private readonly explicitTokensByPeerId = new Map<string, string>();
  private readonly peerCredentials: Record<string, string>;
  private readonly fetchImpl?: typeof fetch;
  private readonly defaultRelayIdentityKeyPath?: string;
  private defaultRelayIdentity?: IdentityKeyPair;
  private readonly relayClientsByPeerId = new Map<string, CachedRelayPeerConnection>();
  public readonly progressCallbackIntervalMs: number;
  public readonly livenessIntervalMs: number;
  public readonly staleThresholdMs: number;
  public readonly relayPollIntervalMs: number;
  private livenessTimer: NodeJS.Timeout | null = null;
  private relayPollTimer: NodeJS.Timeout | null = null;
  private livenessSweepInFlight = false;
  private disposed = false;

  constructor(
    private readonly ctx: HubContext,
    opts: FederationServiceOptions = {},
  ) {
    this.peerCredentials = { ...(opts.peerCredentials ?? {}) };
    this.fetchImpl = opts.fetchImpl;
    this.defaultRelayIdentity = opts.relayIdentity;
    this.defaultRelayIdentityKeyPath = opts.defaultRelayIdentityKeyPath;
    this.progressCallbackIntervalMs =
      typeof opts.progressCallbackIntervalMs === "number" &&
      Number.isFinite(opts.progressCallbackIntervalMs)
        ? Math.max(0, Math.trunc(opts.progressCallbackIntervalMs))
        : DEFAULT_FEDERATION_PROGRESS_INTERVAL_MS;
    this.livenessIntervalMs =
      typeof opts.livenessIntervalMs === "number" && Number.isFinite(opts.livenessIntervalMs)
        ? Math.max(0, Math.trunc(opts.livenessIntervalMs))
        : DEFAULT_FEDERATION_LIVENESS_INTERVAL_MS;
    this.staleThresholdMs =
      typeof opts.staleThresholdMs === "number" && Number.isFinite(opts.staleThresholdMs)
        ? Math.max(0, Math.trunc(opts.staleThresholdMs))
        : DEFAULT_FEDERATION_STALE_THRESHOLD_MS;
    this.relayPollIntervalMs =
      typeof opts.relayPollIntervalMs === "number" && Number.isFinite(opts.relayPollIntervalMs)
        ? Math.max(0, Math.trunc(opts.relayPollIntervalMs))
        : DEFAULT_FEDERATION_RELAY_POLL_INTERVAL_MS;

    for (const rawPeer of opts.peers ?? []) {
      const { resolvedToken, ...schemaInput } = rawPeer;
      const parsed = FederationPeerConfigSchema.parse(schemaInput);
      if (parsed.relay && !this.ctx.cloudPortAllowed) {
        throw new GuardrailError(
          CLOUD_PORT_FORBIDDEN_BY_BOUNDARY,
          `${CLOUD_PORT_FORBIDDEN_BY_BOUNDARY}: Relay-backed federation peer "${parsed.id}" is strictly forbidden on profile "${this.ctx.profileName}" (networkBoundary="${this.ctx.networkBoundary}")`,
        );
      }
      if (this.peersById.has(parsed.id)) {
        throw new GuardrailError(
          "DUPLICATE_FEDERATION_PEER",
          `Duplicate federation peer id "${parsed.id}"`,
        );
      }
      const customDlpRules = (parsed.dlp?.blockPatterns ?? []).map((pattern, idx) => ({
        name: `peer_dlp_pattern[${idx}]`,
        regex: new RegExp(pattern, "i"),
      }));
      this.peersById.set(parsed.id, { config: parsed, customDlpRules });
      if (typeof resolvedToken === "string" && resolvedToken.trim().length > 0) {
        this.explicitTokensByPeerId.set(parsed.id, resolvedToken.trim());
      }
    }
  }

  /**
   * Returns strictly sanitized read-only metadata for all configured federation peers.
   * Never exposes tokens, `tokenEnv`, `tokenFile`, relay key paths/PEMs/proxies, or `dlp.blockPatterns`.
   */
  public listSanitizedPeers(): FederationPeerSummary[] {
    const out: FederationPeerSummary[] = [];
    for (const { config } of this.peersById.values()) {
      if (config.relay) {
        out.push({
          id: config.id,
          label: config.label,
          targetProfile: config.targetProfile ?? null,
          transport: "relay",
          hubUrl: config.hubUrl ?? null,
          relayUrl: config.relay.relayUrl,
          allowedBots: [...config.allowedBots],
          allowedCallerBots: [...config.allowedCallerBots],
          dlpEnabled: config.dlp?.enabled !== false,
        });
      } else {
        out.push({
          id: config.id,
          label: config.label,
          targetProfile: config.targetProfile ?? null,
          hubUrl: config.hubUrl ?? null,
          allowedBots: [...config.allowedBots],
          allowedCallerBots: [...config.allowedCallerBots],
          dlpEnabled: config.dlp?.enabled !== false,
        });
      }
    }
    return out;
  }

  public resolvePeerIdForExternalDelegation(info: {
    remoteHubUrl?: string | null;
    targetHubLabel?: string | null;
    targetProfile?: string | null;
  }): string | null {
    return this.findPeerForExternalDelegation(info)?.config.id ?? null;
  }

  private resolvePeerToken(peer: FederationPeerConfig): string | null {
    const explicit = this.explicitTokensByPeerId.get(peer.id);
    if (explicit && explicit.trim().length > 0) {
      return explicit.trim();
    }

    if (peer.tokenEnv) {
      const fromCreds = this.peerCredentials[peer.tokenEnv]?.trim();
      if (fromCreds) return fromCreds;
      const fromProcEnv = process.env[peer.tokenEnv]?.trim();
      if (fromProcEnv) return fromProcEnv;
    }

    if (peer.tokenFile) {
      const filePath = resolveTokenFilePath(peer.tokenFile);
      if (existsSync(filePath)) {
        try {
          const parsedEnv = parseSimpleDotEnvFile(readFileSync(filePath, "utf8"));
          if (peer.tokenEnv && parsedEnv[peer.tokenEnv]?.trim()) {
            return parsedEnv[peer.tokenEnv]!.trim();
          }
          if (parsedEnv.NOUS_API_TOKEN?.trim()) {
            return parsedEnv.NOUS_API_TOKEN.trim();
          }
        } catch {
          return null;
        }
      }
    }

    return null;
  }

  private resolvePeerRelayPublicKeyPem(peer: FederationPeerConfig): string {
    const relayCfg = peer.relay;
    if (!relayCfg) {
      throw new Error(`Federation peer "${peer.id}" is not configured for relay transport`);
    }
    if (relayCfg.hubPublicKeyPem?.trim()) {
      return relayCfg.hubPublicKeyPem.trim();
    }
    if (relayCfg.hubPublicKeyFile?.trim()) {
      const filePath = resolveTokenFilePath(relayCfg.hubPublicKeyFile.trim());
      if (!existsSync(filePath)) {
        throw new Error(
          `Federation peer "${peer.id}" relay hubPublicKeyFile not found: ${filePath}`,
        );
      }
      const pem = readFileSync(filePath, "utf8").trim();
      if (!pem) {
        throw new Error(
          `Federation peer "${peer.id}" relay hubPublicKeyFile is empty: ${filePath}`,
        );
      }
      return pem;
    }
    throw new Error(
      `Federation peer "${peer.id}" relay transport requires hubPublicKeyPem or hubPublicKeyFile`,
    );
  }

  private resolveCallerRelayIdentity(peer: FederationPeerConfig): IdentityKeyPair {
    const explicitPath = peer.relay?.peerIdentityKeyPath?.trim();
    if (explicitPath) {
      return loadOrCreateIdentityKeyPair(resolveTokenFilePath(explicitPath));
    }
    if (!this.defaultRelayIdentity) {
      this.defaultRelayIdentity = this.defaultRelayIdentityKeyPath
        ? loadOrCreateIdentityKeyPair(this.defaultRelayIdentityKeyPath)
        : generateIdentityKeyPair();
    }
    return this.defaultRelayIdentity;
  }

  private async getOrConnectRelayClient(peer: FederationPeerConfig): Promise<E2eeRelayPeerClient> {
    if (this.disposed) {
      throw new Error("FederationService is disposed");
    }
    const relayCfg = peer.relay;
    if (!relayCfg) {
      throw new Error(`Federation peer "${peer.id}" has no relay configuration`);
    }
    if (!this.ctx.cloudPortAllowed) {
      throw new GuardrailError(
        CLOUD_PORT_FORBIDDEN_BY_BOUNDARY,
        `${CLOUD_PORT_FORBIDDEN_BY_BOUNDARY}: Relay-backed federation peer "${peer.id}" is forbidden on profile "${this.ctx.profileName}"`,
      );
    }

    const existing = this.relayClientsByPeerId.get(peer.id);
    if (existing) {
      if (existing.connected) {
        return existing.client;
      }
      if (existing.connectPromise) {
        await existing.connectPromise;
        return existing.client;
      }
    }

    const hubPublicKeyPem = this.resolvePeerRelayPublicKeyPem(peer);
    const peerIdentity = this.resolveCallerRelayIdentity(peer);
    const client = new E2eeRelayPeerClient({
      relayUrl: relayCfg.relayUrl,
      peerIdentity,
      hubPublicKeyPem,
      roomId: relayCfg.roomId,
      allowLocalInsecureWs: relayCfg.allowLocalInsecureWs,
      proxyUrl: relayCfg.proxyUrl,
      handshakeTimeoutMs: relayCfg.handshakeTimeoutMs ?? 10_000,
      ...(relayCfg.keepaliveIntervalMs !== undefined
        ? { keepaliveIntervalMs: relayCfg.keepaliveIntervalMs }
        : {}),
    });

    const entry: CachedRelayPeerConnection = {
      client,
      connectPromise: null,
      connected: false,
    };
    this.relayClientsByPeerId.set(peer.id, entry);

    client.onDisconnected(() => {
      entry.connected = false;
      if (this.relayClientsByPeerId.get(peer.id) === entry) {
        this.relayClientsByPeerId.delete(peer.id);
      }
    });

    entry.connectPromise = client
      .connect()
      .then(() => {
        entry.connected = true;
        entry.connectPromise = null;
      })
      .catch((err) => {
        entry.connected = false;
        entry.connectPromise = null;
        if (this.relayClientsByPeerId.get(peer.id) === entry) {
          this.relayClientsByPeerId.delete(peer.id);
        }
        try {
          client.close();
        } catch {
          // ignore
        }
        throw err;
      });

    await entry.connectPromise;
    return client;
  }

  private evictRelayClient(peerId: string): void {
    const existing = this.relayClientsByPeerId.get(peerId);
    if (!existing) return;
    this.relayClientsByPeerId.delete(peerId);
    existing.connected = false;
    try {
      existing.client.close();
    } catch {
      // ignore
    }
  }

  /**
   * Unified outbound peer HTTP transport supporting both direct `http(s)://` (`peer.hubUrl`)
   * and zero-inbound-port E2EE Blind Relay tunneling (`peer.relay` via `E2eeRelayPeerClient`).
   */
  public async requestPeerHttp(
    peer: FederationPeerConfig,
    peerToken: string | null,
    path: string,
    opts: {
      method: "GET" | "POST";
      headers?: Record<string, string>;
      body?: string;
      timeoutMs?: number;
    },
  ): Promise<FederationHttpResponse> {
    const timeoutMs = opts.timeoutMs ?? DEFAULT_FEDERATION_HTTP_TIMEOUT_MS;
    if (peer.relay) {
      const headers: Record<string, string> = { ...(opts.headers ?? {}) };
      // Static API token never crosses the blind relay; RelayTunnelService authenticates via Ed25519 peer identity.
      delete headers.authorization;
      delete headers.Authorization;

      const attemptOnce = async (): Promise<FederationHttpResponse> => {
        const client = await this.getOrConnectRelayClient(peer);
        const relayRes = await client.requestHttp(opts.method, path, {
          headers,
          ...(opts.body !== undefined ? { body: opts.body } : {}),
          timeoutMs,
        });
        const rawText = relayRes.text();
        return {
          ok: relayRes.status >= 200 && relayRes.status < 300,
          status: relayRes.status,
          text: async () => rawText,
          json: async () => JSON.parse(rawText) as unknown,
        };
      };

      try {
        return await attemptOnce();
      } catch (firstErr) {
        if (this.disposed) throw firstErr;
        // One clean reconnect retry in case a cached idle relay socket dropped mid-flight
        this.evictRelayClient(peer.id);
        return await attemptOnce();
      }
    }

    if (!peer.hubUrl) {
      throw new Error(`Federation peer "${peer.id}" has neither hubUrl nor relay configured`);
    }
    const headers: Record<string, string> = {
      ...(peerToken ? { authorization: `Bearer ${peerToken}` } : {}),
      ...(opts.headers ?? {}),
    };
    return federationHttpRequest(
      `${peer.hubUrl}${path}`,
      {
        method: opts.method,
        headers,
        ...(opts.body !== undefined ? { body: opts.body } : {}),
        timeoutMs,
      },
      this.fetchImpl,
    );
  }

  private async peerJsonRequest<T>(
    peer: FederationPeerConfig,
    peerToken: string | null,
    path: string,
    opts: {
      method: "GET" | "POST";
      body?: Record<string, unknown>;
      extraHeaders?: Record<string, string>;
    },
  ): Promise<T> {
    const headers: Record<string, string> = {
      ...(opts.body !== undefined ? { "content-type": "application/json" } : {}),
      ...(opts.extraHeaders ?? {}),
    };
    const res = await this.requestPeerHttp(peer, peerToken, path, {
      method: opts.method,
      headers,
      ...(opts.body !== undefined ? { body: JSON.stringify(opts.body) } : {}),
    });
    const rawText = await res.text();
    if (!res.ok) {
      let detail = `HTTP ${res.status}`;
      try {
        const errObj = JSON.parse(rawText) as { error?: unknown; message?: unknown };
        const errCode = typeof errObj.error === "string" ? errObj.error : "";
        const errMsg = typeof errObj.message === "string" ? errObj.message : "";
        if (errCode || errMsg) {
          detail = `HTTP ${res.status} (${[errCode, errMsg].filter(Boolean).join(": ")})`;
        }
      } catch {
        if (rawText.trim()) {
          detail = `HTTP ${res.status}: ${rawText.trim().slice(0, 240)}`;
        }
      }
      throw new Error(redactSecrets(detail));
    }
    return (rawText ? JSON.parse(rawText) : {}) as T;
  }

  private validateCallerAndPeer(
    callerSessionId: string,
    peerId: string,
  ): { callerSess: SessionRecord; peerEntry: CompiledPeerEntry } {
    const callerSess = this.ctx.orchestrator.getSession(callerSessionId);
    if (!callerSess) {
      throw new GuardrailError("SESSION_NOT_FOUND", `Unknown session: ${callerSessionId}`);
    }

    // Hard L0 ceiling: L0 read-only sessions may NEVER delegate across Hubs
    const effectivePerm = this.ctx.orchestrator.getSessionEffectivePermission(callerSess.id);
    if (effectivePerm === "L0") {
      throw new GuardrailError(
        "FORBIDDEN_BY_L0_POLICY",
        "FORBIDDEN_BY_L0_POLICY: Cross-hub federation delegation is blocked in L0 read-only sessions.",
      );
    }

    const peerEntry = this.peersById.get(peerId);
    if (!peerEntry) {
      throw new GuardrailError(
        "FEDERATION_PEER_NOT_FOUND",
        `FEDERATION_PEER_NOT_FOUND: Unknown federation peer "${peerId}"`,
      );
    }
    const peer = peerEntry.config;

    // Enforce caller bot allowlist
    const callerBot = this.ctx.orchestrator.getBot(callerSess.botId);
    if (
      peer.allowedCallerBots.length > 0 &&
      !matchesBotAllowlist(peer.allowedCallerBots, [
        callerBot?.id ?? callerSess.botId,
        callerBot?.name,
        callerBot?.slug,
      ])
    ) {
      throw new GuardrailError(
        "FEDERATION_CALLER_NOT_ALLOWED",
        `FEDERATION_CALLER_NOT_ALLOWED: Caller bot "${callerBot?.name ?? callerSess.botId}" is not permitted to delegate to peer "${peer.id}"`,
      );
    }

    return { callerSess, peerEntry };
  }

  private preValidateOutboundTask(
    peerEntry: CompiledPeerEntry,
    task: Pick<FederationDelegateInput, "targetBot" | "prompt" | "title" | "summary" | "branchName" | "race">,
  ): { rawTitle: string } {
    const peer = peerEntry.config;
    const requestedTargetBots: string[] = task.race
      ? task.race.targets.map((t) => t.botId)
      : [task.targetBot ?? ""];
    for (const candidateBot of requestedTargetBots) {
      if (
        peer.allowedBots.length > 0 &&
        !matchesBotAllowlist(peer.allowedBots, [candidateBot])
      ) {
        throw new GuardrailError(
          "FEDERATION_TARGET_BOT_NOT_ALLOWED",
          `FEDERATION_TARGET_BOT_NOT_ALLOWED: Target bot "${candidateBot}" is not in allowedBots for peer "${peer.id}"`,
        );
      }
    }

    const rawTitle = task.title?.trim() || deriveDefaultDelegationTitle(task.prompt);
    const raceLabelsJoined = task.race
      ? task.race.targets
          .map((t) => t.label?.trim() || "")
          .filter(Boolean)
          .join("\n")
      : null;
    scanFederationOutboundDlp(peerEntry, {
      title: rawTitle,
      prompt: task.prompt,
      summary: [task.summary ?? "", raceLabelsJoined ?? ""].filter(Boolean).join("\n") || null,
      branchName: task.branchName ?? null,
    });
    return { rawTitle };
  }

  private async fetchRemoteBots(
    peer: FederationPeerConfig,
    peerToken: string | null,
  ): Promise<RemoteBotInfo[]> {
    try {
      const botsResp = await this.peerJsonRequest<{ bots?: RemoteBotInfo[] }>(
        peer,
        peerToken,
        "/api/v1/bots",
        { method: "GET" },
      );
      return Array.isArray(botsResp.bots) ? botsResp.bots : [];
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err);
      throw new GuardrailError(
        "FEDERATION_DISPATCH_FAILED",
        `Failed to query bots on federation peer "${peer.id}": ${redactSecrets(msg)}`,
      );
    }
  }

  private async dispatchSingleTaskToPeer(params: {
    callerSess: SessionRecord;
    peerEntry: CompiledPeerEntry;
    peerToken: string | null;
    remoteBots: RemoteBotInfo[];
    input: FederationDelegateInput;
    rawTitle: string;
    requestHeaders?: { host?: string; xForwardedProto?: string };
  }): Promise<FederationDelegateResult> {
    const { callerSess, peerEntry, peerToken, remoteBots, input, rawTitle } = params;
    const peer = peerEntry.config;

    const resolveRemoteBotOrThrow = (botRef: string): RemoteBotInfo => {
      const wanted = normalizeIdentifier(botRef);
      const found = remoteBots.find(
        (b) =>
          normalizeIdentifier(b.id) === wanted ||
          normalizeIdentifier(b.slug) === wanted ||
          normalizeIdentifier(b.name) === wanted,
      );
      if (!found) {
        throw new GuardrailError(
          "FEDERATION_REMOTE_BOT_NOT_FOUND",
          `Target bot "${botRef}" not found on federation peer "${peer.id}"`,
        );
      }
      if (
        peer.allowedBots.length > 0 &&
        !matchesBotAllowlist(peer.allowedBots, [botRef, found.id, found.slug, found.name])
      ) {
        throw new GuardrailError(
          "FEDERATION_TARGET_BOT_NOT_ALLOWED",
          `Target bot "${found.name}" is not in allowedBots for peer "${peer.id}"`,
        );
      }
      return found;
    };

    const sanitizedTitle = redactSecrets(rawTitle).slice(0, EXTERNAL_DELEGATION_TITLE_MAX_CHARS);

    // 1b. Native Federated Multi-Lane Race path: spawn a native Race on Peer Hub directly
    if (input.race) {
      const resolvedRaceTargets = input.race.targets.map((t) => {
        const rb = resolveRemoteBotOrThrow(t.botId);
        return {
          ...t,
          botId: rb.id,
          _remoteBot: rb,
        };
      });
      const primaryRemoteBot = resolvedRaceTargets[0]!._remoteBot;

      // Register local external_delegations row first to mint scoped callback URL & token
      const created = this.ctx.orchestrator.createExternalDelegation({
        parentSessionId: callerSess.id,
        ...(input.workstreamId !== undefined ? { workstreamId: input.workstreamId } : {}),
        ...(input.batchKey !== undefined ? { batchKey: input.batchKey } : {}),
        wakePolicy: input.wakePolicy,
        targetHubLabel: peer.label,
        targetProfile: peer.targetProfile ?? null,
        targetBotName:
          resolvedRaceTargets.length > 1
            ? `${primaryRemoteBot.name} (Race ×${resolvedRaceTargets.length})`
            : primaryRemoteBot.name,
        remoteSessionId: `pending_race_${Date.now()}`,
        remoteHubUrl: peer.hubUrl ?? null,
        title: sanitizedTitle,
        branchName: input.branchName ?? null,
        status: "running",
        stepCount: 0,
        ...(input.summary !== undefined && input.summary !== null
          ? { summary: redactSecrets(input.summary) }
          : {}),
        wakeParentOnComplete: input.wakeParentOnComplete,
      });

      const callbackUrl = buildExternalDelegationCallbackUrl(
        this.ctx,
        created.record.id,
        params.requestHeaders,
      );
      const sendCompletionCallback = !(peer.relay && isCallbackUrlUnreachableAcrossRelay(callbackUrl));

      try {
        const raceResp = await this.peerJsonRequest<{
          raceId?: string;
          broadcastId?: string;
          created?: Array<{ sessionId?: string; runId?: string; jobId?: string }>;
        }>(peer, peerToken, "/api/v1/races", {
          method: "POST",
          extraHeaders: {
            "x-caller-id": `federation:${this.ctx.profileName}:${callerSess.id}`,
            "idempotency-key": `fed_race_${created.record.id}`,
          },
          body: {
            targets: resolvedRaceTargets.map(({ _remoteBot: _unused, ...cleanTarget }) => cleanTarget),
            prompt: input.prompt,
            title: sanitizedTitle,
            ...(input.race.isolationMode ? { isolationMode: input.race.isolationMode } : {}),
            ...(input.race.baseRef ? { baseRef: input.race.baseRef } : {}),
            ...(typeof input.race.blindMode === "boolean" ? { blindMode: input.race.blindMode } : {}),
            ...(input.race.projectId ? { projectId: input.race.projectId } : {}),
            ...(input.race.wakePolicy ? { wakePolicy: input.race.wakePolicy } : {}),
            ...(typeof input.useSandbox === "boolean" ? { useSandbox: input.useSandbox } : {}),
            ...(sendCompletionCallback
              ? {
                  completionCallback: {
                    url: callbackUrl,
                    token: created.callbackToken,
                  },
                }
              : {}),
          },
        });

        const firstLane = raceResp.created?.[0];
        const laneSessionIds = [
          ...new Set(
            (raceResp.created ?? [])
              .map((lane) => lane.sessionId?.trim())
              .filter((sid): sid is string => Boolean(sid)),
          ),
        ];
        const remoteSessionId =
          firstLane?.sessionId?.trim() || raceResp.raceId?.trim() || created.record.remoteSessionId;
        this.ctx.coreDb.db
          .prepare(
            `UPDATE external_delegations
             SET remote_session_id = ?, remote_lane_session_ids_json = ?, updated_at = ?
             WHERE id = ?`,
          )
          .run(
            remoteSessionId,
            laneSessionIds.length > 0 ? JSON.stringify(laneSessionIds) : null,
            Date.now(),
            created.record.id,
          );
        const refreshedRecord =
          this.ctx.orchestrator.getExternalDelegation(created.record.id) ?? created.record;
        broadcastExternalDelegationUpdated(this.ctx, refreshedRecord, "created");
        if (peer.relay) {
          this.ensureRelayFastWatcher();
        }

        return {
          toolCategory: "delegate",
          peerId: peer.id,
          targetHubLabel: peer.label,
          targetProfile: peer.targetProfile ?? null,
          targetBotId: primaryRemoteBot.id,
          targetBotName: primaryRemoteBot.name,
          remoteSessionId,
          ...(raceResp.raceId ? { remoteRaceId: raceResp.raceId } : {}),
          ...(firstLane?.runId ? { remoteRunId: firstLane.runId } : {}),
          ...(firstLane?.jobId ? { remoteJobId: firstLane.jobId } : {}),
          externalDelegationId: refreshedRecord.id,
          callbackUrl,
          delegation: refreshedRecord,
        };
      } catch (err) {
        const safeErrMsg = redactSecrets(err instanceof Error ? err.message : String(err));
        const failedUpdate = this.ctx.orchestrator.updateExternalDelegation(created.record.id, {
          status: "failed",
          summary: `Remote race dispatch failed: ${safeErrMsg}`,
          evaluateWakeup: false,
        });
        if (failedUpdate) {
          broadcastExternalDelegationUpdated(this.ctx, failedUpdate.record, "updated");
        }
        throw new GuardrailError(
          "FEDERATION_DISPATCH_FAILED",
          `Failed to dispatch federated race to peer "${peer.id}": ${safeErrMsg}`,
        );
      }
    }

    const remoteBot = resolveRemoteBotOrThrow(input.targetBot!);

    // 2. Create remote session on Peer Hub (or reuse explicit remoteSessionId for follow-ups)
    let remoteSessionId = input.remoteSessionId?.trim() || "";
    if (!remoteSessionId) {
      try {
        const createdSessResp = await this.peerJsonRequest<{ session?: { id?: string } }>(
          peer,
          peerToken,
          "/api/v1/sessions",
          {
            method: "POST",
            body: {
              botId: remoteBot.id,
              title: sanitizedTitle,
              source: "federation",
              ...(input.branchName ? { branchName: input.branchName } : {}),
            },
          },
        );
        const createdId = createdSessResp.session?.id?.trim();
        if (!createdId) {
          throw new Error("Peer Hub returned empty session id");
        }
        remoteSessionId = createdId;
      } catch (err) {
        const msg = err instanceof Error ? err.message : String(err);
        throw new GuardrailError(
          "FEDERATION_DISPATCH_FAILED",
          `Failed to create remote session on peer "${peer.id}": ${redactSecrets(msg)}`,
        );
      }
    }

    // 3. Register local external_delegations ledger row to mint scoped extcb_* callback token
    const created = this.ctx.orchestrator.createExternalDelegation({
      parentSessionId: callerSess.id,
      ...(input.workstreamId !== undefined ? { workstreamId: input.workstreamId } : {}),
      ...(input.batchKey !== undefined ? { batchKey: input.batchKey } : {}),
      wakePolicy: input.wakePolicy,
      targetHubLabel: peer.label,
      targetProfile: peer.targetProfile ?? null,
      targetBotName: remoteBot.name,
      remoteSessionId,
      remoteHubUrl: peer.hubUrl ?? null,
      title: sanitizedTitle,
      branchName: input.branchName ?? null,
      status: "running",
      stepCount: 0,
      ...(input.summary !== undefined && input.summary !== null
        ? { summary: redactSecrets(input.summary) }
        : {}),
      wakeParentOnComplete: input.wakeParentOnComplete,
    });

    const callbackUrl = buildExternalDelegationCallbackUrl(
      this.ctx,
      created.record.id,
      params.requestHeaders,
    );
    const sendCompletionCallback = !(peer.relay && isCallbackUrlUnreachableAcrossRelay(callbackUrl));

    // Broadcast immediately so caller Hub UI renders the cross-Hub node live
    broadcastExternalDelegationUpdated(this.ctx, created.record, "created");

    // 4. Dispatch remote turn with native completionCallback wiring
    const effectiveCwd =
      input.cwd?.trim() || peer.defaultCwd?.trim() || remoteBot.homeDir?.trim() || undefined;
    try {
      const turnReceipt = await this.peerJsonRequest<{
        sessionId?: string;
        runId?: string;
        jobId?: string;
      }>(peer, peerToken, `/api/v1/sessions/${encodeURIComponent(remoteSessionId)}/turns`, {
        method: "POST",
        extraHeaders: {
          "x-caller-id": `federation:${this.ctx.profileName}:${callerSess.id}`,
          "idempotency-key": `fed_${created.record.id}`,
        },
        body: {
          userPrompt: input.prompt,
          ...(effectiveCwd ? { cwd: effectiveCwd } : {}),
          ...(typeof input.useSandbox === "boolean" ? { useSandbox: input.useSandbox } : {}),
          ...(sendCompletionCallback
            ? {
                completionCallback: {
                  url: callbackUrl,
                  token: created.callbackToken,
                },
              }
            : {}),
        },
      });

      const effectiveRemoteSessionId = turnReceipt.sessionId?.trim() || remoteSessionId;
      if (effectiveRemoteSessionId !== remoteSessionId) {
        this.ctx.coreDb.db
          .prepare(
            "UPDATE external_delegations SET remote_session_id = ?, updated_at = ? WHERE id = ?",
          )
          .run(effectiveRemoteSessionId, Date.now(), created.record.id);
      }
      if (peer.relay) {
        this.ensureRelayFastWatcher();
      }
      const latestRecord =
        this.ctx.orchestrator.getExternalDelegation(created.record.id) ?? created.record;
      return {
        toolCategory: "delegate",
        peerId: peer.id,
        targetHubLabel: peer.label,
        targetProfile: peer.targetProfile ?? null,
        targetBotId: remoteBot.id,
        targetBotName: remoteBot.name,
        remoteSessionId: effectiveRemoteSessionId,
        ...(turnReceipt.runId ? { remoteRunId: turnReceipt.runId } : {}),
        ...(turnReceipt.jobId ? { remoteJobId: turnReceipt.jobId } : {}),
        externalDelegationId: latestRecord.id,
        callbackUrl,
        delegation: latestRecord,
      };
    } catch (err) {
      const rawErrMsg = err instanceof Error ? err.message : String(err);
      const safeErrMsg = redactSecrets(rawErrMsg);
      const failedUpdate = this.ctx.orchestrator.updateExternalDelegation(created.record.id, {
        status: "failed",
        summary: `Remote turn dispatch failed: ${safeErrMsg}`,
        evaluateWakeup: false,
      });
      if (failedUpdate) {
        broadcastExternalDelegationUpdated(this.ctx, failedUpdate.record, "updated");
      }
      throw new GuardrailError(
        "FEDERATION_DISPATCH_FAILED",
        `Failed to dispatch turn to peer "${peer.id}" (remoteSession=${remoteSessionId}): ${safeErrMsg}`,
      );
    }
  }

  public async delegateToPeer(params: {
    callerSessionId: string;
    input: FederationDelegateInputRaw;
    requestHeaders?: { host?: string; xForwardedProto?: string };
  }): Promise<FederationDelegateResult> {
    const input = FederationDelegateInputSchema.parse(params.input);
    const { callerSess, peerEntry } = this.validateCallerAndPeer(
      params.callerSessionId,
      input.peerId,
    );
    const peer = peerEntry.config;
    const { rawTitle } = this.preValidateOutboundTask(peerEntry, input);

    const peerToken = this.resolvePeerToken(peer);
    if (!peer.relay && !peerToken) {
      throw new GuardrailError(
        "FEDERATION_PEER_TOKEN_MISSING",
        `FEDERATION_PEER_TOKEN_MISSING: Unable to resolve API token for federation peer "${peer.id}" (configure tokenEnv or tokenFile)`,
      );
    }

    const remoteBots = await this.fetchRemoteBots(peer, peerToken);
    return this.dispatchSingleTaskToPeer({
      callerSess,
      peerEntry,
      peerToken,
      remoteBots,
      input,
      rawTitle,
      requestHeaders: params.requestHeaders,
    });
  }

  /**
   * Native batch cross-Hub delegation:
   * 1. Pre-validates ALL tasks (caller/target allowlists + outbound DLP gate on EVERY task)
   *    strictly fail-closed BEFORE issuing a single network call (zero partial leak).
   * 2. Auto-generates a shared `batchKey` (`fedb_<random>`) when omitted.
   * 3. Dispatches all tasks concurrently (bounded concurrency = 4) with shared `batchKey`
   *    and `wakePolicy` (`wait_all` default) so the parent wakes once when the batch finishes.
   */
  public async delegateBatchToPeer(params: {
    callerSessionId: string;
    input: FederationDelegateBatchInputRaw;
    requestHeaders?: { host?: string; xForwardedProto?: string };
  }): Promise<FederationDelegateBatchResult> {
    const input = FederationDelegateBatchInputSchema.parse(params.input);
    const { callerSess, peerEntry } = this.validateCallerAndPeer(
      params.callerSessionId,
      input.peerId,
    );
    const peer = peerEntry.config;

    // Phase 1: Fail-closed pre-validation of EVERY task before ANY network call
    const preparedTasks: Array<{
      index: number;
      rawTitle: string;
      task: (typeof input.tasks)[number];
    }> = [];
    for (let i = 0; i < input.tasks.length; i++) {
      const task = input.tasks[i]!;
      const { rawTitle } = this.preValidateOutboundTask(peerEntry, task);
      preparedTasks.push({ index: i, rawTitle, task });
    }

    const peerToken = this.resolvePeerToken(peer);
    if (!peer.relay && !peerToken) {
      throw new GuardrailError(
        "FEDERATION_PEER_TOKEN_MISSING",
        `FEDERATION_PEER_TOKEN_MISSING: Unable to resolve API token for federation peer "${peer.id}" (configure tokenEnv or tokenFile)`,
      );
    }

    const batchKey =
      input.batchKey?.trim() || `fedb_${randomBytes(6).toString("hex")}`;

    // Phase 2: Fetch remote bot catalog once, then dispatch concurrently (bounded concurrency = 4)
    const remoteBots = await this.fetchRemoteBots(peer, peerToken);

    const delegationsByIndex = new Array<FederationDelegateResult | undefined>(
      preparedTasks.length,
    );
    const errorsByIndex = new Array<FederationDelegateBatchTaskError | undefined>(
      preparedTasks.length,
    );

    let cursor = 0;
    const workerCount = Math.min(BATCH_DISPATCH_CONCURRENCY, preparedTasks.length);
    const workers = Array.from({ length: workerCount }, async () => {
      while (cursor < preparedTasks.length) {
        const current = cursor;
        cursor += 1;
        const item = preparedTasks[current]!;
        const singleInput: FederationDelegateInput = {
          peerId: input.peerId,
          targetBot: item.task.targetBot,
          prompt: item.task.prompt,
          title: item.task.title,
          cwd: item.task.cwd,
          remoteSessionId: item.task.remoteSessionId,
          branchName: item.task.branchName,
          workstreamId:
            item.task.workstreamId !== undefined ? item.task.workstreamId : input.workstreamId,
          batchKey,
          wakePolicy: input.wakePolicy,
          wakeParentOnComplete: input.wakeParentOnComplete,
          summary: item.task.summary,
          useSandbox: item.task.useSandbox,
          race: item.task.race,
        };
        try {
          const result = await this.dispatchSingleTaskToPeer({
            callerSess,
            peerEntry,
            peerToken,
            remoteBots,
            input: singleInput,
            rawTitle: item.rawTitle,
            requestHeaders: params.requestHeaders,
          });
          delegationsByIndex[item.index] = result;
        } catch (err) {
          const code = err instanceof GuardrailError ? err.code : "FEDERATION_DISPATCH_FAILED";
          const rawMsg = err instanceof Error ? err.message : String(err);
          errorsByIndex[item.index] = {
            index: item.index,
            ...(item.task.targetBot ? { targetBot: item.task.targetBot } : {}),
            title: redactSecrets(item.rawTitle).slice(0, EXTERNAL_DELEGATION_TITLE_MAX_CHARS),
            code,
            message: redactSecrets(rawMsg),
          };
        }
      }
    });
    await Promise.all(workers);

    const delegations = delegationsByIndex.filter(
      (item): item is FederationDelegateResult => item !== undefined,
    );
    const errors = errorsByIndex.filter(
      (item): item is FederationDelegateBatchTaskError => item !== undefined,
    );

    return {
      toolCategory: "delegate",
      peerId: peer.id,
      batchKey,
      wakePolicy: input.wakePolicy,
      delegations,
      errors,
    };
  }

  /**
   * Executes a durable `federation.notify_callback` outbox effect on the Target Hub.
   * Reads the live callback token from `session_completion_callbacks`, POSTs JSON to
   * `callback_url` with `Authorization: Bearer <callback_token>`, fails fast on 401/403/404,
   * retries transient 5xx/network errors via Outbox backoff, and atomically wipes
   * `callback_token = ""` upon successful terminal callback delivery.
   */
  public async deliverCompletionCallback(
    payload: FederationNotifyCallbackOutboxPayload,
  ): Promise<void> {
    const cb = this.ctx.orchestrator.getSessionCompletionCallback(payload.callbackId);
    if (!cb || cb.terminalSentAt !== null || !cb.callbackToken) {
      // Already delivered, token wiped, or session deleted — idempotent no-op
      return;
    }

    if (!isSafeFederationHttpUrl(cb.callbackUrl)) {
      throw new FederationCallbackDeliveryError(
        "Stored federation callback URL failed safety validation",
        { retryable: false },
      );
    }

    let res: FederationHttpResponse;
    try {
      res = await federationHttpRequest(
        cb.callbackUrl,
        {
          method: "POST",
          headers: {
            "content-type": "application/json",
            authorization: `Bearer ${cb.callbackToken}`,
          },
          body: JSON.stringify(payload.body),
          timeoutMs: DEFAULT_FEDERATION_HTTP_TIMEOUT_MS,
        },
        this.fetchImpl,
      );
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err);
      throw new FederationCallbackDeliveryError(
        `Federation callback network error: ${redactSecrets(msg)}`,
        {
          retryable: true,
          maxAttempts: payload.terminal ? 8 : 2,
        },
      );
    }

    if (!res.ok) {
      const failFast = res.status === 401 || res.status === 403 || res.status === 404;
      throw new FederationCallbackDeliveryError(
        `Federation callback rejected with HTTP ${res.status}`,
        {
          retryable: !failFast,
          statusCode: res.status,
          maxAttempts: failFast ? 1 : payload.terminal ? 8 : 2,
        },
      );
    }

    if (payload.terminal) {
      this.ctx.orchestrator.markSessionCompletionCallbackTerminalDelivered(cb.id);
    }
  }

  private findPeerForExternalDelegation(info: {
    remoteHubUrl?: string | null;
    targetHubLabel?: string | null;
    targetProfile?: string | null;
  }): CompiledPeerEntry | null {
    const entries = [...this.peersById.values()];
    if (entries.length === 0) return null;

    const wantedUrl = normalizeHubUrlForMatch(info.remoteHubUrl);
    const wantedProfile = normalizeIdentifier(info.targetProfile);
    const wantedLabel = normalizeIdentifier(info.targetHubLabel);

    if (wantedUrl) {
      const urlMatches = entries.filter(
        (e) => normalizeHubUrlForMatch(e.config.hubUrl) === wantedUrl,
      );
      if (urlMatches.length === 1) return urlMatches[0]!;
      if (urlMatches.length > 1) {
        const exact =
          urlMatches.find(
            (e) =>
              (!wantedProfile || normalizeIdentifier(e.config.targetProfile) === wantedProfile) &&
              (!wantedLabel || normalizeIdentifier(e.config.label) === wantedLabel),
          ) ??
          urlMatches.find(
            (e) => wantedProfile && normalizeIdentifier(e.config.targetProfile) === wantedProfile,
          ) ??
          urlMatches[0]!;
        return exact;
      }
    }

    if (wantedProfile && wantedLabel) {
      const matched = entries.find(
        (e) =>
          normalizeIdentifier(e.config.targetProfile) === wantedProfile &&
          normalizeIdentifier(e.config.label) === wantedLabel,
      );
      if (matched) return matched;
    }

    if (wantedLabel) {
      const labelMatches = entries.filter((e) => normalizeIdentifier(e.config.label) === wantedLabel);
      if (labelMatches.length === 1) return labelMatches[0]!;
    }

    return null;
  }

  private getPersistedRemoteLaneSessionIds(delegationId: string | undefined): string[] {
    if (!delegationId) return [];
    try {
      const row = this.ctx.coreDb.db
        .prepare("SELECT remote_lane_session_ids_json FROM external_delegations WHERE id = ?")
        .get(delegationId) as { remote_lane_session_ids_json?: string | null } | undefined;
      if (!row?.remote_lane_session_ids_json) return [];
      const parsed = JSON.parse(row.remote_lane_session_ids_json);
      if (!Array.isArray(parsed)) return [];
      return [
        ...new Set(
          parsed
            .map((v) => (typeof v === "string" ? v.trim() : ""))
            .filter((v): v is string => v.length > 0),
        ),
      ];
    } catch {
      return [];
    }
  }

  /**
   * Executes a best-effort `federation.cancel_remote` control-lane outbox effect by invoking
   * `POST /api/v1/sessions/:remoteSessionId/cancel` on the Peer Hub using existing outbound
   * federation credentials and timeout settings. For federated races, cancels ALL persisted lanes.
   */
  public async cancelRemoteDelegation(
    payload: FederationCancelRemoteOutboxPayload,
  ): Promise<void> {
    const primarySessionId = payload.remoteSessionId?.trim();
    const persistedLanes = this.getPersistedRemoteLaneSessionIds(payload.externalDelegationId);
    const targetSessionIds = [
      ...new Set([...(primarySessionId ? [primarySessionId] : []), ...persistedLanes]),
    ];
    if (targetSessionIds.length === 0) return;

    const peerEntry = this.findPeerForExternalDelegation({
      remoteHubUrl: payload.remoteHubUrl,
      targetHubLabel: payload.targetHubLabel,
      targetProfile: payload.targetProfile,
    });
    if (!peerEntry) {
      // Manually tracked external delegation without a configured peer — best-effort no-op
      return;
    }
    const peer = peerEntry.config;
    const peerToken = this.resolvePeerToken(peer);
    if (!peer.relay && !peerToken) {
      return;
    }

    let firstErr: FederationCallbackDeliveryError | null = null;
    for (const remoteSessionId of targetSessionIds) {
      let res: FederationHttpResponse;
      try {
        res = await this.requestPeerHttp(
          peer,
          peerToken,
          `/api/v1/sessions/${encodeURIComponent(remoteSessionId)}/cancel`,
          {
            method: "POST",
            headers: {
              "content-type": "application/json",
            },
            body: JSON.stringify({
              reason: `parent_cancelled: ${payload.reason || "user_cancelled"}`,
            }),
            timeoutMs: DEFAULT_FEDERATION_HTTP_TIMEOUT_MS,
          },
        );
      } catch (err) {
        const msg = err instanceof Error ? err.message : String(err);
        if (!firstErr) {
          firstErr = new FederationCallbackDeliveryError(
            `Federation remote cancel network error: ${redactSecrets(msg)}`,
            { retryable: true, maxAttempts: 3 },
          );
        }
        continue;
      }

      if (res.ok || res.status === 404) {
        continue;
      }

      const failFast = res.status === 400 || res.status === 401 || res.status === 403;
      if (!firstErr) {
        firstErr = new FederationCallbackDeliveryError(
          `Federation remote cancel rejected with HTTP ${res.status}`,
          {
            retryable: !failFast,
            statusCode: res.status,
            maxAttempts: failFast ? 1 : 3,
          },
        );
      }
    }
    if (firstErr) {
      throw firstErr;
    }
  }

  /**
   * Immediately enqueues & drains a terminal `"failed"` federation completion callback
   * when node reconnect reconciliation retires a missing run to `interrupted_unknown`
   * (`node_reconcile_missing`), unless the session has a pending async continuation
   * or is no longer in `interrupted_unknown`.
   */
  public enqueueTerminalCallbackForReconciledRun(retired: RetiredRunSummary): string[] {
    try {
      const active = this.ctx.orchestrator.listSessionCompletionCallbacks(retired.sessionId, {
        activeOnly: true,
      });
      if (active.length === 0) return [];

      const sess = this.ctx.orchestrator.getSession(retired.sessionId);
      if (!sess || sess.status !== "interrupted_unknown") return [];
      if (this.ctx.orchestrator.isSessionBusy(retired.sessionId)) return [];
      if (this.ctx.orchestrator.hasUnconsumedLifecycleReportForSession(retired.sessionId)) {
        return [];
      }
      const continuation = this.ctx.orchestrator.hasPendingAsyncContinuation(retired.sessionId);
      if (continuation.waiting) return [];

      let branchName = sess.branchName?.trim() || undefined;
      if (!branchName) {
        const worktrees = this.ctx.orchestrator.listSessionWorktrees(retired.sessionId);
        const primary =
          worktrees.find((w) => w.isPrimary && w.branchName?.trim()) ??
          worktrees.find((w) => w.branchName?.trim());
        branchName = primary?.branchName?.trim() || undefined;
      }

      const enqueued = this.ctx.orchestrator.enqueueFederationTerminalCallbacksForSession({
        sessionId: retired.sessionId,
        generation: retired.generation,
        status: "failed",
        stepCount: sess.stepCount,
        summary:
          "Remote run interrupted during node reconnect reconciliation (interrupted_unknown: node_reconcile_missing)",
        ...(branchName ? { branchName } : {}),
      });
      if (enqueued.length > 0) {
        void this.ctx.outbox.drainLane("channel");
      }
      return enqueued;
    } catch {
      return [];
    }
  }

  private hasConfiguredRelayPeers(): boolean {
    for (const entry of this.peersById.values()) {
      if (entry.config.relay) return true;
    }
    return false;
  }

  private hasActiveRelayDelegations(): boolean {
    if (!this.hasConfiguredRelayPeers()) return false;
    const running = this.ctx.orchestrator.listStaleRunningExternalDelegations(0, Date.now());
    return running.some((d) => Boolean(this.findPeerForExternalDelegation(d)?.config.relay));
  }

  private ensureRelayFastWatcher(): void {
    if (this.disposed || this.relayPollTimer || this.relayPollIntervalMs <= 0) return;
    if (!this.hasConfiguredRelayPeers()) return;
    this.relayPollTimer = setInterval(() => {
      void this.reconcileStaleExternalDelegations({
        staleThresholdMs: 0,
        relayOnly: true,
      })
        .then(() => {
          if (!this.hasActiveRelayDelegations()) {
            this.stopRelayFastWatcher();
          }
        })
        .catch(() => undefined);
    }, this.relayPollIntervalMs);
    this.relayPollTimer.unref?.();
  }

  private stopRelayFastWatcher(): void {
    if (this.relayPollTimer) {
      clearInterval(this.relayPollTimer);
      this.relayPollTimer = null;
    }
  }

  public startLivenessReconciler(): void {
    if (!this.livenessTimer && this.livenessIntervalMs > 0) {
      this.livenessTimer = setInterval(() => {
        void this.reconcileStaleExternalDelegations().catch(() => undefined);
      }, this.livenessIntervalMs);
      this.livenessTimer.unref?.();
    }
    if (this.hasActiveRelayDelegations()) {
      this.ensureRelayFastWatcher();
    }
  }

  public stopLivenessReconciler(): void {
    if (this.livenessTimer) {
      clearInterval(this.livenessTimer);
      this.livenessTimer = null;
    }
    this.stopRelayFastWatcher();
  }

  public async dispose(): Promise<void> {
    this.disposed = true;
    this.stopLivenessReconciler();
    for (const [peerId] of [...this.relayClientsByPeerId.entries()]) {
      this.evictRelayClient(peerId);
    }
  }

  private async fetchRemoteSessionEventsBestEffort(
    peer: FederationPeerConfig,
    peerToken: string | null,
    remoteSessionId: string,
  ): Promise<Array<{ kind?: string; payload?: Record<string, unknown> }> | null> {
    try {
      const res = await this.requestPeerHttp(
        peer,
        peerToken,
        `/api/v1/sessions/${encodeURIComponent(remoteSessionId)}/events?tail=10`,
        {
          method: "GET",
          timeoutMs: DEFAULT_FEDERATION_HTTP_TIMEOUT_MS,
        },
      );
      if (!res.ok) return null;
      const body = (await res.json()) as { events?: unknown };
      if (!Array.isArray(body?.events)) return null;
      return body.events.filter(
        (ev): ev is { kind?: string; payload?: Record<string, unknown> } =>
          Boolean(ev && typeof ev === "object" && !Array.isArray(ev)),
      );
    } catch {
      return null;
    }
  }

  /**
   * Probes stale `running` external delegations (no update for `>= staleThresholdMs`) on their
   * Peer Hubs via `GET /api/v1/sessions/:remoteSessionId`. When a remote session has reached a
   * terminal state (`idle`/`closed`/`error`/`cancelled`/`interrupted_unknown`) with no pending
   * async continuations, synthesizes the missed completion update so `wait_all` batches unblock
   * and parent sessions wake cleanly.
   */
  public async reconcileStaleExternalDelegations(opts?: {
    staleThresholdMs?: number;
    now?: number;
    relayOnly?: boolean;
  }): Promise<FederationLivenessReconcileSummary> {
    const summary: FederationLivenessReconcileSummary = {
      checked: 0,
      reconciledIds: [],
      wokeParentSessionIds: [],
      skippedActiveIds: [],
      failedProbeIds: [],
    };
    if (this.livenessSweepInFlight) return summary;
    this.livenessSweepInFlight = true;

    try {
      const thresholdMs =
        typeof opts?.staleThresholdMs === "number" && Number.isFinite(opts.staleThresholdMs)
          ? Math.max(0, Math.trunc(opts.staleThresholdMs))
          : this.staleThresholdMs;
      const now = opts?.now ?? Date.now();
      const stale = this.ctx.orchestrator.listStaleRunningExternalDelegations(thresholdMs, now);
      if (stale.length === 0) return summary;

      for (const delegation of stale) {
        const peerEntry = this.findPeerForExternalDelegation(delegation);
        if (!peerEntry) continue;
        const peer = peerEntry.config;
        if (opts?.relayOnly && !peer.relay) continue;
        const peerToken = this.resolvePeerToken(peer);
        if (!peer.relay && !peerToken) continue;

        summary.checked += 1;

        const persistedLanes = this.getPersistedRemoteLaneSessionIds(delegation.id);
        const targetLaneIds =
          persistedLanes.length > 1 ? persistedLanes : [delegation.remoteSessionId];

        const probeSingleRemoteSession = async (
          startRemoteId: string,
        ): Promise<{
          effectiveRemoteId: string;
          probedBody: Record<string, unknown> | null;
          notFound: boolean;
          probeError: boolean;
        }> => {
          let effectiveRemoteId = startRemoteId;
          let probedBody: Record<string, unknown> | null = null;
          let notFound = false;
          let probeError = false;

          const visitedRemoteIds = new Set<string>();
          for (let hop = 0; hop <= MAX_REMOTE_ROLLOVER_HOPS; hop++) {
            if (visitedRemoteIds.has(effectiveRemoteId)) break;
            visitedRemoteIds.add(effectiveRemoteId);

            let res: FederationHttpResponse;
            try {
              res = await this.requestPeerHttp(
                peer,
                peerToken,
                `/api/v1/sessions/${encodeURIComponent(effectiveRemoteId)}`,
                {
                  method: "GET",
                  timeoutMs: DEFAULT_FEDERATION_HTTP_TIMEOUT_MS,
                },
              );
            } catch {
              probeError = true;
              break;
            }

            if (res.status === 404) {
              notFound = true;
              break;
            }
            if (!res.ok) {
              probeError = true;
              break;
            }

            let parsed: unknown;
            try {
              parsed = await res.json();
            } catch {
              probeError = true;
              break;
            }
            if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) {
              probeError = true;
              break;
            }
            probedBody = parsed as Record<string, unknown>;
            const remoteSess =
              probedBody.session &&
              typeof probedBody.session === "object" &&
              !Array.isArray(probedBody.session)
                ? (probedBody.session as Record<string, unknown>)
                : null;
            const rolledOverTo =
              typeof remoteSess?.rolledOverTo === "string" &&
              remoteSess.rolledOverTo.trim().length > 0
                ? remoteSess.rolledOverTo.trim()
                : null;
            if (rolledOverTo && !visitedRemoteIds.has(rolledOverTo)) {
              effectiveRemoteId = rolledOverTo;
              continue;
            }
            break;
          }

          return { effectiveRemoteId, probedBody, notFound, probeError };
        };

        if (targetLaneIds.length > 1) {
          const laneResults: Array<{
            effectiveRemoteId: string;
            probedBody: Record<string, unknown> | null;
            notFound: boolean;
            probeError: boolean;
          }> = [];
          let anyProbeError = false;
          for (const laneId of targetLaneIds) {
            const probed = await probeSingleRemoteSession(laneId);
            laneResults.push(probed);
            if (probed.probeError) anyProbeError = true;
          }
          const updatedLaneIds = laneResults.map((r) => r.effectiveRemoteId);
          const lanesChanged = updatedLaneIds.some((id, idx) => id !== targetLaneIds[idx]);
          if (lanesChanged) {
            this.ctx.coreDb.db
              .prepare(
                `UPDATE external_delegations
                 SET remote_session_id = ?, remote_lane_session_ids_json = ?, updated_at = ?
                 WHERE id = ?`,
              )
              .run(updatedLaneIds[0] ?? delegation.remoteSessionId, JSON.stringify(updatedLaneIds), now, delegation.id);
          }
          if (anyProbeError) {
            summary.failedProbeIds.push(delegation.id);
            continue;
          }
          let anyActive = false;
          let completedLanes = 0;
          let cancelledLanes = 0;
          let failedLanes = 0;
          let summedLaneStepCount = 0;
          for (const lr of laneResults) {
            if (lr.notFound) {
              failedLanes += 1;
              continue;
            }
            const body = lr.probedBody!;
            const remoteSess =
              body.session && typeof body.session === "object" && !Array.isArray(body.session)
                ? (body.session as Record<string, unknown>)
                : body;
            if (typeof remoteSess.stepCount === "number" && Number.isFinite(remoteSess.stepCount)) {
              summedLaneStepCount += Math.max(0, Math.trunc(remoteSess.stepCount));
            }
            const pendingAsyncObj =
              body.pendingAsyncContinuation &&
              typeof body.pendingAsyncContinuation === "object" &&
              !Array.isArray(body.pendingAsyncContinuation)
                ? (body.pendingAsyncContinuation as { waiting?: unknown })
                : null;
            const hasPending =
              body.hasPendingAsyncContinuation === true ||
              remoteSess.hasPendingAsyncContinuation === true ||
              pendingAsyncObj?.waiting === true;
            const rawStatus =
              typeof remoteSess.status === "string" ? remoteSess.status.trim().toLowerCase() : "";
            const rawDerived =
              typeof remoteSess.derivedState === "string"
                ? remoteSess.derivedState.trim().toLowerCase()
                : typeof body.derivedState === "string"
                  ? body.derivedState.trim().toLowerCase()
                  : "";
            if (
              hasPending ||
              ACTIVE_REMOTE_SESSION_STATUSES.has(rawStatus) ||
              ACTIVE_REMOTE_DERIVED_STATES.has(rawDerived) ||
              !TERMINAL_REMOTE_SESSION_STATUSES.has(rawStatus)
            ) {
              anyActive = true;
              continue;
            }
            if (rawStatus === "cancelled") cancelledLanes += 1;
            else if (
              rawStatus === "error" ||
              rawStatus === "failed" ||
              rawStatus === "interrupted_unknown" ||
              rawDerived === "error"
            ) {
              failedLanes += 1;
            } else {
              completedLanes += 1;
            }
          }
          const nextRaceStepCount = Math.max(delegation.stepCount, summedLaneStepCount);
          if (anyActive) {
            if (nextRaceStepCount > delegation.stepCount) {
              const updated = this.ctx.orchestrator.updateExternalDelegation(delegation.id, {
                stepCount: nextRaceStepCount,
                evaluateWakeup: false,
              });
              if (updated) {
                broadcastExternalDelegationUpdated(this.ctx, updated.record, "updated");
              }
            }
            summary.skippedActiveIds.push(delegation.id);
            continue;
          }
          const raceStatus: Extract<ExternalDelegationStatus, "completed" | "failed" | "cancelled"> =
            completedLanes > 0
              ? "completed"
              : cancelledLanes === laneResults.length
                ? "cancelled"
                : "failed";
          const beforeRace = this.ctx.orchestrator.getExternalDelegation(delegation.id);
          const wasRaceTerminalBefore = isExternalDelegationTerminalStatus(beforeRace?.status);
          const updated = this.ctx.orchestrator.updateExternalDelegation(delegation.id, {
            status: raceStatus,
            ...(nextRaceStepCount > 0 || delegation.stepCount > 0
              ? { stepCount: nextRaceStepCount }
              : {}),
            summary: `Reconciled federated race (${completedLanes} completed, ${failedLanes} failed, ${cancelledLanes} cancelled across ${laneResults.length} lanes)`,
            evaluateWakeup: true,
          });
          if (!updated) continue;
          summary.reconciledIds.push(delegation.id);
          broadcastExternalDelegationUpdated(this.ctx, updated.record, "updated");
          if (!wasRaceTerminalBefore && isExternalDelegationTerminalStatus(updated.record.status)) {
            emitFederationCompletedHook(this.ctx, updated.record, { peerId: peer.id });
          }
          if (updated.shouldWakeParent) {
            const wake = await dispatchExternalDelegationWakeup(
              this.ctx,
              updated.record.parentSessionId,
              updated.wakeRecords,
            );
            if (wake.woke && wake.targetSessionId) {
              summary.wokeParentSessionIds.push(wake.targetSessionId);
            }
          }
          continue;
        }

        const singleProbe = await probeSingleRemoteSession(delegation.remoteSessionId);
        const { effectiveRemoteId, probedBody, notFound, probeError } = singleProbe;

        if (effectiveRemoteId !== delegation.remoteSessionId) {
          // Persist remote rollover target so future liveness checks & remote cancels target the successor session
          this.ctx.coreDb.db
            .prepare(
              "UPDATE external_delegations SET remote_session_id = ?, updated_at = ? WHERE id = ?",
            )
            .run(effectiveRemoteId, now, delegation.id);
        }

        if (probeError) {
          summary.failedProbeIds.push(delegation.id);
          continue;
        }

        let synthesizedStatus: Extract<
          ExternalDelegationStatus,
          "completed" | "failed" | "cancelled"
        > | null = null;
        let stepCount: number | undefined;
        let branchName: string | undefined;
        let synthesizedSummary: string | undefined;
        let prUrl: string | undefined;

        if (notFound) {
          synthesizedStatus = "failed";
          synthesizedSummary =
            "Remote session not found on Peer Hub (reconciled by federation liveness check)";
        } else if (probedBody) {
          const remoteSess =
            probedBody.session &&
            typeof probedBody.session === "object" &&
            !Array.isArray(probedBody.session)
              ? (probedBody.session as Record<string, unknown>)
              : probedBody;

          const pendingAsyncObj =
            probedBody.pendingAsyncContinuation &&
            typeof probedBody.pendingAsyncContinuation === "object" &&
            !Array.isArray(probedBody.pendingAsyncContinuation)
              ? (probedBody.pendingAsyncContinuation as { waiting?: unknown })
              : null;
          const hasPendingContinuation =
            probedBody.hasPendingAsyncContinuation === true ||
            remoteSess.hasPendingAsyncContinuation === true ||
            pendingAsyncObj?.waiting === true;

          const rawStatus =
            typeof remoteSess.status === "string" ? remoteSess.status.trim().toLowerCase() : "";
          const rawDerived =
            typeof remoteSess.derivedState === "string"
              ? remoteSess.derivedState.trim().toLowerCase()
              : typeof probedBody.derivedState === "string"
                ? probedBody.derivedState.trim().toLowerCase()
                : "";

          const rawStepCount =
            typeof remoteSess.stepCount === "number" && Number.isFinite(remoteSess.stepCount)
              ? remoteSess.stepCount
              : undefined;
          const nextStepCount =
            rawStepCount !== undefined
              ? Math.max(delegation.stepCount, Math.trunc(rawStepCount))
              : delegation.stepCount;
          const probedBranchName =
            typeof remoteSess.branchName === "string" && remoteSess.branchName.trim().length > 0
              ? remoteSess.branchName.trim()
              : undefined;

          if (
            hasPendingContinuation ||
            ACTIVE_REMOTE_SESSION_STATUSES.has(rawStatus) ||
            ACTIVE_REMOTE_DERIVED_STATES.has(rawDerived) ||
            !TERMINAL_REMOTE_SESSION_STATUSES.has(rawStatus)
          ) {
            const stepChanged = nextStepCount > delegation.stepCount;
            const branchChanged =
              probedBranchName !== undefined &&
              probedBranchName !== (delegation.branchName ?? null);
            if (stepChanged || branchChanged) {
              const updated = this.ctx.orchestrator.updateExternalDelegation(delegation.id, {
                ...(stepChanged ? { stepCount: nextStepCount } : {}),
                ...(branchChanged ? { branchName: probedBranchName } : {}),
                evaluateWakeup: false,
              });
              if (updated) {
                broadcastExternalDelegationUpdated(this.ctx, updated.record, "updated");
              }
            }
            summary.skippedActiveIds.push(delegation.id);
            continue;
          }

          if (rawStepCount !== undefined) {
            stepCount = nextStepCount;
          }
          if (probedBranchName) {
            branchName = probedBranchName;
          }

          if (rawStatus === "cancelled") {
            synthesizedStatus = "cancelled";
          } else if (
            rawStatus === "error" ||
            rawStatus === "failed" ||
            rawStatus === "interrupted_unknown" ||
            rawDerived === "error"
          ) {
            synthesizedStatus = "failed";
          } else {
            synthesizedStatus = "completed";
          }

          // Best-effort event inspection to recover final assistant summary, PR URL, or error/cancel reason
          const events = await this.fetchRemoteSessionEventsBestEffort(
            peer,
            peerToken,
            effectiveRemoteId,
          );
          if (events && events.length > 0) {
            for (let i = events.length - 1; i >= 0; i--) {
              const ev = events[i]!;
              const evPayload =
                ev.payload && typeof ev.payload === "object" && !Array.isArray(ev.payload)
                  ? ev.payload
                  : {};
              if (ev.kind === "assistant_final") {
                const text = typeof evPayload.finalText === "string" ? evPayload.finalText.trim() : "";
                if (text) {
                  synthesizedSummary = redactSecrets(text).slice(
                    0,
                    EXTERNAL_DELEGATION_SUMMARY_MAX_CHARS,
                  );
                  prUrl = extractFirstSafePullRequestUrl(text);
                }
                break;
              }
              if (ev.kind === "error") {
                if (synthesizedStatus === "completed") {
                  synthesizedStatus = "failed";
                }
                const errMsg =
                  typeof evPayload.message === "string" && evPayload.message.trim()
                    ? evPayload.message.trim()
                    : typeof evPayload.code === "string" && evPayload.code.trim()
                      ? evPayload.code.trim()
                      : "Remote turn failed";
                synthesizedSummary = redactSecrets(errMsg).slice(
                  0,
                  EXTERNAL_DELEGATION_SUMMARY_MAX_CHARS,
                );
                break;
              }
              if (
                ev.kind === "cancelled" ||
                (ev.kind === "job_state" && evPayload.state === "cancelled")
              ) {
                if (synthesizedStatus === "completed") {
                  synthesizedStatus = "cancelled";
                }
                const cancelReason =
                  typeof evPayload.reason === "string" && evPayload.reason.trim()
                    ? evPayload.reason.trim()
                    : "Remote session cancelled";
                synthesizedSummary = redactSecrets(cancelReason).slice(
                  0,
                  EXTERNAL_DELEGATION_SUMMARY_MAX_CHARS,
                );
                break;
              }
            }
          }

          if (!synthesizedSummary && !delegation.summary) {
            synthesizedSummary =
              synthesizedStatus === "completed"
                ? "Reconciled as completed by federation liveness check (missed completion callback)"
                : synthesizedStatus === "cancelled"
                  ? "Reconciled as cancelled by federation liveness check"
                  : `Reconciled as failed by federation liveness check (remote status: ${rawStatus})`;
          }
        }

        if (!synthesizedStatus) continue;

        const beforeSingle = this.ctx.orchestrator.getExternalDelegation(delegation.id);
        const wasSingleTerminalBefore = isExternalDelegationTerminalStatus(beforeSingle?.status);
        const updated = this.ctx.orchestrator.updateExternalDelegation(delegation.id, {
          status: synthesizedStatus,
          ...(stepCount !== undefined ? { stepCount } : {}),
          ...(synthesizedSummary !== undefined ? { summary: synthesizedSummary } : {}),
          ...(branchName ? { branchName } : {}),
          ...(prUrl ? { prUrl } : {}),
          evaluateWakeup: true,
        });
        if (!updated) continue;

        summary.reconciledIds.push(delegation.id);
        broadcastExternalDelegationUpdated(this.ctx, updated.record, "updated");
        if (!wasSingleTerminalBefore && isExternalDelegationTerminalStatus(updated.record.status)) {
          emitFederationCompletedHook(this.ctx, updated.record, { peerId: peer.id });
        }

        if (updated.shouldWakeParent) {
          const wake = await dispatchExternalDelegationWakeup(
            this.ctx,
            updated.record.parentSessionId,
            updated.wakeRecords,
          );
          if (wake.woke && wake.targetSessionId) {
            summary.wokeParentSessionIds.push(wake.targetSessionId);
          }
        }
      }

      return summary;
    } finally {
      this.livenessSweepInFlight = false;
    }
  }
}
