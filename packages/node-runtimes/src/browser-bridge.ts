import { spawn } from "node:child_process";
import { createHash, randomUUID } from "node:crypto";
import {
  closeSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  openSync,
  readdirSync,
  readFileSync,
  readSync,
  rmSync,
  statSync,
} from "node:fs";
import { homedir, tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { StringDecoder } from "node:string_decoder";
import WebSocket from "ws";
import {
  BrowserExtractSpecSchema,
  BrowserFlowCompileParamsSchema,
  BrowserFlowRunParamsSchema,
  BrowserNetworkRequestSummarySchema,
  BrowserScreenshotCropSchema,
  BrowserScreenshotFormatSchema,
  DEFAULT_BROWSER_DOWNLOAD_TIMEOUT_MS,
  MAX_BROWSER_DOWNLOAD_BYTES,
  MAX_BROWSER_DOWNLOAD_CHUNK_BYTES,
  MAX_BROWSER_LONG_ACTION_TIMEOUT_MS,
  type BrowserAcquireResult,
  type BrowserActionParams,
  type BrowserChallengeInfo,
  type BrowserDownloadReadChunkParams,
  type BrowserDownloadReadChunkResult,
  type BrowserEscalateModeParams,
  type BrowserEscalateModeResult,
  type BrowserExtractField,
  type BrowserExtractSpec,
  type BrowserFinalObserve,
  type BrowserFlowAssertion,
  type BrowserFlowCompileParams,
  type BrowserFlowRunParamsInput,
  type BrowserFlowRunResult,
  type BrowserFlowStep,
  type BrowserFocusWindowParams,
  type BrowserFocusWindowResult,
  type BrowserInputEvent,
  type BrowserInputMode,
  type BrowserLaunchMode,
  type BrowserLeaseRequest,
  type BrowserListProfilesResult,
  type BrowserListTabsResult,
  type BrowserNavigateAction,
  type BrowserNavigateParams,
  type BrowserNetworkRequestSummary,
  type BrowserPopupDescriptor,
  type BrowserProfileSummary,
  type BrowserSsoHealth,
  type BrowserSsoProbeParams,
  type BrowserStateSummary,
  type BrowserStreamEvent,
  type BrowserStreamFrame,
  type BrowserStreamTabInfo,
  type BrowserTabInfo,
  type BrowserTabLease,
  type BrowserTabOwner,
} from "@nous/protocol";
import {
  assertLoopbackAttachCdpUrl,
  assertLoopbackCdpUrl,
  BrowserCdpHotChannelPool,
  CdpFallbackError,
  CdpNonLoopbackError,
  isAgentBrowserRefTarget,
  isHotEligibleCssSelector,
  isHotEligibleLocator,
  type CdpBrowserConnection,
  type CdpCaptureScreenshotOptions,
  type CdpPostActionObservation,
} from "./browser-cdp-hot-channel.js";
import { BrowserConcurrencyGate } from "./browser-concurrency-gate.js";
import {
  compileTrajectoryToBrowserFlow,
  LeaseTrajectoryBuffer,
  type CompiledBrowserFlowResult,
  type RecordedBrowserTrajectoryEntry,
  type RecordTrajectoryInput,
} from "./browser-flow-compiler.js";
import {
  BrowserFlowInputError,
  executeBrowserFlow,
  type FlowStepExecutionContext,
} from "./browser-flow-runner.js";
import {
  BrowserScriptExecutionError,
  DEFAULT_BROWSER_SCRIPT_MAX_OPS,
  DEFAULT_BROWSER_SCRIPT_TIMEOUT_MS,
  MAX_BROWSER_SCRIPT_TIMEOUT_MS,
  runSandboxedBrowserScript,
  type BrowserScriptOpName,
} from "./browser-script-runner.js";
import { detectBrowserChallenge } from "./browser-challenge.js";
import {
  BROWSER_DOWNLOAD_INLINE_MAX_BYTES,
  BROWSER_DOWNLOAD_TRANSFER_TTL_MS,
  computeFileSha256AndSize,
  copyDownloadToValidatedPath,
  detectBrowserDownloadMimeType,
  readFileHeaderBytes,
  removePathBestEffort,
  sanitizeBrowserDownloadFilename,
  type BrowserNodeDownloadPayload,
} from "./browser-download.js";
import { resolveAgentBrowserBinary } from "./doctor.js";
import {
  focusNativeBrowserWindow,
  hasGraphicalDesktopSession,
  type FocusNativeBrowserWindowOptions,
  type FocusNativeBrowserWindowResult,
} from "./platform/browser-window.js";
import {
  killProcessTree,
  sanitizeSubprocessEnv,
  unwrapWindowsCommandShim,
} from "./platform/process-tree.js";

const DEFAULT_CLI_TIMEOUT_MS = 45_000;
const INITIAL_TAB_NAV_WAIT_TIMEOUT_MS = 10_000;
const MAX_CLI_OUTPUT_BYTES = 16 * 1024 * 1024;
const MAX_SCREENSHOT_BYTES = 4 * 1024 * 1024;
const DEFAULT_IDLE_LEASE_TTL_MS = 35 * 60 * 1000;
const DEFAULT_IDLE_REAPER_INTERVAL_MS = 60 * 1000;
const MAX_VIEWERS_PER_PROFILE = 8;
const DEFAULT_VIEWER_ID = "default";
const MAX_WS_CHAR_INSERT_LENGTH = 256;
const INSERT_TEXT_CONTROL_CHAR_RE = /[\x00-\x1f\x7f]/;
const SESSION_RESET_ERROR_RE =
  /timed out|not launched|closed|disconnected|daemon|socket|econn|epipe|target.*not found|browser.*exit|session/i;
const ALLOWED_POINTER_ACTIONS = new Set([
  "move",
  "click",
  "dblclick",
  "hover",
  "scroll",
  "down",
  "up",
]);

const NAVIGATION_CAPABLE_ACTIONS = new Set<BrowserActionParams["action"]>([
  "open",
  "click",
  "dblclick",
  "hover",
  "fill",
  "insert_text",
  "press",
  "select",
  "scroll",
  "upload",
  "back",
  "forward",
  "reload",
  "wait",
  "dialog",
  "frame",
]);

const OBSERVATION_DOMAIN_CHECK_ACTIONS = new Set<BrowserActionParams["action"]>([
  "snapshot",
  "get_text",
  "extract",
  "network",
  "screenshot",
  "errors",
  "console",
  "get_url",
]);

export type BrowserGuardErrorCode =
  | "BROWSER_DOMAIN_BLOCKED"
  | "BROWSER_SCHEME_BLOCKED"
  | "BROWSER_LEASE_GONE"
  | "BROWSER_HEADED_UNAVAILABLE"
  | "BROWSER_ATTACH_UNSUPPORTED";

export class BrowserGuardError extends Error {
  constructor(
    public readonly code: BrowserGuardErrorCode,
    message: string,
  ) {
    super(`${code}: ${message}`);
    this.name = "BrowserGuardError";
  }
}

export interface BrowserCliRunOptions {
  signal?: AbortSignal;
  timeoutMs?: number;
  /** Optional UTF-8 payload piped to child stdin (e.g. `batch --json --omit-command` zero-argv input). */
  stdin?: string;
}

export interface BrowserCliExecutor {
  run(
    args: string[],
    env?: NodeJS.ProcessEnv,
    opts?: BrowserCliRunOptions,
  ): Promise<{ stdout: string; stderr: string }>;
}

export interface BrowserBridgeOptions {
  binaryPath?: string;
  extraBinDirs?: string[];
  /** Root directory storing persistent Chrome profile folders (`<profilesDir>/<profileId>`). */
  profilesDir?: string;
  /** Optional CLI executor override for offline unit testing. */
  executor?: BrowserCliExecutor;
  /** Optional custom stream WebSocket factory (for offline tests). */
  createStreamSocket?: (url: string) => WebSocket;
  /**
   * Enable or disable the loopback CDP WebSocket hot channel.
   * Defaults to `true` for real `agent-browser` executions (or when `createCdpSocket` is passed),
   * and `false` for custom mock `executor` test harnesses unless explicitly enabled.
   */
  enableCdpHotChannel?: boolean;
  /** Optional custom CDP WebSocket factory (for offline CDP hot-channel tests). */
  createCdpSocket?: (url: string) => WebSocket;
  /** Optional idle timeout for pooled CDP hot-channel WebSocket connections. */
  cdpIdleTimeoutMs?: number;
  /** Optional Node-side upload file path security guard (enforced on `browser.action` and `browser.flow_run`). */
  validateUploadFiles?: (files: string[]) => string[];
  /** Optional Node-side download savePath security guard (enforced on `browser.action` and `browser.flow_run`). */
  validateDownloadSavePath?: (savePath: string) => string;
  /** Optional observability hook invoked whenever a CLI subprocess / executor call is launched. */
  onCliSpawn?: (args: string[]) => void;
  /** Optional graphical desktop availability probe override (for deterministic testing). */
  hasGraphicalDesktop?: () => boolean;
  /** Optional native OS window foreground activation override (for deterministic testing). */
  focusNativeWindow?: (
    opts?: FocusNativeBrowserWindowOptions,
  ) => Promise<FocusNativeBrowserWindowResult>;
}

export interface BrowserScreenshotPayload {
  mimeType: "image/jpeg" | "image/png";
  base64: string;
  byteSize: number;
  annotations?: unknown[];
  label?: string;
  compacted?: boolean;
}

export interface BrowserActionResult {
  leaseId: string;
  action: BrowserActionParams["action"];
  output: string;
  ok?: boolean;
  error?: string;
  screenshot?: BrowserScreenshotPayload;
  keyframes?: BrowserScreenshotPayload[];
  download?: BrowserNodeDownloadPayload;
  networkRequests?: BrowserNetworkRequestSummary[];
  extracted?: Array<Record<string, string | null>>;
  logs?: string[];
  result?: unknown;
  paused?: boolean;
  takeoverId?: string;
  stateSummary?: BrowserStateSummary;
}

export interface BrowserStreamStartOptions {
  profileId: string;
  viewerId?: string;
  maxFps?: number;
  onFrame?: (frame: BrowserStreamFrame) => void;
  onEvent?: (event: BrowserStreamEvent) => void;
  onClose?: (reason?: string) => void;
}

export interface BrowserStreamStartResult {
  profileId: string;
  viewerId: string;
  streamPort: number;
  maxFps: number;
}

export interface BrowserPauseLeaseResult {
  leaseId: string;
  paused: boolean;
  takeoverId?: string;
}

export interface BrowserResumeLeaseResult {
  leaseId: string;
  paused: boolean;
}

export interface BrowserFocusTabResult {
  profileId: string;
  target: string;
  focused: boolean;
}

export interface BrowserCloseTabResult {
  profileId: string;
  target: string;
  closed: boolean;
  releasedLeaseId?: string;
}

export interface BrowserNavigateResult {
  profileId: string;
  action: BrowserNavigateAction;
  url?: string;
  output: string;
}

interface InternalLease extends BrowserTabLease {
  label: string;
  allowedDomains: string[];
  ephemeral: boolean;
  sessionName: string;
  owner: BrowserTabOwner;
  lastUsedAt: number;
  inSubframe?: boolean;
  launchMode: BrowserLaunchMode;
  inputMode: BrowserInputMode;
  cdpUrl?: string;
  autoEscalateHeaded?: boolean;
  autoEscalated?: boolean;
  challenge?: BrowserChallengeInfo;
  /** Per-lease isolated temporary download directory (never user ~/Downloads; cleaned on release/evict/dispose). */
  downloadDir?: string;
  /** Tracks whether `Browser.setDownloadBehavior` was modified on an attached user Chrome. */
  modifiedAttachDownloadBehavior?: boolean;
}

interface ActiveDownloadTransfer {
  transferId: string;
  leaseId: string;
  filePath: string;
  byteSize: number;
  sha256: string;
  mimeType: string;
  suggestedFilename: string;
  createdAt: number;
  timer: ReturnType<typeof setTimeout>;
}

interface ProfileRuntimeMode {
  launchMode: BrowserLaunchMode;
  inputMode: BrowserInputMode;
  cdpUrl?: string;
}

interface ActiveStream {
  profileId: string;
  viewerId: string;
  viewerKey: string;
  ws: WebSocket;
  streamPort: number;
  maxFps: number;
  framesForwarded: number;
  acksForwarded: number;
  closeNotified: boolean;
  closeReason?: string;
  onFrame?: (frame: BrowserStreamFrame) => void;
  onEvent?: (event: BrowserStreamEvent) => void;
  onClose?: (reason?: string) => void;
}

interface RawAgentBrowserTab {
  tabId?: string;
  targetId?: string;
  label?: string | null;
  title?: string;
  url?: string;
  active?: boolean;
}

interface RawNetworkRequest {
  requestId?: string;
  id?: string;
  method?: string;
  url?: string;
  status?: number | null;
  resourceType?: string;
  durationMs?: number | null;
  failed?: boolean;
}

function sanitizeSessionToken(raw: string): string {
  const cleaned = raw.replace(/[^a-zA-Z0-9_-]/g, "_").slice(0, 48);
  return cleaned || "default";
}

function normalizeViewerId(viewerId?: string): string {
  const trimmed = viewerId?.trim();
  return trimmed ? trimmed : DEFAULT_VIEWER_ID;
}

function makeStreamKey(profileKey: string, viewerId: string): string {
  return `${profileKey}::${viewerId}`;
}

function assertNonFlagArg(label: string, value: string): string {
  if (value.trimStart().startsWith("-")) {
    throw new Error(`Invalid browser ${label}: value must not start with "-"`);
  }
  return value;
}

function makeTabLabel(idx: number): string {
  // agent-browser labels must start with a letter and cannot match reserved t<N>/T<N>
  return `lease_${idx}_${randomUUID().replaceAll("-", "").slice(0, 6)}`;
}

function urlsMatchForProbe(currentRaw: string, checkUrl: string): boolean {
  try {
    const a = new URL(currentRaw);
    const b = new URL(checkUrl);
    return (
      a.origin === b.origin &&
      a.pathname.replace(/\/+$/, "") === b.pathname.replace(/\/+$/, "") &&
      a.search === b.search
    );
  } catch {
    return currentRaw === checkUrl;
  }
}

function makeAbortError(reason?: unknown): Error {
  const err = new Error(
    reason instanceof Error
      ? `Browser action aborted: ${reason.message}`
      : typeof reason === "string" && reason.trim()
        ? `Browser action aborted: ${reason}`
        : "Browser action aborted",
  );
  err.name = "AbortError";
  return err;
}

function isSessionResetError(err: unknown): boolean {
  if (err instanceof Error && err.name === "AbortError") return true;
  const msg = err instanceof Error ? err.message : String(err);
  return SESSION_RESET_ERROR_RE.test(msg);
}

function sanitizeInsertTextError(err: unknown, sensitiveText: string): Error {
  const raw = err instanceof Error ? err.message : String(err);
  const redacted =
    sensitiveText && sensitiveText.length >= 2
      ? raw.split(sensitiveText).join("[REDACTED]")
      : raw;
  const wrapped = new Error(redactBrowserText(redacted));
  if (err instanceof Error && err.name) {
    wrapped.name = err.name;
  }
  return wrapped;
}

function unwrapAgentBrowserJson<T>(raw: string): T {
  const parsed = JSON.parse(raw) as { data?: T } & T;
  return (parsed && typeof parsed === "object" && "data" in parsed && parsed.data !== undefined
    ? parsed.data
    : parsed) as T;
}

function tryParseJson(raw: string): unknown {
  const trimmed = raw.trim();
  if (!trimmed || (trimmed[0] !== "{" && trimmed[0] !== "[")) return null;
  try {
    return JSON.parse(trimmed) as unknown;
  } catch {
    return null;
  }
}

interface AgentBrowserBatchRow {
  index?: number;
  success?: boolean;
  error?: string | null;
  result?: unknown;
}

function parseBatchRows(stdout: string): AgentBrowserBatchRow[] | null {
  const parsed = tryParseJson(stdout);
  if (Array.isArray(parsed)) {
    return parsed.filter((r): r is AgentBrowserBatchRow => Boolean(r && typeof r === "object"));
  }
  if (parsed && typeof parsed === "object" && Array.isArray((parsed as { data?: unknown }).data)) {
    return ((parsed as { data: unknown[] }).data).filter((r): r is AgentBrowserBatchRow =>
      Boolean(r && typeof r === "object"),
    );
  }
  return null;
}

/**
 * Fixed, strictly read-only DOM extraction helper for `action: "extract"`.
 * NEVER accepts user-supplied JS; only parameterized by schema-validated
 * `{ selector, fields, limit, maxFieldChars }` and strictly redacts password inputs.
 */
function buildControlledExtractExpression(spec: BrowserExtractSpec): string {
  const cfgJson = JSON.stringify({
    selector: spec.selector,
    fields: spec.fields,
    limit: spec.limit,
    maxFieldChars: spec.maxFieldChars,
  });
  return `(() => {
    const cfg = ${cfgJson};
    const nodes = Array.from(document.querySelectorAll(cfg.selector)).slice(0, cfg.limit);
    return nodes.map((el) => {
      const row = {};
      for (const f of cfg.fields) {
        let val = null;
        if (f === "text") {
          const raw = (el.innerText ?? el.textContent ?? "").replace(/\\s+/g, " ").trim();
          val = raw;
        } else if (f === "href") {
          const a = typeof el.href === "string" ? el.href : (el.getAttribute && el.getAttribute("href"));
          val = typeof a === "string" ? a : null;
        } else if (f === "value") {
          const tag = (el.tagName || "").toLowerCase();
          const type = ((el.getAttribute && el.getAttribute("type")) || el.type || "").toLowerCase();
          const autoComplete = ((el.getAttribute && el.getAttribute("autocomplete")) || "").toLowerCase();
          if (type === "password" || autoComplete.includes("password")) {
            val = "[REDACTED]";
          } else if (tag === "input" || tag === "textarea" || tag === "select") {
            val = typeof el.value === "string" ? el.value : null;
          } else {
            const attr = el.getAttribute && el.getAttribute("value");
            val = typeof attr === "string" ? attr : null;
          }
        } else if (f === "ariaLabel") {
          val = (el.getAttribute && el.getAttribute("aria-label")) ?? null;
        } else if (f === "title") {
          val = (el.getAttribute && el.getAttribute("title")) ?? (typeof el.title === "string" && el.title ? el.title : null);
        } else if (f === "role") {
          val = (el.getAttribute && el.getAttribute("role")) ?? null;
        }
        if (typeof val === "string" && val.length > cfg.maxFieldChars) {
          val = val.slice(0, cfg.maxFieldChars);
        }
        row[f] = val;
      }
      return row;
    });
  })()`;
}

function sanitizeExtractedRowValues(
  rawRows: unknown,
  spec: BrowserExtractSpec,
): Array<Record<string, string | null>> {
  if (!Array.isArray(rawRows)) {
    return [];
  }

  const allowedFields = new Set<BrowserExtractField>(spec.fields);
  const out: Array<Record<string, string | null>> = [];
  for (const item of rawRows.slice(0, spec.limit)) {
    if (!item || typeof item !== "object" || Array.isArray(item)) continue;
    const rec = item as Record<string, unknown>;
    const row: Record<string, string | null> = {};
    for (const field of allowedFields) {
      const rawVal = rec[field];
      if (rawVal === null || rawVal === undefined) {
        row[field] = null;
        continue;
      }
      const strVal = typeof rawVal === "string" ? rawVal : String(rawVal);
      const redacted =
        field === "href"
          ? redactBrowserText(redactBrowserUrl(strVal))
          : redactBrowserText(strVal);
      row[field] =
        redacted.length > spec.maxFieldChars
          ? redacted.slice(0, spec.maxFieldChars)
          : redacted;
    }
    out.push(row);
  }
  return out;
}

function sanitizeExtractedRows(
  rawStdout: string,
  spec: BrowserExtractSpec,
): Array<Record<string, string | null>> {
  const parsed = tryParseJson(rawStdout);
  let rawRows: unknown = null;
  if (Array.isArray(parsed)) {
    rawRows = parsed;
  } else if (parsed && typeof parsed === "object") {
    const obj = parsed as { data?: unknown; result?: unknown };
    if (Array.isArray(obj.result)) {
      rawRows = obj.result;
    } else if (Array.isArray(obj.data)) {
      rawRows = obj.data;
    } else if (obj.data && typeof obj.data === "object") {
      const inner = obj.data as { result?: unknown };
      if (Array.isArray(inner.result)) {
        rawRows = inner.result;
      }
    }
  }
  return sanitizeExtractedRowValues(rawRows, spec);
}

const SENSITIVE_QUERY_PARAM_RE =
  /(?:^|[_-])(access[_-]?token|refresh[_-]?token|id[_-]?token|auth[_-]?token|session[_-]?id|session[_-]?token|sid|token|api[_-]?key|apikey|secret|client[_-]?secret|password|passwd|pwd|code|auth|authorization|jwt|bearer|sig|signature|cookie|csrf|xsrf|private[_-]?key|x-amz-security-token|x-amz-signature|x-amz-credential)$/i;

/**
 * Redacts embedded credentials and sensitive query/hash parameters from URLs
 * while keeping origin, path, and harmless query parameters readable.
 */
export function redactBrowserUrl(rawUrl: string): string {
  const trimmed = rawUrl.trim();
  if (!trimmed || trimmed === "about:blank") return trimmed;

  try {
    const parsed = new URL(trimmed);
    let mutated = false;

    if (parsed.username || parsed.password) {
      parsed.username = "REDACTED";
      parsed.password = "";
      mutated = true;
    }

    const keys = [...new Set([...parsed.searchParams.keys()])];
    for (const key of keys) {
      if (SENSITIVE_QUERY_PARAM_RE.test(key)) {
        const count = parsed.searchParams.getAll(key).length;
        parsed.searchParams.delete(key);
        for (let i = 0; i < count; i++) {
          parsed.searchParams.append(key, "[REDACTED]");
        }
        mutated = true;
      }
    }

    if (parsed.hash && parsed.hash.length > 1) {
      const hashBody = parsed.hash.slice(1);
      const redactedHash = hashBody.replace(
        /((?:^|[&#])(?:access_token|refresh_token|id_token|auth_token|token|code|api_key|apikey|secret|password|jwt|session_id)=)([^&#]+)/gi,
        "$1[REDACTED]",
      );
      if (redactedHash !== hashBody) {
        parsed.hash = `#${redactedHash}`;
        mutated = true;
      }
    }

    if (!mutated) return trimmed;
    return parsed
      .toString()
      .replaceAll("%5BREDACTED%5D", "[REDACTED]")
      .replace("REDACTED@", "[REDACTED]@");
  } catch {
    return trimmed
      .replace(
        /([?&](?:access_token|refresh_token|id_token|auth_token|token|api_key|apikey|secret|password|passwd|code|auth|jwt|session_id|sid|sig|signature|cookie)=)([^&#\s"'<>]+)/gi,
        "$1[REDACTED]",
      )
      .replace(
        /\b([a-z][a-z0-9+.-]*:\/\/)([^/\s:@"'<>]+:[^/@?#\s"'<>]+)(@)/gi,
        "$1[REDACTED]$3",
      );
  }
}

const BROWSER_TEXT_REDACTION_RULES: ReadonlyArray<{
  regex: RegExp;
  replacement: string;
}> = [
  {
    regex: /-----BEGIN [A-Z0-9 ]*PRIVATE KEY-----[\s\S]*?(?:-----END [A-Z0-9 ]*PRIVATE KEY-----|$)/g,
    replacement: "[REDACTED_SECRET]",
  },
  // JSON-encoded sensitive HTTP headers
  {
    regex: /("(?:set-cookie|cookie)"\s*:\s*")([^"]*)(")/gi,
    replacement: "$1[REDACTED_SECRET]$3",
  },
  {
    regex: /("authorization"\s*:\s*"(?:(?:Bearer|Basic|Token|Digest)\s+)?)([^"]*)(")/gi,
    replacement: "$1[REDACTED_SECRET]$3",
  },
  {
    regex: /("(?:x-api-key|x-auth-token|x-access-token|x-csrf-token|api-key)"\s*:\s*")([^"]*)(")/gi,
    replacement: "$1[REDACTED_SECRET]$3",
  },
  // Plaintext / raw HTTP headers
  {
    regex: /(\b(?:set-cookie|cookie)\s*:\s*)([^\r\n"']+)/gi,
    replacement: "$1[REDACTED_SECRET]",
  },
  {
    regex: /(\bauthorization\s*:\s*(?:(?:Bearer|Basic|Token|Digest)\s+)?)([^\r\n"']+)/gi,
    replacement: "$1[REDACTED_SECRET]",
  },
  {
    regex: /(\b(?:x-api-key|x-auth-token|x-access-token|x-csrf-token|api-key)\s*:\s*)([^\r\n"']+)/gi,
    replacement: "$1[REDACTED_SECRET]",
  },
  // JWTs (header.payload.signature)
  {
    regex: /\beyJ[A-Za-z0-9_-]{8,}\.eyJ[A-Za-z0-9_-]{8,}\.[A-Za-z0-9_-]{8,}\b/g,
    replacement: "[REDACTED_JWT]",
  },
  // Standalone Bearer / Basic credentials
  {
    regex: /\b((?:Bearer|Basic)\s+)(?!\[REDACTED\b)[A-Za-z0-9._~+/=-]{12,}/gi,
    replacement: "$1[REDACTED_SECRET]",
  },
  // Well-known secret prefixes
  {
    regex: /\b(?:gh[pousr]_[A-Za-z0-9_]{12,}|github_pat_[A-Za-z0-9_]{12,})\b/g,
    replacement: "[REDACTED_SECRET]",
  },
  {
    regex: /\bnous_(?:enroll_)?[a-f0-9]{16,}\b/gi,
    replacement: "[REDACTED_SECRET]",
  },
  {
    regex: /\bsk-(?:ant-[A-Za-z0-9_-]{12,}|[A-Za-z0-9_-]{16,})\b/g,
    replacement: "[REDACTED_SECRET]",
  },
  {
    regex: /\bxox[baprs]-[A-Za-z0-9-]{10,}\b/g,
    replacement: "[REDACTED_SECRET]",
  },
  {
    regex: /\bAKIA[0-9A-Z]{16}\b/g,
    replacement: "[REDACTED_SECRET]",
  },
];

/**
 * Self-contained browser output sanitizer that strips Cookie/Set-Cookie/Authorization/X-API-Key
 * headers, JWTs, well-known API tokens, and sensitive URL query parameters before returning
 * text to agents, logs, or SQLite.
 */
export function redactBrowserText(text: string): string {
  if (!text) return text;
  let out = text;
  for (const { regex, replacement } of BROWSER_TEXT_REDACTION_RULES) {
    out = out.replace(regex, replacement);
  }
  out = out.replace(/https?:\/\/[^\s"'<>\\]+/gi, (matchedUrl) => redactBrowserUrl(matchedUrl));
  return out;
}

function isBlockedCloudMetadataHost(rawHostname: string): boolean {
  const host = rawHostname.trim().toLowerCase().replace(/^\[|\]$/g, "").replace(/\.$/, "").split("%")[0] ?? "";
  if (!host) return false;
  if (
    host === "169.254.169.254" ||
    host === "169.254.170.2" ||
    host === "metadata.google.internal" ||
    host === "metadata.goog" ||
    host === "fd00:ec2::254" ||
    host === "fd00:0ec2::254" ||
    host === "fd00:ec2:0:0:0:0:0:254"
  ) {
    return true;
  }
  if (/^169\.254\.\d{1,3}\.\d{1,3}$/.test(host)) {
    return true;
  }
  if (/^::ffff:169\.254\.\d{1,3}\.\d{1,3}$/.test(host)) {
    return true;
  }
  // IPv4-mapped IPv6 hex form of 169.254.x.x (`::ffff:a9fe:*`)
  if (/^::ffff:a9fe:[0-9a-f]{1,4}$/.test(host)) {
    return true;
  }
  return false;
}

/**
 * Enforces strict http/https scheme allowlist (plus optional `about:blank` for initial empty tab)
 * and blocks cloud instance metadata endpoints (`169.254.169.254`, `169.254.0.0/16`, `fd00:ec2::254`).
 */
function assertSafeBrowserUrl(
  label: string,
  rawUrl: string,
  opts: { allowAboutBlank?: boolean } = {},
): string {
  const safe = assertNonFlagArg(label, rawUrl.trim());
  if (opts.allowAboutBlank && safe === "about:blank") {
    return "about:blank";
  }
  let parsed: URL;
  try {
    parsed = new URL(safe);
  } catch {
    throw new BrowserGuardError("BROWSER_SCHEME_BLOCKED", `Invalid URL for ${label}: "${safe}"`);
  }
  if (parsed.protocol !== "http:" && parsed.protocol !== "https:") {
    throw new BrowserGuardError(
      "BROWSER_SCHEME_BLOCKED",
      `Disallowed URL scheme "${parsed.protocol}" for ${label}; only http: and https: are permitted.`,
    );
  }
  if (isBlockedCloudMetadataHost(parsed.hostname)) {
    throw new BrowserGuardError(
      "BROWSER_DOMAIN_BLOCKED",
      `Disallowed cloud metadata host "${parsed.hostname}" for ${label}.`,
    );
  }
  return safe;
}

/**
 * Checks whether a URL falls within the requested `allowedDomains` list.
 * - Empty `allowedDomains` permits any `http:` / `https:` URL.
 * - `about:blank` is always allowed as an internal containment page.
 * - Non-http(s) schemes are rejected when domain containment is active.
 */
export function isUrlAllowedByDomains(rawUrl: string, allowedDomains: string[]): boolean {
  if (allowedDomains.length === 0) return true;
  const trimmed = rawUrl.trim();
  if (trimmed === "about:blank") return true;

  let parsed: URL;
  try {
    parsed = new URL(trimmed);
  } catch {
    return false;
  }
  if (parsed.protocol !== "http:" && parsed.protocol !== "https:") {
    return false;
  }

  const hostname = parsed.hostname.toLowerCase().replace(/\.$/, "");
  const hostWithPort = parsed.host.toLowerCase();

  for (const rawPattern of allowedDomains) {
    let pattern = rawPattern.trim().toLowerCase().replace(/\.$/, "");
    if (!pattern) continue;
    if (pattern.startsWith("http://") || pattern.startsWith("https://")) {
      try {
        pattern = new URL(pattern).host.toLowerCase();
      } catch {
        continue;
      }
    }
    if (pattern.startsWith("*.")) {
      const base = pattern.slice(2);
      if (base && (hostname === base || hostname.endsWith(`.${base}`))) {
        return true;
      }
      continue;
    }
    if (pattern.startsWith(".")) {
      const base = pattern.slice(1);
      if (base && (hostname === base || hostname.endsWith(`.${base}`))) {
        return true;
      }
      continue;
    }
    if (pattern.includes(":")) {
      if (hostWithPort === pattern) return true;
      continue;
    }
    if (hostname === pattern || hostname.endsWith(`.${pattern}`)) {
      return true;
    }
  }
  return false;
}

function assertAllowedDomain(rawUrl: string, allowedDomains: string[]): void {
  if (!isUrlAllowedByDomains(rawUrl, allowedDomains)) {
    throw new BrowserGuardError(
      "BROWSER_DOMAIN_BLOCKED",
      `URL "${redactBrowserUrl(rawUrl)}" is outside allowedDomains [${allowedDomains.join(", ")}]`,
    );
  }
}

function looksLikeBrowserUrl(value: string): boolean {
  const trimmed = value.trim();
  return trimmed === "about:blank" || /^[a-zA-Z][a-zA-Z0-9+.-]*:/.test(trimmed);
}

function computeDirSizeBytes(dirPath: string): number {
  let total = 0;
  try {
    const entries = readdirSync(dirPath, { withFileTypes: true });
    for (const entry of entries) {
      const full = join(dirPath, entry.name);
      try {
        if (entry.isDirectory()) {
          total += computeDirSizeBytes(full);
        } else if (entry.isFile()) {
          total += statSync(full).size;
        }
      } catch {
        // Ignore transient Chrome cache/lock files removed mid-walk
      }
    }
  } catch {
    return 0;
  }
  return total;
}

/**
 * First-class Browser Engine bridge wrapping `vercel-labs/agent-browser`:
 * 1. **1 Profile = 1 Managed Chrome + Multi-Tab Lease Pool** (prevents SingletonLock conflicts)
 * 2. **Dual-Instance Isolation (`work`/`home`)**: `--session` hashed by `profilesDir` path + isolated flows dir
 * 3. **23 Structured Actions** with strict scheme/domain containment, non-flag guards, and secret redaction
 * 4. **Process-Tree Safe Execution**: `spawn` + `AbortSignal` + `killProcessTree` + `await close` + `sanitizeSubprocessEnv`
 * 5. **End-to-End Real `ack` Stream Proxy** (server-side loopback WS without Origin header;
 *    NEVER fabricates synthetic `ack` — only forwards frontend canvas-drawn `ack`!)
 * 6. **Chinese IME / Clipboard `insertText`** via native `agent-browser keyboard inserttext`
 * 7. **SSO Cookie Health Probe** (`healthy | expired | error`) + non-launching `listTabs` / `listProfiles`
 */
export class BrowserBridge {
  public static readonly DEFAULT_IDLE_LEASE_TTL_MS = DEFAULT_IDLE_LEASE_TTL_MS;
  public static readonly MAX_VIEWERS_PER_PROFILE = MAX_VIEWERS_PER_PROFILE;

  private readonly explicitBinaryPath?: string;
  private readonly extraBinDirs: string[];
  private binaryPath: string | null;
  private readonly profilesDir: string;
  private readonly instanceHash: string;
  private readonly executor: BrowserCliExecutor;
  private readonly isCustomExecutor: boolean;
  private readonly createStreamSocket: (url: string) => WebSocket;
  private readonly cdpHotChannelEnabled: boolean;
  private readonly cdpPool: BrowserCdpHotChannelPool;
  private readonly onCliSpawn?: (args: string[]) => void;
  private readonly hasGraphicalDesktopFn: () => boolean;
  private readonly focusNativeWindowFn: (
    opts?: FocusNativeBrowserWindowOptions,
  ) => Promise<FocusNativeBrowserWindowResult>;
  private validateUploadFilesFn?: (files: string[]) => string[];
  private validateDownloadSavePathFn?: (savePath: string) => string;

  private readonly leases = new Map<string, InternalLease>();
  private readonly deadLeases = new Set<string>();
  private readonly profileLeases = new Map<string, Set<string>>();
  private readonly profileModes = new Map<string, ProfileRuntimeMode>();
  private readonly touchedProfiles = new Set<string>();
  private readonly profileTabCounters = new Map<string, number>();
  private readonly profileGate = new BrowserConcurrencyGate();
  private readonly leaseExecutionLocks = new Map<string, Promise<void>>();
  private readonly sessionCdpUrls = new Map<string, string>();
  private readonly streamInitLocks = new Map<string, Promise<void>>();
  private readonly insertTextQueues = new Map<string, Promise<void>>();
  private readonly streams = new Map<string, ActiveStream>();
  private readonly pausedLeases = new Map<string, { takeoverId?: string; pausedAt: number }>();
  private readonly activeLeasePauseListeners = new Map<string, Set<(takeoverId?: string) => void>>();
  private readonly leaseTrajectories = new Map<string, LeaseTrajectoryBuffer>();
  private readonly downloadTransfers = new Map<string, ActiveDownloadTransfer>();
  private readonly configuredDownloadPathByConn = new WeakMap<CdpBrowserConnection, string>();
  private readonly lastSsoHealth = new Map<string, BrowserSsoHealth>();
  private readonly activeSessionAborts = new Map<string, Set<AbortController>>();
  /** Tracks the currently focused tab label per daemon session to avoid redundant `tab <label>` calls that wipe `@eN` refs. */
  private readonly activeTabBySession = new Map<string, string>();
  private idleReaperTimer: ReturnType<typeof setInterval> | null = null;
  private tabCounter = 0;

  constructor(opts: BrowserBridgeOptions = {}) {
    this.explicitBinaryPath = opts.binaryPath;
    this.extraBinDirs = opts.extraBinDirs ?? [];
    this.binaryPath =
      opts.binaryPath !== undefined
        ? opts.binaryPath || null
        : resolveAgentBrowserBinary(this.extraBinDirs);
    this.profilesDir = resolve(opts.profilesDir ?? join(homedir(), ".nous", "browser-profiles"));
    this.instanceHash = createHash("sha256").update(this.profilesDir).digest("hex").slice(0, 8);
    this.createStreamSocket = opts.createStreamSocket ?? ((url) => new WebSocket(url));
    this.isCustomExecutor = Boolean(opts.executor);
    this.cdpHotChannelEnabled =
      opts.enableCdpHotChannel ?? (!this.isCustomExecutor || Boolean(opts.createCdpSocket));
    this.cdpPool = new BrowserCdpHotChannelPool({
      ...(opts.createCdpSocket ? { createWebSocket: opts.createCdpSocket } : {}),
      ...(opts.cdpIdleTimeoutMs !== undefined ? { idleTimeoutMs: opts.cdpIdleTimeoutMs } : {}),
    });
    this.onCliSpawn = opts.onCliSpawn;
    this.hasGraphicalDesktopFn = opts.hasGraphicalDesktop ?? (() => hasGraphicalDesktopSession());
    this.focusNativeWindowFn = opts.focusNativeWindow ?? focusNativeBrowserWindow;
    this.validateUploadFilesFn = opts.validateUploadFiles;
    this.validateDownloadSavePathFn = opts.validateDownloadSavePath;

    if (opts.executor) {
      this.executor = opts.executor;
    } else {
      this.executor = {
        run: (args, extraEnv, runOpts) => this.runAgentBrowserProcess(args, extraEnv, runOpts),
      };
    }
  }

  public get isAvailable(): boolean {
    if (this.binaryPath) return true;
    if (this.explicitBinaryPath !== undefined) return false;
    return Boolean(this.refreshBinaryPath());
  }

  public hasGraphicalDesktop(): boolean {
    return this.hasGraphicalDesktopFn();
  }

  /**
   * Registers Node-side upload/download path guards (used by NodeAgent so both `browser.action`
   * and `browser.flow_run` enforce non-bypassable path confinement & sensitive-file checks).
   */
  public setSecurityGuards(guards: {
    validateUploadFiles?: (files: string[]) => string[];
    validateDownloadSavePath?: (savePath: string) => string;
  }): void {
    if (guards.validateUploadFiles) {
      this.validateUploadFilesFn = guards.validateUploadFiles;
    }
    if (guards.validateDownloadSavePath) {
      this.validateDownloadSavePathFn = guards.validateDownloadSavePath;
    }
  }

  /**
   * Reads a bounded base64 chunk from an active large-file browser download transfer handle
   * (scoped strictly to the isolated lease temp file). Automatically cleans up the temp file
   * once the final chunk (`eof: true`) is read.
   */
  public readDownloadTransferChunk(
    params: BrowserDownloadReadChunkParams,
  ): BrowserDownloadReadChunkResult {
    const entry = this.downloadTransfers.get(params.transferId);
    if (!entry) {
      throw new Error(
        `DOWNLOAD_TRANSFER_NOT_FOUND: Unknown or expired browser download transfer "${params.transferId}"`,
      );
    }
    if (params.offset < 0 || params.offset > entry.byteSize) {
      throw new Error(
        `DOWNLOAD_TRANSFER_INVALID_OFFSET: Offset ${params.offset} out of range for size ${entry.byteSize}`,
      );
    }
    const clampedLen = Math.max(
      1,
      Math.min(MAX_BROWSER_DOWNLOAD_CHUNK_BYTES, Math.trunc(params.length)),
    );
    const remaining = Math.max(0, entry.byteSize - params.offset);
    const readLen = Math.min(clampedLen, remaining);

    let chunkBuf: Buffer = Buffer.alloc(0);
    if (readLen > 0) {
      const fd = openSync(entry.filePath, "r");
      try {
        const buf = Buffer.alloc(readLen);
        let filled = 0;
        while (filled < readLen) {
          const n = readSync(fd, buf, filled, readLen - filled, params.offset + filled);
          if (n <= 0) break;
          filled += n;
        }
        chunkBuf = filled === readLen ? buf : buf.subarray(0, filled);
      } finally {
        closeSync(fd);
      }
    }

    const eof = params.offset + chunkBuf.byteLength >= entry.byteSize;
    if (eof) {
      this.cleanupDownloadTransfer(entry.transferId);
    }

    return {
      transferId: entry.transferId,
      offset: params.offset,
      length: chunkBuf.byteLength,
      totalBytes: entry.byteSize,
      eof,
      chunkBase64: chunkBuf.toString("base64"),
    };
  }

  /**
   * Explicitly deletes a staged large-file browser download transfer handle and its temp file.
   */
  public cleanupDownloadTransfer(transferId: string): { cleaned: boolean } {
    const entry = this.downloadTransfers.get(transferId);
    if (!entry) return { cleaned: false };
    clearTimeout(entry.timer);
    this.downloadTransfers.delete(transferId);
    removePathBestEffort(entry.filePath);
    return { cleaned: true };
  }

  private ensureLeaseDownloadDir(lease: InternalLease): string {
    if (lease.downloadDir && existsSync(lease.downloadDir)) {
      return lease.downloadDir;
    }
    const dir = mkdtempSync(join(tmpdir(), "nous-browser-dl-"));
    lease.downloadDir = dir;
    return dir;
  }

  private cleanupLeaseDownloads(lease: InternalLease): void {
    for (const [transferId, entry] of [...this.downloadTransfers.entries()]) {
      if (entry.leaseId === lease.leaseId) {
        clearTimeout(entry.timer);
        this.downloadTransfers.delete(transferId);
        removePathBestEffort(entry.filePath);
      }
    }
    if (lease.downloadDir) {
      removePathBestEffort(lease.downloadDir);
      lease.downloadDir = undefined;
    }
  }

  /**
   * Re-probes for the `agent-browser` binary (useful after runtime `nous doctor --sync`).
   */
  public refreshBinaryPath(): string | null {
    if (this.explicitBinaryPath !== undefined) {
      this.binaryPath = this.explicitBinaryPath || null;
      return this.binaryPath;
    }
    this.binaryPath = resolveAgentBrowserBinary(this.extraBinDirs);
    return this.binaryPath;
  }

  /**
   * Deterministic `--session` name scoped by `profilesDir` hash so `work` and `home`
   * instances NEVER collide on the same agent-browser daemon socket (`AGENTS.md` §4.8).
   */
  public getSessionName(profileId: string): string {
    return `nous_${this.instanceHash}_${sanitizeSessionToken(profileId)}`;
  }

  public listLeases(profileId?: string): BrowserTabLease[] {
    const profileFilter = profileId ? sanitizeSessionToken(profileId) : undefined;
    const all = [...this.leases.values()];
    const filtered = profileFilter ? all.filter((l) => l.profileId === profileFilter) : all;
    return filtered.map((l) => this.toPublicLease(l));
  }

  /**
   * Marks an active lease as paused for human takeover.
   * CRITICAL: Never acquires `withProfileLock` so concurrent human interaction cannot deadlock.
   */
  public pauseLease(leaseId: string, takeoverId?: string): BrowserPauseLeaseResult {
    if (!this.leases.has(leaseId)) {
      return { leaseId, paused: false };
    }
    const cleanTakeoverId = takeoverId?.trim() || undefined;
    this.pausedLeases.set(leaseId, {
      ...(cleanTakeoverId ? { takeoverId: cleanTakeoverId } : {}),
      pausedAt: Date.now(),
    });
    const listeners = this.activeLeasePauseListeners.get(leaseId);
    if (listeners) {
      for (const listener of [...listeners]) {
        try {
          listener(cleanTakeoverId);
        } catch {
          // ignore listener errors
        }
      }
    }
    return {
      leaseId,
      paused: true,
      ...(cleanTakeoverId ? { takeoverId: cleanTakeoverId } : {}),
    };
  }

  /**
   * Clears pause metadata on a lease (if `takeoverId` is provided and does not match the active
   * takeover holding the pause, keeps the newer takeover paused).
   * CRITICAL: Never acquires `withProfileLock`.
   */
  public resumeLease(leaseId: string, takeoverId?: string): BrowserResumeLeaseResult {
    const existing = this.pausedLeases.get(leaseId);
    if (!existing) {
      return { leaseId, paused: false };
    }
    const cleanTakeoverId = takeoverId?.trim() || undefined;
    if (
      cleanTakeoverId !== undefined &&
      existing.takeoverId !== undefined &&
      existing.takeoverId !== cleanTakeoverId
    ) {
      return { leaseId, paused: true };
    }
    this.pausedLeases.delete(leaseId);
    return { leaseId, paused: false };
  }

  public isLeasePaused(leaseId: string): boolean {
    return this.leases.has(leaseId) && this.pausedLeases.has(leaseId);
  }

  public hasActiveStream(profileId: string, viewerId?: string): boolean {
    const profileKey = sanitizeSessionToken(profileId);
    if (viewerId !== undefined) {
      return this.streams.has(makeStreamKey(profileKey, normalizeViewerId(viewerId)));
    }
    return this.getProfileStreams(profileKey).length > 0;
  }

  public getStreamStats(
    profileId: string,
    viewerId?: string,
  ): {
    active: boolean;
    streamPort?: number;
    framesForwarded: number;
    acksForwarded: number;
    viewerCount: number;
  } {
    const profileKey = sanitizeSessionToken(profileId);
    if (viewerId !== undefined) {
      const s = this.streams.get(makeStreamKey(profileKey, normalizeViewerId(viewerId)));
      if (!s) return { active: false, framesForwarded: 0, acksForwarded: 0, viewerCount: 0 };
      return {
        active: true,
        streamPort: s.streamPort,
        framesForwarded: s.framesForwarded,
        acksForwarded: s.acksForwarded,
        viewerCount: 1,
      };
    }
    const viewers = this.getProfileStreams(profileKey);
    if (viewers.length === 0) {
      return { active: false, framesForwarded: 0, acksForwarded: 0, viewerCount: 0 };
    }
    let framesForwarded = 0;
    let acksForwarded = 0;
    for (const s of viewers) {
      framesForwarded += s.framesForwarded;
      acksForwarded += s.acksForwarded;
    }
    return {
      active: true,
      streamPort: viewers[0]!.streamPort,
      framesForwarded,
      acksForwarded,
      viewerCount: viewers.length,
    };
  }

  /**
   * Aborts all in-flight browser actions owned by `sessionId` (terminating subprocess trees cleanly).
   */
  public abortSessionActions(sessionId: string): void {
    const controllers = this.activeSessionAborts.get(sessionId);
    if (!controllers) return;
    for (const controller of [...controllers]) {
      controller.abort(new Error(`Session "${sessionId}" cancelled`));
    }
  }

  private recordLeaseTrajectory(leaseId: string, input: RecordTrajectoryInput): void {
    if (!this.leases.has(leaseId)) return;
    let buf = this.leaseTrajectories.get(leaseId);
    if (!buf) {
      buf = new LeaseTrajectoryBuffer();
      this.leaseTrajectories.set(leaseId, buf);
    }
    buf.push(input, redactBrowserUrl, redactBrowserText);
  }

  private async recordCliActionTrajectory(
    lease: InternalLease,
    params: Omit<BrowserActionParams, "observe" | "delta"> & { observe?: boolean; delta?: boolean },
    signal: AbortSignal,
  ): Promise<void> {
    const inspectActiveOrTarget = async (target?: string) => {
      if (!this.cdpHotChannelEnabled || !lease.targetId || lease.inSubframe) {
        return null;
      }
      try {
        const handle = await this.resolveHotTabHandle(lease, { signal, timeoutMs: 800 });
        return await this.cdpPool.inspectStableLocators(handle.conn, handle.sessionId, target, {
          signal,
          timeoutMs: 800,
        });
      } catch {
        return null;
      }
    };

    switch (params.action) {
      case "open":
        if (params.target) {
          this.recordLeaseTrajectory(lease.leaseId, { op: "open", url: params.target });
        }
        break;
      case "click":
      case "dblclick":
      case "hover": {
        const inspected = await inspectActiveOrTarget(params.target);
        this.recordLeaseTrajectory(lease.leaseId, {
          op: params.action,
          locators: [...(inspected?.locators ?? []), params.target],
          rawTarget: params.target,
        });
        break;
      }
      case "fill": {
        const inspected = await inspectActiveOrTarget(params.target);
        this.recordLeaseTrajectory(lease.leaseId, {
          op: "fill",
          locators: [...(inspected?.locators ?? []), params.target],
          rawTarget: params.target,
          value: params.value ?? "",
          isPasswordInput: inspected?.isPasswordInput,
          inputHint: inspected?.inputNameHint,
        });
        break;
      }
      case "insert_text":
        this.recordLeaseTrajectory(lease.leaseId, {
          op: "insert_text",
          value: params.value ?? "",
        });
        break;
      case "press":
        if (params.value ?? params.target) {
          this.recordLeaseTrajectory(lease.leaseId, {
            op: "press",
            value: params.value ?? params.target,
          });
        }
        break;
      case "select": {
        const inspected = await inspectActiveOrTarget(params.target);
        this.recordLeaseTrajectory(lease.leaseId, {
          op: "select",
          locators: [...(inspected?.locators ?? []), params.target],
          rawTarget: params.target,
          value: params.value,
          by: params.by ?? "value",
        });
        break;
      }
      case "scroll":
        this.recordLeaseTrajectory(lease.leaseId, {
          op: "scroll",
          direction: params.direction,
          amount: params.amount,
          locators: params.selector || params.target ? [params.selector ?? params.target] : undefined,
        });
        break;
      case "wait": {
        const mode =
          params.waitMode ??
          (params.loadState
            ? "load"
            : params.target || params.selector
              ? "selector"
              : undefined);
        if (mode) {
          this.recordLeaseTrajectory(lease.leaseId, {
            op: "wait",
            waitMode: mode,
            locators: params.target || params.selector ? [params.target ?? params.selector] : undefined,
            value: params.value,
            waitState: params.waitState,
            loadState: params.loadState,
            timeoutMs: params.timeoutMs,
          });
        }
        break;
      }
      case "get_text":
        if (params.target ?? params.selector) {
          const t = params.target ?? params.selector;
          this.recordLeaseTrajectory(lease.leaseId, {
            op: "text",
            locators: [t],
            rawTarget: t,
          });
        }
        break;
      case "dialog":
        this.recordLeaseTrajectory(lease.leaseId, {
          op: "dialog",
          dialogAction: params.dialogAction ?? "status",
          value: params.value,
        });
        break;
      default:
        break;
    }
  }

  /**
   * Returns a read-only redacted copy of recorded trajectory entries for an active lease.
   */
  public getLeaseTrajectory(leaseId: string): RecordedBrowserTrajectoryEntry[] {
    return this.leaseTrajectories.get(leaseId)?.snapshot() ?? [];
  }

  /**
   * Compiles the recorded in-memory trajectory for `leaseId` (or explicit `draftSteps`)
   * into a validated, parameterized, secret-free `BrowserFlow` candidate with stable locators.
   */
  public async compileRecordedTrajectory(
    params: BrowserFlowCompileParams,
    opts: { signal?: AbortSignal } = {},
  ): Promise<CompiledBrowserFlowResult> {
    const parsed = BrowserFlowCompileParamsSchema.parse(params);
    const lease = this.leases.get(parsed.leaseId);
    if (!lease) {
      if (this.deadLeases.has(parsed.leaseId)) {
        throw new BrowserGuardError(
          "BROWSER_LEASE_GONE",
          `Browser tab lease "${parsed.leaseId}" is no longer valid`,
        );
      }
      throw new Error(`Unknown or released browser tab lease: ${parsed.leaseId}`);
    }
    if (opts.signal?.aborted) {
      throw makeAbortError(opts.signal.reason);
    }
    const entries = this.getLeaseTrajectory(lease.leaseId);
    return compileTrajectoryToBrowserFlow(entries, parsed, {
      leaseAllowedDomains: lease.allowedDomains,
      redactUrl: redactBrowserUrl,
      redactText: redactBrowserText,
    });
  }

  /**
   * Executes a compiled, parameterized `BrowserFlow` deterministically with 0 LLM turns
   * directly over PR-2's loopback CDP hot channel (0 CLI spawns on happy path), enforcing
   * strict domain containment, Hard-Stop pause/takeover interruption, and single-point
   * `needs_heal` recovery on UI drift.
   */
  public async runFlow(
    rawParams: BrowserFlowRunParamsInput,
    opts: { signal?: AbortSignal } = {},
  ): Promise<BrowserFlowRunResult> {
    const params = BrowserFlowRunParamsSchema.parse(rawParams);
    const lease = this.leases.get(params.leaseId);
    if (!lease) {
      if (this.deadLeases.has(params.leaseId)) {
        throw new BrowserGuardError(
          "BROWSER_LEASE_GONE",
          `Browser tab lease "${params.leaseId}" is no longer valid (Chrome daemon exited or tab closed)`,
        );
      }
      throw new Error(`Unknown or released browser tab lease: ${params.leaseId}`);
    }

    const controller = new AbortController();
    const onExternalAbort = () => controller.abort(opts.signal?.reason);
    if (opts.signal) {
      if (opts.signal.aborted) {
        controller.abort(opts.signal.reason);
      } else {
        opts.signal.addEventListener("abort", onExternalAbort, { once: true });
      }
    }

    let sessionControllers = this.activeSessionAborts.get(lease.sessionId);
    if (!sessionControllers) {
      sessionControllers = new Set();
      this.activeSessionAborts.set(lease.sessionId, sessionControllers);
    }
    sessionControllers.add(controller);

    const lockKey = lease.ephemeral ? lease.leaseId : lease.profileId;

    try {
      return await this.withKeyedLock(this.leaseExecutionLocks, lease.leaseId, async () => {
        if (!this.leases.has(lease.leaseId)) {
          throw new BrowserGuardError(
            "BROWSER_LEASE_GONE",
            `Browser tab lease "${lease.leaseId}" is no longer valid`,
          );
        }
        lease.lastUsedAt = Date.now();

        return executeBrowserFlow(
          {
            isPaused: () => {
              const entry = this.pausedLeases.get(lease.leaseId);
              return entry
                ? { paused: true, ...(entry.takeoverId ? { takeoverId: entry.takeoverId } : {}) }
                : { paused: false };
            },
            onPauseInterrupt: (listener) => {
              let set = this.activeLeasePauseListeners.get(lease.leaseId);
              if (!set) {
                set = new Set();
                this.activeLeasePauseListeners.set(lease.leaseId, set);
              }
              set.add(listener);
              return () => {
                const current = this.activeLeasePauseListeners.get(lease.leaseId);
                current?.delete(listener);
                if (current && current.size === 0) {
                  this.activeLeasePauseListeners.delete(lease.leaseId);
                }
              };
            },
            getCurrentUrl: () => lease.url,
            isHardSecurityOrLifecycleError: (err) => {
              if (
                err instanceof BrowserGuardError ||
                err instanceof CdpNonLoopbackError ||
                err instanceof BrowserFlowInputError
              ) {
                return true;
              }
              if (err instanceof Error) {
                return /\b(?:UPLOAD_|DOWNLOAD_SENSITIVE_PATH|DOWNLOAD_INVALID_SAVE_PATH|DOWNLOAD_FILE_TOO_LARGE|PATH_OUTSIDE_ALLOWED_ROOTS|SENSITIVE_FILE_BLOCKED)/.test(
                  err.message,
                );
              }
              return false;
            },
            redactText: redactBrowserText,
            redactUrl: redactBrowserUrl,
            executeStep: (step, resolved, stepCtx) =>
              this.executeFlowStepOnLease(lease, lockKey, step, resolved, stepCtx),
            verifyAssertion: (assertion, resolvedValue, outputs, stepCtx) =>
              this.verifyFlowAssertionOnLease(
                lease,
                lockKey,
                assertion,
                resolvedValue,
                outputs,
                stepCtx,
              ),
            captureRecoverySnapshot: async (signal) =>
              this.withProfileLock(lockKey, async () => {
                if (!this.leases.has(lease.leaseId)) return "";
                await this.ensureLeaseTabFocusedOrEvict(lease, { signal, timeoutMs: 10_000 });
                const { stdout } = await this.runForLease(lease, ["snapshot", "-i"], {
                  signal,
                  timeoutMs: 15_000,
                });
                return redactBrowserText(stdout);
              }),
            captureFinalObserve: async (mode, signal) => {
              if (mode === "none") return undefined;
              if (mode === "url") {
                if (this.cdpHotChannelEnabled && lease.targetId && !lease.inSubframe) {
                  try {
                    return await this.withSharedProfileRead(lockKey, lease.leaseId, async () => {
                      const handle = await this.resolveHotTabHandle(lease, { signal });
                      const rawUrl = (
                        await this.cdpPool.getUrl(handle.conn, handle.sessionId, handle.targetId, {
                          signal,
                        })
                      ).trim();
                      if (rawUrl && looksLikeBrowserUrl(rawUrl)) lease.url = rawUrl;
                      return redactBrowserUrl(rawUrl);
                    });
                  } catch (err) {
                    if (!(err instanceof CdpFallbackError)) throw err;
                  }
                }
                return this.withProfileLock(lockKey, async () => {
                  await this.ensureLeaseTabFocusedOrEvict(lease, { signal });
                  const { stdout } = await this.runForLease(lease, ["get", "url"], { signal });
                  const rawUrl = stdout.trim();
                  if (rawUrl && looksLikeBrowserUrl(rawUrl)) lease.url = rawUrl;
                  return redactBrowserUrl(rawUrl);
                });
              }
              if (mode === "screenshot") {
                const shot = await this.captureLeaseScreenshotBestEffort(
                  lease,
                  lockKey,
                  { compactToInlineBudget: true },
                  signal,
                );
                return JSON.stringify({
                  mimeType: shot.mimeType,
                  byteSize: shot.byteSize,
                  ...(shot.compacted ? { compacted: true } : {}),
                });
              }
              return this.withProfileLock(lockKey, async () => {
                await this.ensureLeaseTabFocusedOrEvict(lease, { signal });
                const snapArgs =
                  mode === "delta_snapshot" ? ["snapshot", "-i", "--delta"] : ["snapshot", "-i"];
                const { stdout } = await this.runForLease(lease, snapArgs, { signal });
                const redacted = redactBrowserText(stdout);
                await this.cacheSnapshotRefsBestEffort(lease, stdout, { signal });
                return redacted;
              });
            },
          },
          {
            flow: params.flow,
            inputs: params.inputs,
            startStepIndex: params.startStepIndex,
            timeoutMs: params.timeoutMs,
            finalObserve: params.finalObserve,
            signal: controller.signal,
          },
        );
      });
    } finally {
      opts.signal?.removeEventListener("abort", onExternalAbort);
      const set = this.activeSessionAborts.get(lease.sessionId);
      set?.delete(controller);
      if (set && set.size === 0) {
        this.activeSessionAborts.delete(lease.sessionId);
      }
    }
  }

  private assertFlowUrlAllowed(
    label: string,
    rawUrl: string,
    lease: InternalLease,
    flowAllowedDomains: readonly string[],
  ): string {
    const safeUrl = assertSafeBrowserUrl(label, rawUrl);
    if (lease.allowedDomains.length > 0) {
      assertAllowedDomain(safeUrl, lease.allowedDomains);
    }
    if (flowAllowedDomains.length > 0) {
      assertAllowedDomain(safeUrl, [...flowAllowedDomains]);
    }
    return safeUrl;
  }

  private isFlowUrlAllowed(
    rawUrl: string,
    lease: InternalLease,
    flowAllowedDomains: readonly string[],
  ): boolean {
    if (lease.allowedDomains.length > 0 && !isUrlAllowedByDomains(rawUrl, lease.allowedDomains)) {
      return false;
    }
    if (flowAllowedDomains.length > 0 && !isUrlAllowedByDomains(rawUrl, [...flowAllowedDomains])) {
      return false;
    }
    return true;
  }

  private async enforceFlowCdpContainment(
    lease: InternalLease,
    flowAllowedDomains: readonly string[],
    conn: CdpBrowserConnection,
    sessionId: string,
    targetId: string,
    preTargetIds: ReadonlySet<string> | null,
    opts: { signal?: AbortSignal; timeoutMs?: number },
  ): Promise<{ newPopups: BrowserPopupDescriptor[]; tabCount?: number }> {
    const activeContainment = lease.allowedDomains.length > 0 || flowAllowedDomains.length > 0;
    if (!activeContainment) {
      return { newPopups: [] };
    }
    const newPopups: BrowserPopupDescriptor[] = [];
    let tabCount: number | undefined;
    const currentUrl = (await this.cdpPool.getUrl(conn, sessionId, targetId, opts)).trim();
    if (currentUrl && looksLikeBrowserUrl(currentUrl)) {
      if (!this.isFlowUrlAllowed(currentUrl, lease, flowAllowedDomains)) {
        await conn
          .send("Page.navigate", { url: "about:blank" }, { sessionId, timeoutMs: 3_000 })
          .catch(() => undefined);
        lease.url = "about:blank";
        const effective = [...new Set([...lease.allowedDomains, ...flowAllowedDomains])];
        throw new BrowserGuardError(
          "BROWSER_DOMAIN_BLOCKED",
          `Navigation to "${redactBrowserUrl(currentUrl)}" blocked (outside allowedDomains [${effective.join(", ")}])`,
        );
      }
      lease.url = currentUrl;
    }

    if (preTargetIds !== null) {
      const knownLeaseTargetIds = new Set<string>(
        [...this.leases.values()]
          .filter((l) => l.sessionName === lease.sessionName && Boolean(l.targetId))
          .map((l) => l.targetId!),
      );
      const postTargets = await this.cdpPool.getPageTargets(conn, opts);
      tabCount = postTargets.length;
      for (const tab of postTargets) {
        if (preTargetIds.has(tab.targetId) || knownLeaseTargetIds.has(tab.targetId)) {
          continue;
        }
        const tabUrl = tab.url.trim();
        const disallowed =
          !tabUrl || tabUrl === "about:blank" || !this.isFlowUrlAllowed(tabUrl, lease, flowAllowedDomains);
        if (disallowed) {
          await this.cdpPool.closeTarget(conn, tab.targetId, opts).catch(() => undefined);
          throw new BrowserGuardError(
            "BROWSER_DOMAIN_BLOCKED",
            `Popup tab "${redactBrowserUrl(tabUrl || "about:blank")}" blocked by flow domain containment`,
          );
        }
        newPopups.push({ targetId: tab.targetId, url: redactBrowserUrl(tabUrl) });
      }
    }

    return { newPopups, ...(tabCount !== undefined ? { tabCount } : {}) };
  }

  private normalizeLocatorForCli(locator: string): string {
    const trimmed = locator.trim();
    if (/^css=/i.test(trimmed)) {
      return trimmed.slice(4).trim();
    }
    return trimmed;
  }

  private async executeFlowStepOnLease(
    lease: InternalLease,
    lockKey: string,
    step: BrowserFlowStep,
    resolved: { url?: string; value?: string; files?: string[]; savePath?: string },
    ctx: FlowStepExecutionContext,
  ): Promise<{ output?: unknown; skipped?: boolean; matchedLocator?: string }> {
    const maxStepCapMs =
      step.op === "download" || step.op === "wait"
        ? MAX_BROWSER_LONG_ACTION_TIMEOUT_MS
        : DEFAULT_CLI_TIMEOUT_MS;
    const defaultStepMs =
      step.op === "download" ? DEFAULT_BROWSER_DOWNLOAD_TIMEOUT_MS : ctx.remainingMs;
    const opTimeoutMs = Math.min(
      maxStepCapMs,
      Math.max(500, Math.min(ctx.remainingMs, step.timeoutMs ?? defaultStepMs)),
    );
    const cdpOpts = { signal: ctx.signal, timeoutMs: opTimeoutMs };
    const runOpts: BrowserCliRunOptions = { signal: ctx.signal, timeoutMs: opTimeoutMs };
    const canAttemptCdp = this.cdpHotChannelEnabled && Boolean(lease.targetId) && !lease.inSubframe;
    const needsContainment = lease.allowedDomains.length > 0 || ctx.flowAllowedDomains.length > 0;

    // 1. Tab-scoped Read-Only Flow Steps over Shared-Read CDP Hot Channel
    if (canAttemptCdp && (step.op === "url" || step.op === "text" || step.op === "extract" || step.op === "wait")) {
      const trySharedHot = async <T>(
        fn: (handle: { conn: CdpBrowserConnection; sessionId: string; targetId: string }) => Promise<T>,
      ): Promise<{ ok: true; value: T } | { ok: false }> => {
        try {
          const value = await this.withSharedProfileRead(lockKey, lease.leaseId, async () => {
            if (!this.leases.has(lease.leaseId)) {
              throw new BrowserGuardError(
                "BROWSER_LEASE_GONE",
                `Browser tab lease "${lease.leaseId}" is no longer valid`,
              );
            }
            const handle = await this.resolveHotTabHandle(lease, cdpOpts);
            return fn(handle);
          });
          ctx.onHotOp();
          return { ok: true, value };
        } catch (err) {
          if (err instanceof CdpFallbackError) return { ok: false };
          throw err;
        }
      };

      if (step.op === "url") {
        const res = await trySharedHot(async (handle) => {
          const rawUrl = (
            await this.cdpPool.getUrl(handle.conn, handle.sessionId, handle.targetId, cdpOpts)
          ).trim();
          if (rawUrl && looksLikeBrowserUrl(rawUrl)) {
            if (!this.isFlowUrlAllowed(rawUrl, lease, ctx.flowAllowedDomains)) {
              await handle.conn
                .send("Page.navigate", { url: "about:blank" }, { sessionId: handle.sessionId, timeoutMs: 3_000 })
                .catch(() => undefined);
              lease.url = "about:blank";
              throw new BrowserGuardError(
                "BROWSER_DOMAIN_BLOCKED",
                `Navigation to "${redactBrowserUrl(rawUrl)}" blocked by flow domain containment`,
              );
            }
            lease.url = rawUrl;
          }
          return { output: redactBrowserUrl(rawUrl) };
        });
        if (res.ok) return res.value;
      } else if (step.op === "text") {
        const locators = step.locators ?? [];
        const res = await trySharedHot(async (handle) => {
          const got = await this.cdpPool.getTextLocators(handle.conn, handle.sessionId, locators, cdpOpts);
          if (needsContainment) {
            const info = await this.enforceFlowCdpContainment(
              lease,
              ctx.flowAllowedDomains,
              handle.conn,
              handle.sessionId,
              handle.targetId,
              null,
              cdpOpts,
            );
            ctx.onContainment(info);
          }
          return { output: redactBrowserText(got.text), matchedLocator: got.matchedLocator };
        });
        if (res.ok) return res.value;
      } else if (step.op === "extract") {
        const spec = BrowserExtractSpecSchema.parse(step.extract);
        const res = await trySharedHot(async (handle) => {
          const expr = buildControlledExtractExpression(spec);
          const rawRows = await this.cdpPool.evaluateValue<unknown>(
            handle.conn,
            handle.sessionId,
            expr,
            cdpOpts,
          );
          const rows = sanitizeExtractedRowValues(rawRows, spec);
          if (needsContainment) {
            const info = await this.enforceFlowCdpContainment(
              lease,
              ctx.flowAllowedDomains,
              handle.conn,
              handle.sessionId,
              handle.targetId,
              null,
              cdpOpts,
            );
            ctx.onContainment(info);
          }
          return { output: rows };
        });
        if (res.ok) return res.value;
      } else if (step.op === "wait") {
        const mode =
          step.waitMode ??
          (step.loadState
            ? "load"
            : step.locators && step.locators.length > 0
              ? "selector"
              : step.url
                ? "url"
                : "text");
        const waitTimeout = Math.min(step.timeoutMs ?? 10_000, ctx.remainingMs);
        if (mode !== "load" || step.loadState !== "networkidle") {
          const res = await trySharedHot(async (handle) => {
            let matchedLocator: string | undefined;
            if (mode === "selector") {
              const w = await this.cdpPool.waitForLocators(
                handle.conn,
                handle.sessionId,
                step.locators ?? [],
                step.waitState ?? "visible",
                waitTimeout,
                { signal: ctx.signal },
              );
              matchedLocator = w.matchedLocator;
            } else if (mode === "text") {
              await this.cdpPool.waitFor(
                handle.conn,
                handle.sessionId,
                handle.targetId,
                { mode: "text", text: resolved.value ?? "" },
                waitTimeout,
                { signal: ctx.signal },
              );
            } else if (mode === "url") {
              await this.cdpPool.waitFor(
                handle.conn,
                handle.sessionId,
                handle.targetId,
                { mode: "url", pattern: resolved.value ?? resolved.url ?? "" },
                waitTimeout,
                { signal: ctx.signal },
              );
            } else {
              await this.cdpPool.waitFor(
                handle.conn,
                handle.sessionId,
                handle.targetId,
                { mode: "load", loadState: step.loadState === "domcontentloaded" ? "domcontentloaded" : "load" },
                waitTimeout,
                { signal: ctx.signal },
              );
            }
            if (needsContainment) {
              const info = await this.enforceFlowCdpContainment(
                lease,
                ctx.flowAllowedDomains,
                handle.conn,
                handle.sessionId,
                handle.targetId,
                null,
                cdpOpts,
              );
              ctx.onContainment(info);
            }
            return { output: "OK", ...(matchedLocator ? { matchedLocator } : {}) };
          });
          if (res.ok) return res.value;
        }
      }
    }

    // 2. Exclusive Profile Lock: Interactive CDP Hot Path OR CLI Fallback
    return this.withProfileLock(lockKey, async () => {
      if (!this.leases.has(lease.leaseId)) {
        throw new BrowserGuardError(
          "BROWSER_LEASE_GONE",
          `Browser tab lease "${lease.leaseId}" is no longer valid`,
        );
      }

      if (canAttemptCdp) {
        try {
          if (step.op === "open") {
            const safeUrl = this.assertFlowUrlAllowed(
              "flow open URL",
              resolved.url ?? "",
              lease,
              ctx.flowAllowedDomains,
            );
            const handle = await this.resolveHotTabHandle(lease, cdpOpts);
            const preTargetIds = needsContainment
              ? new Set((await this.cdpPool.getPageTargets(handle.conn, cdpOpts)).map((t) => t.targetId))
              : null;
            await this.cdpPool.navigate(handle.conn, handle.sessionId, safeUrl, cdpOpts);
            lease.url = safeUrl;
            lease.inSubframe = false;
            if (needsContainment) {
              const info = await this.enforceFlowCdpContainment(
                lease,
                ctx.flowAllowedDomains,
                handle.conn,
                handle.sessionId,
                handle.targetId,
                preTargetIds,
                cdpOpts,
              );
              ctx.onContainment(info);
            }
            ctx.onHotOp();
            return { output: redactBrowserUrl(lease.url ?? safeUrl) };
          }

          const handle = await this.resolveHotTabHandle(lease, cdpOpts);
          const preTargetIds = needsContainment
            ? new Set((await this.cdpPool.getPageTargets(handle.conn, cdpOpts)).map((t) => t.targetId))
            : null;

          const finishHot = async (
            result: { output?: unknown; skipped?: boolean; matchedLocator?: string },
          ) => {
            if (needsContainment) {
              const info = await this.enforceFlowCdpContainment(
                lease,
                ctx.flowAllowedDomains,
                handle.conn,
                handle.sessionId,
                handle.targetId,
                preTargetIds,
                cdpOpts,
              );
              ctx.onContainment(info);
            }
            ctx.onHotOp();
            return result;
          };

          switch (step.op) {
            case "dismiss_if_present": {
              const locators = step.locators ?? [];
              const probeTimeout = Math.min(step.timeoutMs ?? 600, ctx.remainingMs);
              const found = await this.cdpPool.existsLocators(
                handle.conn,
                handle.sessionId,
                locators,
                probeTimeout,
                { signal: ctx.signal },
              );
              if (!found.found) {
                ctx.onHotOp();
                return { skipped: true };
              }
              const targetLocs = found.matchedLocator ? [found.matchedLocator, ...locators] : locators;
              const clicked = await this.cdpPool.pointerActionLocators(
                handle.conn,
                handle.sessionId,
                targetLocs,
                "click",
                { ...cdpOpts, inputMode: lease.inputMode },
              );
              return finishHot({ output: "OK", matchedLocator: clicked.matchedLocator });
            }
            case "click":
            case "dblclick":
            case "hover": {
              const clicked = await this.cdpPool.pointerActionLocators(
                handle.conn,
                handle.sessionId,
                step.locators ?? [],
                step.op,
                { ...cdpOpts, inputMode: lease.inputMode },
              );
              return finishHot({ output: "OK", matchedLocator: clicked.matchedLocator });
            }
            case "fill": {
              const filled = await this.cdpPool.fillLocators(
                handle.conn,
                handle.sessionId,
                step.locators ?? [],
                resolved.value ?? "",
                cdpOpts,
              );
              return finishHot({ output: "OK", matchedLocator: filled.matchedLocator });
            }
            case "insert_text": {
              await this.cdpPool.insertText(handle.conn, handle.sessionId, resolved.value ?? "", cdpOpts);
              return finishHot({ output: "OK" });
            }
            case "press": {
              await this.cdpPool.press(handle.conn, handle.sessionId, resolved.value ?? "", cdpOpts);
              return finishHot({ output: "OK" });
            }
            case "select": {
              const selected = await this.cdpPool.selectLocators(
                handle.conn,
                handle.sessionId,
                step.locators ?? [],
                resolved.value ?? "",
                step.by ?? "value",
                cdpOpts,
              );
              return finishHot({ output: "OK", matchedLocator: selected.matchedLocator });
            }
            case "scroll": {
              const scrolled = step.direction
                ? await this.cdpPool.scrollLocators(
                    handle.conn,
                    handle.sessionId,
                    {
                      direction: step.direction,
                      amount: Math.max(1, Math.min(20_000, Math.trunc(step.amount ?? 500))),
                      ...(step.locators ? { locators: step.locators } : {}),
                    },
                    cdpOpts,
                  )
                : await this.cdpPool.scrollLocators(
                    handle.conn,
                    handle.sessionId,
                    { locators: step.locators ?? [] },
                    cdpOpts,
                  );
              return finishHot({ output: "OK", matchedLocator: scrolled.matchedLocator });
            }
            case "download": {
              const dl = await this.executeDownloadOnLeaseLocked(
                lease,
                {
                  locators: step.locators,
                  savePath: resolved.savePath,
                  materializeArtifact: step.materializeArtifact,
                  maxBytes: step.maxBytes,
                  timeoutMs: opTimeoutMs,
                  flowAllowedDomains: ctx.flowAllowedDomains,
                  recordTrajectory: false,
                },
                { signal: ctx.signal, startedAt: Date.now() },
              );
              ctx.onHotOp();
              return {
                output: {
                  ...dl.download,
                  __nousDownloadPayload: true,
                },
                ...(dl.matchedLocator ? { matchedLocator: dl.matchedLocator } : {}),
              };
            }
            case "upload": {
              const rawFiles = resolved.files ?? step.files;
              const guardedFiles = this.validateUploadFilesFn
                ? this.validateUploadFilesFn(rawFiles ?? [])
                : rawFiles;
              if (!guardedFiles || guardedFiles.length === 0) {
                throw new Error(
                  "UPLOAD_INVALID_FILES: browser flow upload step requires non-empty files array",
                );
              }
              if (guardedFiles.length > 10) {
                throw new Error("UPLOAD_TOO_MANY_FILES: browser upload accepts at most 10 files");
              }
              assertNonFlagArg("upload file", guardedFiles[0]!);
              // Use CLI fallback for upload so agent-browser handles file chooser/input cleanly
              throw new CdpFallbackError("Flow op upload uses CLI upload handler");
            }
            case "dialog": {
              const action = step.dialogAction ?? "status";
              const res = await this.cdpPool.dialog(
                handle.conn,
                handle.sessionId,
                action,
                action === "accept" ? resolved.value : undefined,
                cdpOpts,
              );
              ctx.onDialogOpen(res.open);
              return finishHot({
                output:
                  action === "status"
                    ? redactBrowserText(JSON.stringify({ open: res.open, dialog: res.dialog ?? null }))
                    : "OK",
              });
            }
            default:
              throw new CdpFallbackError(`Flow op ${step.op} falls back to CLI`);
          }
        } catch (err) {
          if (!(err instanceof CdpFallbackError)) {
            throw err;
          }
          // Fall through cleanly to CLI fallback path
        }
      }

      // CLI Fallback Path
      if (await this.ensureLeaseTabFocusedOrEvict(lease, runOpts)) {
        ctx.onRefsInvalidated();
      }
      ctx.onCliFallbackOp();

      const verifyCliPostContainment = async (preTabs: RawAgentBrowserTab[] | null) => {
        if (!needsContainment) return;
        const info = await this.enforcePostActionDomainContainment(lease, preTabs, runOpts);
        ctx.onContainment(info);
        if (ctx.flowAllowedDomains.length > 0 && lease.url && looksLikeBrowserUrl(lease.url)) {
          if (!isUrlAllowedByDomains(lease.url, [...ctx.flowAllowedDomains])) {
            await this.runForLease(lease, ["open", "--", "about:blank"], runOpts).catch(() => undefined);
            lease.url = "about:blank";
            throw new BrowserGuardError(
              "BROWSER_DOMAIN_BLOCKED",
              `Navigation blocked by flow allowedDomains [${ctx.flowAllowedDomains.join(", ")}]`,
            );
          }
        }
      };

      const tryCliLocators = async <T>(
        locators: readonly string[],
        fn: (cliSel: string) => Promise<T>,
      ): Promise<{ value: T; matchedLocator: string }> => {
        let lastErr: unknown;
        for (const loc of locators) {
          const cliSel = this.normalizeLocatorForCli(loc);
          try {
            const value = await fn(cliSel);
            return { value, matchedLocator: loc };
          } catch (err) {
            if (err instanceof BrowserGuardError) throw err;
            lastErr = err;
          }
        }
        throw lastErr instanceof Error
          ? lastErr
          : new Error(`No candidate locator matched: ${locators.join(" | ")}`);
      };

      const preTabs = needsContainment ? await this.tryListRawTabsForLease(lease, runOpts) : null;

      switch (step.op) {
        case "open": {
          const safeUrl = this.assertFlowUrlAllowed(
            "flow open URL",
            resolved.url ?? "",
            lease,
            ctx.flowAllowedDomains,
          );
          await this.runForLease(lease, ["open", "--", safeUrl], runOpts);
          lease.url = safeUrl;
          lease.inSubframe = false;
          await verifyCliPostContainment(preTabs);
          return { output: redactBrowserUrl(lease.url ?? safeUrl) };
        }
        case "dismiss_if_present": {
          const locators = step.locators ?? [];
          const probeMs = Math.min(step.timeoutMs ?? 600, ctx.remainingMs);
          for (const loc of locators) {
            const cliSel = this.normalizeLocatorForCli(loc);
            try {
              await this.runForLease(
                lease,
                ["wait", cliSel, "--state", "visible", "--timeout", String(probeMs)],
                runOpts,
              );
              await this.runForLease(lease, ["click", "--", cliSel], runOpts);
              await verifyCliPostContainment(preTabs);
              return { output: "OK", matchedLocator: loc };
            } catch {
              // Try next locator
            }
          }
          return { skipped: true };
        }
        case "click":
        case "dblclick":
        case "hover": {
          const r = await tryCliLocators(step.locators ?? [], async (cliSel) => {
            await this.runForLease(lease, [step.op, "--", cliSel], runOpts);
            return "OK";
          });
          await verifyCliPostContainment(preTabs);
          return { output: r.value, matchedLocator: r.matchedLocator };
        }
        case "fill": {
          const val = resolved.value ?? "";
          const r = await tryCliLocators(step.locators ?? [], async (cliSel) => {
            const { stdout } = await this.runForLease(lease, ["batch", "--json", "--omit-command"], {
              ...runOpts,
              stdin: JSON.stringify([["fill", cliSel, "--", val]]),
            });
            if (this.hasBatchFailure(stdout)) throw new Error("Browser fill failed");
            return "OK";
          });
          await verifyCliPostContainment(preTabs);
          return { output: r.value, matchedLocator: r.matchedLocator };
        }
        case "insert_text": {
          const val = resolved.value ?? "";
          const { stdout } = await this.runForLease(lease, ["batch", "--json", "--omit-command"], {
            ...runOpts,
            stdin: JSON.stringify([["keyboard", "inserttext", "--", val]]),
          });
          if (this.hasBatchFailure(stdout)) throw new Error("Browser insert_text failed");
          await verifyCliPostContainment(preTabs);
          return { output: "OK" };
        }
        case "press": {
          await this.runForLease(lease, ["press", "--", resolved.value ?? ""], runOpts);
          await verifyCliPostContainment(preTabs);
          return { output: "OK" };
        }
        case "select": {
          const val = resolved.value ?? "";
          const by = step.by ?? "value";
          const r = await tryCliLocators(step.locators ?? [], async (cliSel) => {
            await this.runForLease(lease, ["select", cliSel, "--by", by, "--", val], runOpts);
            return "OK";
          });
          await verifyCliPostContainment(preTabs);
          return { output: r.value, matchedLocator: r.matchedLocator };
        }
        case "scroll": {
          if (step.direction) {
            const amt = String(Math.max(1, Math.min(20_000, Math.trunc(step.amount ?? 500))));
            const args = ["scroll", step.direction, amt];
            if (step.locators && step.locators.length > 0) {
              args.push("--selector", this.normalizeLocatorForCli(step.locators[0]!));
            }
            await this.runForLease(lease, args, runOpts);
            await verifyCliPostContainment(preTabs);
            return { output: "OK" };
          }
          const r = await tryCliLocators(step.locators ?? [], async (cliSel) => {
            await this.runForLease(lease, ["scrollintoview", "--", cliSel], runOpts);
            return "OK";
          });
          await verifyCliPostContainment(preTabs);
          return { output: r.value, matchedLocator: r.matchedLocator };
        }
        case "upload": {
          const rawFiles = resolved.files ?? step.files;
          const guardedFiles = this.validateUploadFilesFn
            ? this.validateUploadFilesFn(rawFiles ?? [])
            : rawFiles;
          if (!guardedFiles || guardedFiles.length === 0) {
            throw new Error(
              "UPLOAD_INVALID_FILES: browser flow upload step requires non-empty files array",
            );
          }
          if (guardedFiles.length > 10) {
            throw new Error("UPLOAD_TOO_MANY_FILES: browser upload accepts at most 10 files");
          }
          const validatedFiles = guardedFiles.map((f) => assertNonFlagArg("upload file", f));
          const r = await tryCliLocators(step.locators ?? [], async (cliSel) => {
            await this.runForLease(lease, ["upload", cliSel, ...validatedFiles], runOpts);
            return "OK";
          });
          await verifyCliPostContainment(preTabs);
          return { output: r.value, matchedLocator: r.matchedLocator };
        }
        case "download": {
          const dl = await this.executeDownloadOnLeaseLocked(
            lease,
            {
              locators: step.locators,
              savePath: resolved.savePath,
              materializeArtifact: step.materializeArtifact,
              maxBytes: step.maxBytes,
              timeoutMs: opTimeoutMs,
              flowAllowedDomains: ctx.flowAllowedDomains,
              recordTrajectory: false,
            },
            { signal: ctx.signal, startedAt: Date.now() },
          );
          await verifyCliPostContainment(preTabs);
          return {
            output: {
              ...dl.download,
              __nousDownloadPayload: true,
            },
            ...(dl.matchedLocator ? { matchedLocator: dl.matchedLocator } : {}),
          };
        }
        case "wait": {
          const mode = step.waitMode ?? (step.loadState ? "load" : step.locators ? "selector" : "text");
          const waitTimeout = String(Math.min(step.timeoutMs ?? 10_000, ctx.remainingMs));
          if (mode === "selector") {
            const r = await tryCliLocators(step.locators ?? [], async (cliSel) => {
              const cliArgs = ["wait", cliSel];
              if (step.waitState) cliArgs.push("--state", step.waitState);
              cliArgs.push("--timeout", waitTimeout);
              await this.runForLease(lease, cliArgs, runOpts);
              return "OK";
            });
            await verifyCliPostContainment(null);
            return { output: "OK", matchedLocator: r.matchedLocator };
          }
          if (mode === "text") {
            await this.runForLease(lease, ["wait", "--text", resolved.value ?? "", "--timeout", waitTimeout], runOpts);
          } else if (mode === "url") {
            await this.runForLease(
              lease,
              ["wait", "--url", resolved.value ?? resolved.url ?? "", "--timeout", waitTimeout],
              runOpts,
            );
          } else {
            await this.runForLease(
              lease,
              ["wait", "--load", step.loadState ?? "load", "--timeout", waitTimeout],
              runOpts,
            );
          }
          await verifyCliPostContainment(null);
          return { output: "OK" };
        }
        case "extract": {
          const spec = BrowserExtractSpecSchema.parse(step.extract);
          const rows = await this.executeExtractOnLease(lease, spec, runOpts);
          await verifyCliPostContainment(null);
          return { output: rows };
        }
        case "text": {
          const r = await tryCliLocators(step.locators ?? [], async (cliSel) => {
            const { stdout } = await this.runForLease(lease, ["get", "text", cliSel], runOpts);
            return redactBrowserText(stdout.trim());
          });
          await verifyCliPostContainment(null);
          return { output: r.value, matchedLocator: r.matchedLocator };
        }
        case "url": {
          const { stdout } = await this.runForLease(lease, ["get", "url"], runOpts);
          const rawUrl = stdout.trim();
          if (rawUrl && looksLikeBrowserUrl(rawUrl)) {
            if (!this.isFlowUrlAllowed(rawUrl, lease, ctx.flowAllowedDomains)) {
              await this.runForLease(lease, ["open", "--", "about:blank"], runOpts).catch(() => undefined);
              lease.url = "about:blank";
              throw new BrowserGuardError(
                "BROWSER_DOMAIN_BLOCKED",
                `Navigation to "${redactBrowserUrl(rawUrl)}" blocked by flow domain containment`,
              );
            }
            lease.url = rawUrl;
          }
          return { output: redactBrowserUrl(rawUrl) };
        }
        case "dialog": {
          const action = step.dialogAction ?? "status";
          const args = ["dialog", action];
          if (action === "accept" && resolved.value !== undefined) {
            args.push(resolved.value);
          }
          const { stdout } = await this.runForLease(lease, args, runOpts);
          await verifyCliPostContainment(preTabs);
          return { output: redactBrowserText(stdout) };
        }
        case "sleep":
          return { output: "OK" };
      }
    });
  }

  private async verifyFlowAssertionOnLease(
    lease: InternalLease,
    lockKey: string,
    assertion: BrowserFlowAssertion,
    resolvedValue: string | undefined,
    outputs: Readonly<Record<string, unknown>>,
    ctx: FlowStepExecutionContext,
  ): Promise<{ passed: boolean; error?: string; triedLocators?: string[] }> {
    if (assertion.type === "extracted_min_rows") {
      const extracted = outputs[assertion.key];
      const count = Array.isArray(extracted) ? extracted.length : -1;
      if (count >= assertion.min) {
        return { passed: true };
      }
      return {
        passed: false,
        error: `Assertion extracted_min_rows failed: outputs["${assertion.key}"] has ${count < 0 ? "non-array" : count} rows (expected >= ${assertion.min})`,
      };
    }

    const canAttemptCdp = this.cdpHotChannelEnabled && Boolean(lease.targetId) && !lease.inSubframe;
    const cdpOpts = { signal: ctx.signal, timeoutMs: Math.min(10_000, ctx.remainingMs) };

    if (canAttemptCdp) {
      try {
        const res = await this.withSharedProfileRead(lockKey, lease.leaseId, async () => {
          const handle = await this.resolveHotTabHandle(lease, cdpOpts);
          if (assertion.type === "url_contains") {
            const rawUrl = (
              await this.cdpPool.getUrl(handle.conn, handle.sessionId, handle.targetId, cdpOpts)
            ).trim();
            const needle = resolvedValue ?? assertion.value;
            return rawUrl.includes(needle)
              ? { passed: true }
              : {
                  passed: false,
                  error: `Assertion url_contains failed: "${redactBrowserUrl(rawUrl)}" does not contain "${needle}"`,
                };
          }
          if (assertion.type === "selector_visible" || assertion.type === "selector_hidden") {
            const timeoutMs = Math.min(assertion.timeoutMs ?? 2_000, ctx.remainingMs);
            try {
              await this.cdpPool.waitForLocators(
                handle.conn,
                handle.sessionId,
                assertion.locators,
                assertion.type === "selector_visible" ? "visible" : "hidden",
                timeoutMs,
                { signal: ctx.signal },
              );
              return { passed: true };
            } catch (err) {
              return {
                passed: false,
                error: err instanceof Error ? err.message : String(err),
                triedLocators: [...assertion.locators],
              };
            }
          }
          if (assertion.type === "text_contains") {
            const needle = resolvedValue ?? assertion.value;
            if (assertion.locators && assertion.locators.length > 0) {
              try {
                const got = await this.cdpPool.getTextLocators(
                  handle.conn,
                  handle.sessionId,
                  assertion.locators,
                  cdpOpts,
                );
                return got.text.includes(needle)
                  ? { passed: true }
                  : {
                      passed: false,
                      error: `Assertion text_contains failed: target text does not contain "${needle}"`,
                      triedLocators: [...assertion.locators],
                    };
              } catch (err) {
                return {
                  passed: false,
                  error: err instanceof Error ? err.message : String(err),
                  triedLocators: [...assertion.locators],
                };
              }
            }
            const bodyText = await this.cdpPool.evaluateValue<string>(
              handle.conn,
              handle.sessionId,
              `String((document.body && document.body.innerText) || (document.documentElement && document.documentElement.textContent) || "")`,
              cdpOpts,
            );
            return (bodyText ?? "").includes(needle)
              ? { passed: true }
              : {
                  passed: false,
                  error: `Assertion text_contains failed: page text does not contain "${needle}"`,
                };
          }
          return { passed: true };
        });
        ctx.onHotOp();
        return res;
      } catch (err) {
        if (!(err instanceof CdpFallbackError)) {
          throw err;
        }
      }
    }

    // CLI fallback for assertions
    return this.withProfileLock(lockKey, async () => {
      const runOpts: BrowserCliRunOptions = { signal: ctx.signal, timeoutMs: Math.min(10_000, ctx.remainingMs) };
      if (await this.ensureLeaseTabFocusedOrEvict(lease, runOpts)) {
        ctx.onRefsInvalidated();
      }
      ctx.onCliFallbackOp();
      if (assertion.type === "url_contains") {
        const { stdout } = await this.runForLease(lease, ["get", "url"], runOpts);
        const needle = resolvedValue ?? assertion.value;
        return stdout.trim().includes(needle)
          ? { passed: true }
          : { passed: false, error: `Assertion url_contains failed: "${redactBrowserUrl(stdout.trim())}"` };
      }
      if (assertion.type === "selector_visible" || assertion.type === "selector_hidden") {
        const state = assertion.type === "selector_visible" ? "visible" : "hidden";
        const timeoutMs = String(Math.min(assertion.timeoutMs ?? 2_000, ctx.remainingMs));
        for (const loc of assertion.locators) {
          try {
            await this.runForLease(
              lease,
              ["wait", this.normalizeLocatorForCli(loc), "--state", state, "--timeout", timeoutMs],
              runOpts,
            );
            return { passed: true };
          } catch {
            // try next
          }
        }
        return {
          passed: false,
          error: `Assertion ${assertion.type} failed for locators: ${assertion.locators.join(" | ")}`,
          triedLocators: [...assertion.locators],
        };
      }
      if (assertion.type === "text_contains") {
        const needle = resolvedValue ?? assertion.value;
        if (assertion.locators && assertion.locators.length > 0) {
          for (const loc of assertion.locators) {
            try {
              const { stdout } = await this.runForLease(
                lease,
                ["get", "text", this.normalizeLocatorForCli(loc)],
                runOpts,
              );
              if (stdout.includes(needle)) return { passed: true };
            } catch {
              // try next
            }
          }
          return {
            passed: false,
            error: `Assertion text_contains failed for "${needle}"`,
            triedLocators: [...assertion.locators],
          };
        }
        const { stdout } = await this.runForLease(lease, ["get", "text", "body"], runOpts);
        return stdout.includes(needle)
          ? { passed: true }
          : { passed: false, error: `Assertion text_contains failed for "${needle}"` };
      }
      return { passed: true };
    });
  }

  /**
   * Lists known browser profiles with active lease counts, stream state, cached SSO health,
   * and optional recursive disk size (`includeSize: false` by default to avoid walking Chrome Cache/).
   */
  public async listProfiles(
    options: { includeSize?: boolean } = {},
  ): Promise<BrowserListProfilesResult> {
    const includeSize = options.includeSize === true;
    const profileIds = new Set<string>();

    if (existsSync(this.profilesDir)) {
      try {
        for (const entry of readdirSync(this.profilesDir, { withFileTypes: true })) {
          if (!entry.isDirectory() || entry.name.startsWith(".")) continue;
          profileIds.add(entry.name);
        }
      } catch {
        // Ignore directory read race
      }
    }

    for (const lease of this.leases.values()) {
      if (!lease.ephemeral) {
        profileIds.add(lease.profileId);
      }
    }
    for (const stream of this.streams.values()) {
      profileIds.add(stream.profileId);
    }
    for (const key of this.lastSsoHealth.keys()) {
      profileIds.add(key);
    }

    const profiles: BrowserProfileSummary[] = [];
    for (const profileId of [...profileIds].sort()) {
      const profileDir = join(this.profilesDir, profileId);
      const activeLeases = [...this.leases.values()]
        .filter((l) => !l.ephemeral && l.profileId === profileId)
        .map((l) => this.toPublicLease(l));
      const streamActive = this.hasActiveStream(profileId);
      const sso = this.lastSsoHealth.get(profileId) ?? null;

      let lastUsedAt: number | null = null;
      for (const l of activeLeases) {
        const ts = l.lastUsedAt ?? l.createdAt;
        if (lastUsedAt === null || ts > lastUsedAt) lastUsedAt = ts;
      }
      if (sso && (lastUsedAt === null || sso.checkedAt > lastUsedAt)) {
        lastUsedAt = sso.checkedAt;
      }
      let sizeBytes: number | null | undefined = undefined;
      if (existsSync(profileDir)) {
        try {
          const st = statSync(profileDir);
          const mtime = Math.trunc(st.mtimeMs);
          if (lastUsedAt === null || mtime > lastUsedAt) lastUsedAt = mtime;
        } catch {
          // ignore
        }
        if (includeSize) {
          sizeBytes = computeDirSizeBytes(profileDir);
        }
      } else if (includeSize) {
        sizeBytes = 0;
      }

      const profileMode = this.profileModes.get(profileId);
      profiles.push({
        profileId,
        activeLeaseCount: activeLeases.length,
        streamActive,
        ...(sizeBytes !== undefined ? { sizeBytes } : {}),
        lastUsedAt,
        lastSsoHealth: sso,
        leases: activeLeases,
        launchMode: profileMode?.launchMode ?? activeLeases[0]?.launchMode ?? "headless",
        hasGraphicalDesktop: this.hasGraphicalDesktop(),
      });
    }

    return { profiles };
  }

  private evictLease(lease: InternalLease, markDead = true): void {
    this.leases.delete(lease.leaseId);
    this.pausedLeases.delete(lease.leaseId);
    this.leaseTrajectories.delete(lease.leaseId);
    this.cleanupLeaseDownloads(lease);
    this.activeTabBySession.delete(lease.sessionName);
    if (lease.targetId) {
      this.cdpPool.invalidateTarget(lease.sessionName, lease.targetId);
    }
    if (!lease.ephemeral) {
      const set = this.profileLeases.get(lease.profileId);
      set?.delete(lease.leaseId);
      if (set && set.size === 0) {
        this.profileLeases.delete(lease.profileId);
      }
    }
    if (markDead) {
      this.deadLeases.add(lease.leaseId);
      if (this.deadLeases.size > 2048) {
        const oldest = this.deadLeases.values().next().value;
        if (oldest !== undefined) this.deadLeases.delete(oldest);
      }
    }
  }

  private evictProfileLeases(profileKey: string, markDead = true): string[] {
    const evicted: string[] = [];
    const set = this.profileLeases.get(profileKey);
    const ids = set ? [...set] : [];
    for (const leaseId of ids) {
      const lease = this.leases.get(leaseId);
      if (lease && !lease.ephemeral) {
        this.evictLease(lease, markDead);
        evicted.push(leaseId);
      }
    }
    this.profileLeases.delete(profileKey);
    const sessionName = this.getSessionName(profileKey);
    this.activeTabBySession.delete(sessionName);
    this.sessionCdpUrls.delete(sessionName);
    this.cdpPool.closeSession(sessionName, "profile_leases_evicted");
    return evicted;
  }

  private isDaemonOrTabGoneError(err: unknown): boolean {
    if (err instanceof BrowserGuardError) return false;
    if (err instanceof Error && err.name === "AbortError") return false;
    const msg = err instanceof Error ? err.message : String(err);
    return /not launched|closed|disconnected|daemon|socket|econn|epipe|target.*not found|tab.*not found|no such tab|browser.*exit|session.*not found/i.test(
      msg,
    );
  }

  /**
   * Lists open tabs for a persistent profile WITHOUT cold-launching Chrome.
   * Probes daemon liveness via `get cdp-url --json` first, reconciles/evicts dead leases
   * if the Chrome daemon is gone, joins tabs with active leases, and redacts URLs/titles.
   */
  public async listTabs(profileId: string): Promise<BrowserListTabsResult> {
    const profileKey = sanitizeSessionToken(profileId);
    const profileDir = join(this.profilesDir, profileKey);

    return this.withProfileLock(profileKey, async () => {
      const daemonState = await this.probeDaemonState(profileKey, profileDir);
      if (daemonState !== "running") {
        if (daemonState === "stopped") {
          this.evictProfileLeases(profileKey, true);
        }
        return {
          profileId: profileKey,
          daemonRunning: false,
          tabs: [],
        };
      }

      const rawTabs = (await this.tryListRawTabs(profileKey, profileDir)) ?? [];
      this.syncActiveTabFromRawTabs(profileKey, rawTabs);
      const tabs = this.enrichRawTabs(profileKey, rawTabs);

      return {
        profileId: profileKey,
        daemonRunning: true,
        tabs,
      };
    });
  }

  /**
   * Releases leases idle for at least `maxIdleMs` (default 35m), strictly skipping profiles
   * with an active live stream or leases paused for human takeover.
   */
  public async reapIdleLeases(
    maxIdleMs = DEFAULT_IDLE_LEASE_TTL_MS,
    now = Date.now(),
  ): Promise<string[]> {
    const expiredIds: string[] = [];
    for (const lease of this.leases.values()) {
      if (this.hasActiveStream(lease.profileId)) continue;
      if (this.pausedLeases.has(lease.leaseId)) continue;
      const lastActive = lease.lastUsedAt ?? lease.createdAt;
      if (now - lastActive >= maxIdleMs) {
        expiredIds.push(lease.leaseId);
      }
    }

    const reaped: string[] = [];
    for (const leaseId of expiredIds) {
      const released = await this.releaseTabLease(leaseId, false).catch(() => false);
      if (released) {
        reaped.push(leaseId);
      }
    }
    return reaped;
  }

  public startIdleReaper(
    opts: { intervalMs?: number; maxIdleMs?: number } = {},
  ): void {
    this.stopIdleReaper();
    const intervalMs = Math.max(1_000, opts.intervalMs ?? DEFAULT_IDLE_REAPER_INTERVAL_MS);
    const maxIdleMs = Math.max(1_000, opts.maxIdleMs ?? DEFAULT_IDLE_LEASE_TTL_MS);
    this.idleReaperTimer = setInterval(() => {
      void this.reapIdleLeases(maxIdleMs).catch(() => undefined);
    }, intervalMs);
    this.idleReaperTimer.unref();
  }

  public stopIdleReaper(): void {
    if (this.idleReaperTimer) {
      clearInterval(this.idleReaperTimer);
      this.idleReaperTimer = null;
    }
  }

  /**
   * Acquires an isolated Tab lease inside a shared persistent Chrome profile (or a dedicated
   * ephemeral Chrome daemon when `ephemeral: true`).
   *
   * B2 Guarantee:
   * - Probes daemon liveness via non-launching `get cdp-url --json` before opening.
   * - When stopped: starts Chrome with `open -- about:blank`, captures the blank tab handle,
   *   opens `tab new --label <label> -- <startUrl>` (loads `startUrl` ONCE), closes ONLY
   *   that initial blank tab, and focuses `<label>`.
   * - When already running: skips `open about:blank` and opens `tab new` directly so existing
   *   active human/bot tabs are NEVER clobbered.
   */
  public async acquireTabLease(
    req: Omit<BrowserLeaseRequest, "allowedDomains"> & { allowedDomains?: string[] },
  ): Promise<BrowserTabLease> {
    const acquired = await this.acquireTabLeaseInternal({
      ...req,
      includeInitialSnapshot: false,
    });
    return acquired.lease;
  }

  /**
   * Acquires a tab lease and optionally captures the initial interactive snapshot (`snapshot -i`)
   * in a single Node RPC (`includeInitialSnapshot: true`), returning `{ lease, initialSnapshot, stateSummary }`.
   */
  public async acquireTabLeaseWithSnapshot(
    req: Omit<BrowserLeaseRequest, "allowedDomains"> & { allowedDomains?: string[] },
  ): Promise<BrowserAcquireResult> {
    return this.acquireTabLeaseInternal(req);
  }

  private async runAcquireBatch(
    runner: (
      args: string[],
      runOpts?: BrowserCliRunOptions,
    ) => Promise<{ stdout: string; stderr: string }>,
    commands: string[][],
    timeoutMs?: number,
  ): Promise<AgentBrowserBatchRow[] | null> {
    const { stdout } = await runner(["batch", "--json", "--omit-command"], {
      stdin: JSON.stringify(commands),
      ...(timeoutMs !== undefined ? { timeoutMs } : {}),
    });
    return parseBatchRows(stdout);
  }

  private extractBatchTabs(row: AgentBrowserBatchRow | undefined): RawAgentBrowserTab[] | null {
    if (!row || row.success === false || !row.result || typeof row.result !== "object") return null;
    const raw = (row.result as { tabs?: unknown }).tabs;
    if (!Array.isArray(raw)) return null;
    return raw.filter((t): t is RawAgentBrowserTab => Boolean(t && typeof t === "object"));
  }

  private extractBatchUrl(row: AgentBrowserBatchRow | undefined): string {
    if (!row || row.success === false) return "";
    if (typeof row.result === "string") return row.result.trim();
    if (row.result && typeof row.result === "object") {
      const url = (row.result as { url?: unknown }).url;
      if (typeof url === "string") return url.trim();
    }
    return "";
  }

  private extractBatchReadyState(row: AgentBrowserBatchRow | undefined): string {
    if (!row || row.success === false) return "";
    if (typeof row.result === "string") return row.result.trim();
    if (row.result && typeof row.result === "object") {
      const val = (row.result as { result?: unknown }).result;
      if (typeof val === "string") return val.trim();
    }
    return "";
  }

  private extractBatchSnapshot(row: AgentBrowserBatchRow | undefined): string | undefined {
    if (!row || row.success === false) return undefined;
    if (typeof row.result === "string") return row.result;
    if (row.result && typeof row.result === "object") {
      const snap = (row.result as { snapshot?: unknown }).snapshot;
      if (typeof snap === "string") return snap;
    }
    return undefined;
  }

  private extractBatchCdpUrl(row: AgentBrowserBatchRow | undefined): string | null {
    if (!row || row.success === false) return null;
    if (typeof row.result === "string" && row.result.trim()) return row.result.trim();
    if (row.result && typeof row.result === "object") {
      const obj = row.result as { cdpUrl?: unknown; data?: { cdpUrl?: unknown } };
      const cdpUrl = obj.data?.cdpUrl ?? obj.cdpUrl;
      if (typeof cdpUrl === "string" && cdpUrl.trim()) return cdpUrl.trim();
    }
    return null;
  }

  private async acquireTabLeaseInternal(
    req: Omit<BrowserLeaseRequest, "allowedDomains"> & { allowedDomains?: string[] },
  ): Promise<BrowserAcquireResult> {
    const startedAt = Date.now();
    const profileKey = sanitizeSessionToken(req.profileId);
    const startUrl =
      req.initialUrl === undefined || req.initialUrl === "about:blank"
        ? "about:blank"
        : assertSafeBrowserUrl("initialUrl", req.initialUrl, { allowAboutBlank: true });
    const allowedDomains = (req.allowedDomains ?? []).map((d) => d.trim()).filter(Boolean);
    if (startUrl !== "about:blank") {
      assertAllowedDomain(startUrl, allowedDomains);
    }

    const ephemeral = req.ephemeral === true;
    const includeInitialSnapshot = req.includeInitialSnapshot === true;
    const requestedLaunchMode = req.launchMode;
    const requestedInputMode = req.inputMode;
    const autoEscalateHeaded = req.autoEscalateHeaded === true;
    const validatedCdpUrl =
      req.cdpUrl !== undefined && req.cdpUrl.trim().length > 0
        ? assertLoopbackAttachCdpUrl(req.cdpUrl)
        : undefined;

    if (requestedLaunchMode === "attach" && ephemeral) {
      throw new BrowserGuardError(
        "BROWSER_ATTACH_UNSUPPORTED",
        'launchMode="attach" cannot be combined with ephemeral=true',
      );
    }
    if (requestedLaunchMode === "headed" && !this.hasGraphicalDesktop()) {
      throw new BrowserGuardError(
        "BROWSER_HEADED_UNAVAILABLE",
        "Headed browser mode requires an active graphical desktop session (DISPLAY/WAYLAND_DISPLAY on Linux)",
      );
    }

    const leaseId = `lease_${randomUUID().replaceAll("-", "").slice(0, 12)}`;
    const lockKey = ephemeral ? leaseId : profileKey;

    return this.withProfileLock(lockKey, async () => {
      this.tabCounter += 1;
      const label = makeTabLabel(this.tabCounter);
      const tabIndex = this.profileTabCounters.get(profileKey) ?? 0;
      this.profileTabCounters.set(profileKey, tabIndex + 1);
      const now = Date.now();

      const existingMode = !ephemeral ? this.profileModes.get(profileKey) : undefined;
      let effectiveLaunchMode: BrowserLaunchMode =
        requestedLaunchMode ?? existingMode?.launchMode ?? "headless";
      let effectiveInputMode: BrowserInputMode =
        requestedInputMode ?? existingMode?.inputMode ?? "instant";
      const effectiveCdpUrl =
        validatedCdpUrl ??
        (effectiveLaunchMode === "attach" ? existingMode?.cdpUrl : undefined);

      if (effectiveLaunchMode === "headed" && !this.hasGraphicalDesktop()) {
        throw new BrowserGuardError(
          "BROWSER_HEADED_UNAVAILABLE",
          "Headed browser mode requires an active graphical desktop session (DISPLAY/WAYLAND_DISPLAY on Linux)",
        );
      }

      let targetId: string | undefined;
      let tabCount: number | undefined;
      let resolvedUrl = startUrl;
      let resolvedTitle: string | undefined;
      let initialSnapshot: string | undefined;
      let sessionName: string;

      const runRealBatchedAcquire = async (
        runner: (
          args: string[],
          runOpts?: BrowserCliRunOptions,
        ) => Promise<{ stdout: string; stderr: string }>,
        blankTabHandle: string | null,
      ): Promise<boolean> => {
        const cmds: string[][] = [["tab", "new", "--label", label, "--", startUrl]];
        if (blankTabHandle) {
          cmds.push(["tab", "close", blankTabHandle]);
        }
        const focusIdx = cmds.length;
        cmds.push(["tab", label]);
        const urlIdx = cmds.length;
        cmds.push(["get", "url"]);
        const readyIdx = cmds.length;
        cmds.push(["eval", "document.readyState"]);
        const tabsIdx = cmds.length;
        cmds.push(["tab", "list", "--json"]);
        const cdpUrlIdx = this.cdpHotChannelEnabled ? cmds.length : -1;
        if (this.cdpHotChannelEnabled) {
          cmds.push(["get", "cdp-url", "--json"]);
        }
        const snapIdx = includeInitialSnapshot ? cmds.length : -1;
        if (includeInitialSnapshot) {
          cmds.push(["snapshot", "-i"]);
        }

        const rows = await this.runAcquireBatch(runner, cmds);
        if (!rows || rows.length < focusIdx + 1) {
          // Graceful fallback when running against a non-batch shim binary or custom mock script
          return false;
        }
        if (rows[0]?.success === false) {
          throw new Error(rows[0].error || "agent-browser tab new failed");
        }
        if (rows[focusIdx]?.success === false) {
          throw new Error(rows[focusIdx].error || `agent-browser tab ${label} failed`);
        }
        this.activeTabBySession.set(sessionName, label);

        if (cdpUrlIdx >= 0) {
          const batchedCdpUrl = this.extractBatchCdpUrl(rows[cdpUrlIdx]);
          if (batchedCdpUrl) {
            this.sessionCdpUrls.set(sessionName, batchedCdpUrl);
          }
        }

        let currentUrl = this.extractBatchUrl(rows[urlIdx]);
        const readyState = this.extractBatchReadyState(rows[readyIdx]);
        let postTabs = this.extractBatchTabs(rows[tabsIdx]);
        let batchSnap = snapIdx >= 0 ? this.extractBatchSnapshot(rows[snapIdx]) : undefined;

        const needsUrlWait = startUrl !== "about:blank" && /^about:blank$/i.test(currentUrl);
        const needsLoadWait =
          startUrl !== "about:blank" &&
          (needsUrlWait || /^\s*["']?loading["']?\s*$/im.test(readyState));

        if (needsLoadWait) {
          const waitCmds: string[][] = [];
          if (needsUrlWait) {
            waitCmds.push([
              "wait",
              "--url",
              "**://**",
              "--timeout",
              String(INITIAL_TAB_NAV_WAIT_TIMEOUT_MS),
            ]);
          }
          waitCmds.push([
            "wait",
            "--load",
            "domcontentloaded",
            "--timeout",
            String(INITIAL_TAB_NAV_WAIT_TIMEOUT_MS),
          ]);
          const postWaitUrlIdx = waitCmds.length;
          waitCmds.push(["get", "url"]);
          const postWaitTabsIdx = waitCmds.length;
          waitCmds.push(["tab", "list", "--json"]);
          const postWaitSnapIdx = includeInitialSnapshot ? waitCmds.length : -1;
          if (includeInitialSnapshot) {
            waitCmds.push(["snapshot", "-i"]);
          }
          const waitRows = await this.runAcquireBatch(
            runner,
            waitCmds,
            Math.max(DEFAULT_CLI_TIMEOUT_MS, INITIAL_TAB_NAV_WAIT_TIMEOUT_MS * 2 + 5_000),
          ).catch(() => null);
          if (waitRows) {
            const refreshedUrl = this.extractBatchUrl(waitRows[postWaitUrlIdx]);
            if (refreshedUrl) currentUrl = refreshedUrl;
            const refreshedTabs = this.extractBatchTabs(waitRows[postWaitTabsIdx]);
            if (refreshedTabs) postTabs = refreshedTabs;
            if (postWaitSnapIdx >= 0) {
              const refreshedSnap = this.extractBatchSnapshot(waitRows[postWaitSnapIdx]);
              if (refreshedSnap !== undefined) batchSnap = refreshedSnap;
            }
          }
        }

        if (currentUrl && looksLikeBrowserUrl(currentUrl)) {
          resolvedUrl = currentUrl;
        }
        if (postTabs) {
          const matchedTab = postTabs.find((t) => t.label === label);
          targetId = matchedTab?.targetId;
          if (typeof matchedTab?.title === "string" && matchedTab.title.trim()) {
            resolvedTitle = matchedTab.title.trim();
          }
          tabCount = postTabs.length;
        }
        if (includeInitialSnapshot) {
          if (batchSnap !== undefined) {
            initialSnapshot = redactBrowserText(batchSnap);
          } else {
            const snapRes = await runner(["snapshot", "-i"]).catch(() => ({ stdout: "", stderr: "" }));
            initialSnapshot = redactBrowserText(snapRes.stdout);
          }
        }
        return true;
      };

      if (ephemeral) {
        sessionName = `nous_${this.instanceHash}_eph_${leaseId.replace(/^lease_/, "")}`;
        this.activeTabBySession.delete(sessionName);
        const ephMode: ProfileRuntimeMode = {
          launchMode: effectiveLaunchMode,
          inputMode: effectiveInputMode,
        };

        let batchedDone = false;
        if (!this.isCustomExecutor) {
          const ephRunner = (args: string[], runOpts?: BrowserCliRunOptions) =>
            this.runForEphemeral(sessionName, allowedDomains, args, runOpts, ephMode);
          const initRows = await this.runAcquireBatch(ephRunner, [
            ["open", "--", "about:blank"],
            ["tab", "list", "--json"],
          ]);
          if (initRows && initRows.length >= 2) {
            if (initRows[0]?.success === false) {
              throw new Error(initRows[0].error || "agent-browser open about:blank failed");
            }
            const initialTabs = this.extractBatchTabs(initRows[1]);
            const blankTab = initialTabs?.find((t) => t.url === "about:blank") ?? initialTabs?.[0];
            const blankTabHandle = blankTab?.targetId || blankTab?.tabId || null;
            batchedDone = await runRealBatchedAcquire(ephRunner, blankTabHandle);
          }
        }
        if (!batchedDone) {
          await this.runForEphemeral(
            sessionName,
            allowedDomains,
            ["open", "--", "about:blank"],
            undefined,
            ephMode,
          );
          const initialTabs = await this.tryListRawTabsEphemeral(sessionName, allowedDomains);
          const blankTab = initialTabs?.find((t) => t.url === "about:blank") ?? initialTabs?.[0];
          const blankTabHandle = blankTab?.targetId || blankTab?.tabId || null;

          await this.runForEphemeral(
            sessionName,
            allowedDomains,
            ["tab", "new", "--label", label, "--", startUrl],
            undefined,
            ephMode,
          );
          if (blankTabHandle) {
            await this.runForEphemeral(
              sessionName,
              allowedDomains,
              ["tab", "close", blankTabHandle],
              undefined,
              ephMode,
            ).catch(() => undefined);
          }
          await this.runForEphemeral(sessionName, allowedDomains, ["tab", label], undefined, ephMode);
          this.activeTabBySession.set(sessionName, label);
          let observedUrl: string | null = null;
          if (startUrl !== "about:blank") {
            observedUrl = await this.waitForInitialTabNavigation(
              () =>
                this.runForEphemeral(
                  sessionName,
                  allowedDomains,
                  ["get", "url"],
                  { timeoutMs: INITIAL_TAB_NAV_WAIT_TIMEOUT_MS },
                  ephMode,
                ),
              () =>
                this.runForEphemeral(
                  sessionName,
                  allowedDomains,
                  ["eval", "--", "document.readyState"],
                  { timeoutMs: INITIAL_TAB_NAV_WAIT_TIMEOUT_MS },
                  ephMode,
                ),
              () =>
                this.runForEphemeral(
                  sessionName,
                  allowedDomains,
                  ["wait", "--url", "**://**"],
                  { timeoutMs: INITIAL_TAB_NAV_WAIT_TIMEOUT_MS },
                  ephMode,
                ),
              () =>
                this.runForEphemeral(
                  sessionName,
                  allowedDomains,
                  ["wait", "--load", "domcontentloaded"],
                  { timeoutMs: INITIAL_TAB_NAV_WAIT_TIMEOUT_MS },
                  ephMode,
                ),
            );
          }

          const postTabs = await this.tryListRawTabsEphemeral(sessionName, allowedDomains);
          const matchedTab = postTabs?.find((t) => t.label === label);
          targetId = matchedTab?.targetId;
          if (typeof matchedTab?.title === "string" && matchedTab.title.trim()) {
            resolvedTitle = matchedTab.title.trim();
          }
          tabCount = postTabs?.length;

          if (observedUrl && looksLikeBrowserUrl(observedUrl)) {
            resolvedUrl = observedUrl;
          } else if (allowedDomains.length > 0 && startUrl !== "about:blank") {
            const currentUrlRes = await this.runForEphemeral(
              sessionName,
              allowedDomains,
              ["get", "url"],
              undefined,
              ephMode,
            ).catch(() => null);
            const fetchedUrl = currentUrlRes?.stdout.trim();
            if (fetchedUrl && looksLikeBrowserUrl(fetchedUrl)) {
              resolvedUrl = fetchedUrl;
            }
          }

          if (includeInitialSnapshot) {
            const snapRes = await this.runForEphemeral(
              sessionName,
              allowedDomains,
              ["snapshot", "-i"],
              undefined,
              ephMode,
            );
            initialSnapshot = redactBrowserText(snapRes.stdout);
          }
        }

        if (
          allowedDomains.length > 0 &&
          startUrl !== "about:blank" &&
          looksLikeBrowserUrl(resolvedUrl) &&
          !isUrlAllowedByDomains(resolvedUrl, allowedDomains)
        ) {
          this.activeTabBySession.delete(sessionName);
          await this.runForEphemeral(
            sessionName,
            allowedDomains,
            ["close"],
            undefined,
            ephMode,
          ).catch(() => undefined);
          throw new BrowserGuardError(
            "BROWSER_DOMAIN_BLOCKED",
            `Initial navigation redirected to "${redactBrowserUrl(resolvedUrl)}" outside allowedDomains [${allowedDomains.join(", ")}]`,
          );
        }
      } else {
        sessionName = this.getSessionName(profileKey);
        this.activeTabBySession.delete(sessionName);
        const profileDir = join(this.profilesDir, profileKey);
        if (effectiveLaunchMode !== "attach") {
          mkdirSync(profileDir, { recursive: true });
        }

        this.profileModes.set(profileKey, {
          launchMode: effectiveLaunchMode,
          inputMode: effectiveInputMode,
          ...(effectiveCdpUrl ? { cdpUrl: effectiveCdpUrl } : {}),
        });

        const isAttach = effectiveLaunchMode === "attach";
        const daemonState = isAttach
          ? "running"
          : await this.probeDaemonState(profileKey, profileDir);
        let batchedDone = false;
        if (!this.isCustomExecutor) {
          const profRunner = (args: string[], runOpts?: BrowserCliRunOptions) =>
            this.runForProfile(profileKey, profileDir, args, undefined, runOpts);
          let blankTabHandle: string | null = null;
          let initSupported = true;
          if (!isAttach && daemonState !== "running") {
            if (daemonState === "stopped") {
              this.evictProfileLeases(profileKey, true);
            }
            const initRows = await this.runAcquireBatch(profRunner, [
              ["open", "--", "about:blank"],
              ["tab", "list", "--json"],
            ]);
            if (initRows && initRows.length >= 2) {
              if (initRows[0]?.success === false) {
                throw new Error(initRows[0].error || "agent-browser open about:blank failed");
              }
              const initialTabs = this.extractBatchTabs(initRows[1]);
              const blankTab = initialTabs?.find((t) => t.url === "about:blank") ?? initialTabs?.[0];
              blankTabHandle = blankTab?.targetId || blankTab?.tabId || null;
            } else {
              initSupported = false;
            }
          }
          if (initSupported) {
            batchedDone = await runRealBatchedAcquire(profRunner, blankTabHandle);
          }
        }
        if (!batchedDone) {
          if (!isAttach && daemonState !== "running") {
            if (daemonState === "stopped") {
              this.evictProfileLeases(profileKey, true);
            }
            await this.runForProfile(profileKey, profileDir, ["open", "--", "about:blank"]);
            const initialTabs = await this.tryListRawTabs(profileKey, profileDir);
            const blankTab = initialTabs?.find((t) => t.url === "about:blank") ?? initialTabs?.[0];
            const blankTabHandle = blankTab?.targetId || blankTab?.tabId || null;

            await this.runForProfile(profileKey, profileDir, [
              "tab",
              "new",
              "--label",
              label,
              "--",
              startUrl,
            ]);
            if (blankTabHandle) {
              await this.runForProfile(profileKey, profileDir, [
                "tab",
                "close",
                blankTabHandle,
              ]).catch(() => undefined);
            }
            await this.runForProfile(profileKey, profileDir, ["tab", label]);
            this.activeTabBySession.set(sessionName, label);
          } else {
            // Running managed Chrome OR attach mode: NEVER touch or close unrelated user tabs
            await this.runForProfile(profileKey, profileDir, [
              "tab",
              "new",
              "--label",
              label,
              "--",
              startUrl,
            ]);
            await this.runForProfile(profileKey, profileDir, ["tab", label]);
            this.activeTabBySession.set(sessionName, label);
          }

          let observedUrl: string | null = null;
          if (startUrl !== "about:blank") {
            observedUrl = await this.waitForInitialTabNavigation(
              () =>
                this.runForProfile(profileKey, profileDir, ["get", "url"], undefined, {
                  timeoutMs: INITIAL_TAB_NAV_WAIT_TIMEOUT_MS,
                }),
              () =>
                this.runForProfile(
                  profileKey,
                  profileDir,
                  ["eval", "--", "document.readyState"],
                  undefined,
                  { timeoutMs: INITIAL_TAB_NAV_WAIT_TIMEOUT_MS },
                ),
              () =>
                this.runForProfile(
                  profileKey,
                  profileDir,
                  ["wait", "--url", "**://**"],
                  undefined,
                  { timeoutMs: INITIAL_TAB_NAV_WAIT_TIMEOUT_MS },
                ),
              () =>
                this.runForProfile(
                  profileKey,
                  profileDir,
                  ["wait", "--load", "domcontentloaded"],
                  undefined,
                  { timeoutMs: INITIAL_TAB_NAV_WAIT_TIMEOUT_MS },
                ),
            );
          }

          const postTabs = await this.tryListRawTabs(profileKey, profileDir);
          const matchedTab = postTabs?.find((t) => t.label === label);
          targetId = matchedTab?.targetId;
          if (typeof matchedTab?.title === "string" && matchedTab.title.trim()) {
            resolvedTitle = matchedTab.title.trim();
          }
          tabCount = postTabs?.length;

          if (observedUrl && looksLikeBrowserUrl(observedUrl)) {
            resolvedUrl = observedUrl;
          } else if (allowedDomains.length > 0 && startUrl !== "about:blank") {
            const currentUrlRes = await this.runForProfile(profileKey, profileDir, [
              "get",
              "url",
            ]).catch(() => null);
            const fetchedUrl = currentUrlRes?.stdout.trim();
            if (fetchedUrl && looksLikeBrowserUrl(fetchedUrl)) {
              resolvedUrl = fetchedUrl;
            }
          }

          if (includeInitialSnapshot) {
            const snapRes = await this.runForProfile(profileKey, profileDir, ["snapshot", "-i"]);
            initialSnapshot = redactBrowserText(snapRes.stdout);
          }
        }

        if (
          allowedDomains.length > 0 &&
          startUrl !== "about:blank" &&
          looksLikeBrowserUrl(resolvedUrl) &&
          !isUrlAllowedByDomains(resolvedUrl, allowedDomains)
        ) {
          this.activeTabBySession.delete(sessionName);
          await this.runForProfile(profileKey, profileDir, ["tab", "close", label]).catch(
            () => undefined,
          );
          throw new BrowserGuardError(
            "BROWSER_DOMAIN_BLOCKED",
            `Initial navigation redirected to "${redactBrowserUrl(resolvedUrl)}" outside allowedDomains [${allowedDomains.join(", ")}]`,
          );
        }
      }

      const lease: InternalLease = {
        leaseId,
        profileId: profileKey,
        sessionId: req.sessionId,
        tabIndex,
        url: resolvedUrl,
        createdAt: now,
        lastUsedAt: now,
        ...(targetId ? { targetId } : {}),
        owner: "bot",
        label,
        allowedDomains,
        ephemeral,
        sessionName,
        launchMode: effectiveLaunchMode,
        inputMode: effectiveInputMode,
        ...(effectiveCdpUrl ? { cdpUrl: effectiveCdpUrl } : {}),
        ...(autoEscalateHeaded ? { autoEscalateHeaded: true } : {}),
      };
      this.leases.set(leaseId, lease);
      if (!ephemeral) {
        const existingSet = this.profileLeases.get(profileKey) ?? new Set<string>();
        existingSet.add(leaseId);
        this.profileLeases.set(profileKey, existingSet);
      }

      if (initialSnapshot) {
        await this.cacheSnapshotRefsBestEffort(lease, initialSnapshot);
      }

      let challenge = detectBrowserChallenge({
        url: resolvedUrl,
        title: resolvedTitle,
        snapshot: initialSnapshot,
        hasGraphicalDesktop: this.hasGraphicalDesktop(),
        launchMode: lease.launchMode,
        redactUrl: redactBrowserUrl,
        redactText: redactBrowserText,
      });
      lease.challenge = challenge;

      if (
        challenge?.detected &&
        autoEscalateHeaded &&
        !ephemeral &&
        lease.launchMode === "headless" &&
        !lease.autoEscalated &&
        this.hasGraphicalDesktop()
      ) {
        lease.autoEscalated = true;
        await this.escalateProfileModeLocked(profileKey, {
          profileId: profileKey,
          leaseId: lease.leaseId,
          targetMode: "headed",
          inputMode: effectiveInputMode === "instant" ? "human" : effectiveInputMode,
          focusWindow: false,
        });
        effectiveLaunchMode = lease.launchMode;
        effectiveInputMode = lease.inputMode;
        if (lease.url) {
          resolvedUrl = lease.url;
        }
        const profileDir = join(this.profilesDir, profileKey);
        const postEscTabs = await this.tryListRawTabs(profileKey, profileDir);
        const postEscTab = postEscTabs?.find((t) => t.label === lease.label);
        const postEscTitle =
          typeof postEscTab?.title === "string" && postEscTab.title.trim()
            ? postEscTab.title.trim()
            : undefined;
        if (postEscTab?.url && looksLikeBrowserUrl(postEscTab.url)) {
          resolvedUrl = postEscTab.url;
          lease.url = postEscTab.url;
        }
        if (includeInitialSnapshot) {
          const snapRes = await this.runForProfile(profileKey, profileDir, ["snapshot", "-i"]).catch(
            () => null,
          );
          if (snapRes) {
            initialSnapshot = redactBrowserText(snapRes.stdout);
            await this.cacheSnapshotRefsBestEffort(lease, initialSnapshot);
          }
        }
        challenge = detectBrowserChallenge({
          url: resolvedUrl,
          title: postEscTitle,
          snapshot: initialSnapshot,
          hasGraphicalDesktop: this.hasGraphicalDesktop(),
          launchMode: lease.launchMode,
          redactUrl: redactBrowserUrl,
          redactText: redactBrowserText,
        });
        lease.challenge = challenge;
      }

      const stateSummary: BrowserStateSummary = {
        currentUrl: redactBrowserUrl(resolvedUrl),
        ...(tabCount !== undefined ? { tabCount } : {}),
        refsInvalidated: false,
        paused: false,
        durationMs: Math.max(0, Date.now() - startedAt),
        launchMode: lease.launchMode,
        inputMode: lease.inputMode,
        ...(challenge ? { challenge } : {}),
      };

      return {
        lease: this.toPublicLease(lease),
        ...(initialSnapshot !== undefined ? { initialSnapshot } : {}),
        stateSummary,
      };
    });
  }

  /**
   * Executes one of the 25 structured `agent-browser` actions (including sandboxed `script`
   * and read-only `extract`) strictly on the leased tab, with AbortSignal propagation,
   * scheme/domain containment, secret redaction, and compact `stateSummary`.
   */
  public async executeAction(
    params: Omit<BrowserActionParams, "observe" | "delta"> & { observe?: boolean; delta?: boolean },
    opts: { signal?: AbortSignal } = {},
  ): Promise<BrowserActionResult> {
    const actionStartedAt = Date.now();
    const observe = params.observe ?? true;
    const delta = params.delta ?? false;
    const lease = this.leases.get(params.leaseId);
    if (!lease) {
      if (this.deadLeases.has(params.leaseId)) {
        throw new BrowserGuardError(
          "BROWSER_LEASE_GONE",
          `Browser tab lease "${params.leaseId}" is no longer valid (Chrome daemon exited or tab closed)`,
        );
      }
      throw new Error(`Unknown or released browser tab lease: ${params.leaseId}`);
    }

    const controller = new AbortController();
    const onExternalAbort = () => controller.abort(opts.signal?.reason);
    if (opts.signal) {
      if (opts.signal.aborted) {
        controller.abort(opts.signal.reason);
      } else {
        opts.signal.addEventListener("abort", onExternalAbort, { once: true });
      }
    }

    let sessionControllers = this.activeSessionAborts.get(lease.sessionId);
    if (!sessionControllers) {
      sessionControllers = new Set();
      this.activeSessionAborts.set(lease.sessionId, sessionControllers);
    }
    sessionControllers.add(controller);

    const lockKey = lease.ephemeral ? lease.leaseId : lease.profileId;

    const assertLeaseAlive = (): void => {
      if (controller.signal.aborted) {
        throw makeAbortError(controller.signal.reason);
      }
      if (!this.leases.has(lease.leaseId)) {
        if (this.deadLeases.has(lease.leaseId)) {
          throw new BrowserGuardError(
            "BROWSER_LEASE_GONE",
            `Browser tab lease "${lease.leaseId}" is no longer valid (Chrome daemon exited or tab closed)`,
          );
        }
        throw new Error(`Unknown or released browser tab lease: ${lease.leaseId}`);
      }
    };

    try {
      return await this.withKeyedLock(this.leaseExecutionLocks, lease.leaseId, async () => {
        // Sandboxed multi-step Code-Mode script action: acquires shared/exclusive profile gate per op
        // so read-only hot ops on sibling tabs can overlap while same-lease ops serialize strictly.
        if (params.action === "script") {
          assertLeaseAlive();
          lease.lastUsedAt = Date.now();
          return this.executeScriptOnLease(lease, params, {
            signal: controller.signal,
            startedAt: actionStartedAt,
            lockKey,
          });
        }

        // Fast-path Shared-Read CDP Hot Channel for tab-scoped read-only ops (allows concurrent
        // same-profile reads across distinct leases with 0 CLI spawns and 0 tab switches).
        if (this.isSharedHotReadAction(lease, params)) {
          try {
            return await this.withSharedProfileRead(lockKey, lease.leaseId, async () => {
              assertLeaseAlive();
              lease.lastUsedAt = Date.now();
              return this.executeHotSharedReadAction(lease, params, {
                signal: controller.signal,
                startedAt: actionStartedAt,
              });
            });
          } catch (err) {
            if (!(err instanceof CdpFallbackError)) {
              throw err;
            }
            // Fall through cleanly to exclusive CLI path when CDP attach/socket fails
          }
        }

        return await this.withProfileLock(lockKey, async () => {
          assertLeaseAlive();
          lease.lastUsedAt = Date.now();
          const runOpts: BrowserCliRunOptions = { signal: controller.signal };

          // Exclusive CDP Hot Channel fast-path for interactive actions (both observe=true and observe=false)
          if (this.isExclusiveHotInteractiveAction(lease, params, observe)) {
            try {
              return await this.executeHotExclusiveAction(lease, params, {
                signal: controller.signal,
                startedAt: actionStartedAt,
                observe,
              });
            } catch (err) {
              if (!(err instanceof CdpFallbackError)) {
                throw err;
              }
              // Fall through cleanly to CLI path
            }
          }

          // Controlled file download action (CDP Browser.setDownloadBehavior + isolated lease temp dir)
          if (params.action === "download") {
            const dl = await this.executeDownloadOnLeaseLocked(
              lease,
              {
                target: params.target ?? params.selector,
                savePath: params.savePath,
                materializeArtifact: params.materializeArtifact,
                maxBytes: params.maxBytes,
                timeoutMs: params.timeoutMs,
                recordTrajectory: true,
              },
              { signal: controller.signal, startedAt: actionStartedAt },
            );
            return dl.actionResult;
          }

          // Focus this lease's dedicated tab ONLY when switching away from another tab
          // (or when focus state is unknown). Redundant `tab <label>` calls on an already-focused
          // tab wipe agent-browser's `@eN` document ref map!
          let refsInvalidated = false;
          try {
            refsInvalidated = await this.ensureLeaseTabFocused(lease, runOpts);
          } catch (err) {
            if (this.isDaemonOrTabGoneError(err)) {
              if (!lease.ephemeral) {
                const profileDir = join(this.profilesDir, lease.profileId);
                const alive = await this.probeDaemonRunning(lease.profileId, profileDir, runOpts);
                if (!alive) {
                  this.evictProfileLeases(lease.profileId, true);
                } else {
                  this.evictLease(lease, true);
                }
              } else {
                this.evictLease(lease, true);
              }
              throw new BrowserGuardError(
                "BROWSER_LEASE_GONE",
                `Browser tab lease "${lease.leaseId}" is gone: ${err instanceof Error ? err.message : String(err)}`,
              );
            }
            throw err;
          }

          // Controlled read-only structured extraction action (CLI fallback path)
          if (params.action === "extract") {
            if (!params.extract) {
              throw new Error("browser.action extract requires `extract` spec with `selector`");
            }
            const spec = BrowserExtractSpecSchema.parse(params.extract);
            const extracted = await this.executeExtractOnLease(lease, spec, runOpts);
            let tabCount: number | undefined;
            if (lease.allowedDomains.length > 0) {
              const containment = await this.enforcePostActionDomainContainment(lease, null, runOpts);
              tabCount = containment.tabCount;
            }
            const stateSummary: BrowserStateSummary = {
              ...(lease.url ? { currentUrl: redactBrowserUrl(lease.url) } : {}),
              ...(tabCount !== undefined ? { tabCount } : {}),
              refsInvalidated,
              paused: this.pausedLeases.has(lease.leaseId),
              opsExecuted: 1,
              hotChannelOps: 0,
              cliFallbackOps: 1,
              durationMs: Math.max(0, Date.now() - actionStartedAt),
            };
            this.recordLeaseTrajectory(lease.leaseId, {
              op: "extract",
              extract: spec,
            });
            return {
              leaseId: lease.leaseId,
              action: "extract",
              output: JSON.stringify(extracted),
              extracted,
              stateSummary,
            };
          }

          const isNavOrInteractiveDomainCheck =
            lease.allowedDomains.length > 0 && NAVIGATION_CAPABLE_ACTIONS.has(params.action);
          const isObservationDomainCheck =
            lease.allowedDomains.length > 0 && OBSERVATION_DOMAIN_CHECK_ACTIONS.has(params.action);
          const needsDomainContainment = isNavOrInteractiveDomainCheck || isObservationDomainCheck;
          const preActionTabs = isNavOrInteractiveDomainCheck
            ? await this.tryListRawTabsForLease(lease, runOpts)
            : null;

          let args: string[];
          let screenshotTmpPath: string | null = null;
          let pendingUrlUpdate: string | null = null;
          let pendingSubframeState: boolean | undefined = undefined;

          switch (params.action) {
            // ---------- Navigation (5) ----------
            case "open": {
              if (!params.target) throw new Error("browser.action open requires `target` URL");
              const safeUrl = assertSafeBrowserUrl("open target URL", params.target);
              assertAllowedDomain(safeUrl, lease.allowedDomains);
              args = observe ? ["--observe", "open", "--", safeUrl] : ["open", "--", safeUrl];
              pendingUrlUpdate = safeUrl;
              pendingSubframeState = false;
              break;
            }
            case "back": {
              args = observe ? ["--observe", "back"] : ["back"];
              pendingSubframeState = false;
              break;
            }
            case "forward": {
              args = observe ? ["--observe", "forward"] : ["forward"];
              pendingSubframeState = false;
              break;
            }
            case "reload": {
              args = observe ? ["--observe", "reload"] : ["reload"];
              pendingSubframeState = false;
              break;
            }
            case "get_url": {
              args = ["get", "url"];
              break;
            }

            // ---------- Observation (6) ----------
            case "snapshot": {
              args = ["snapshot", "-i"];
              if (delta) args.push("--delta");
              const scopeSelector = params.selector ?? params.target;
              if (scopeSelector) {
                const safeSelector = assertNonFlagArg("snapshot selector", scopeSelector);
                args.push("-s", safeSelector);
              }
              break;
            }
            case "get_text": {
              const target = params.target ?? params.selector;
              if (!target) throw new Error("browser.action get_text requires `target` selector");
              const safeTarget = assertNonFlagArg("get_text target", target);
              // Verified live on agent-browser@0.45.1: `get text` does NOT accept `--`
              args = ["get", "text", safeTarget];
              break;
            }
            case "screenshot": {
              const cliFormat = params.format === "png" ? "png" : "jpeg";
              const cliExt = cliFormat === "png" ? "png" : "jpg";
              const cliQuality = Math.max(10, Math.min(100, Math.trunc(params.quality ?? 75)));
              screenshotTmpPath = join(tmpdir(), `nous-shot-${randomUUID()}.${cliExt}`);
              args = ["screenshot", "--screenshot-format", cliFormat];
              if (cliFormat === "jpeg") {
                args.push("--screenshot-quality", String(cliQuality));
              }
              if (params.fullPage) args.push("--full");
              if (params.annotate) args.push("--annotate");
              args.push("--json", "--", screenshotTmpPath);
              break;
            }
            case "errors": {
              args = ["errors"];
              if (params.clear) args.push("--clear");
              args.push("--json");
              break;
            }
            case "console": {
              args = ["console"];
              if (params.clear) args.push("--clear");
              args.push("--json");
              break;
            }
            case "network": {
              args = ["network", "requests"];
              if (params.filter) {
                const safeFilter = assertNonFlagArg("network filter", params.filter);
                args.push("--filter", safeFilter);
              }
              if (params.clear) args.push("--clear");
              args.push("--json");
              break;
            }

            // ---------- Interaction (10) ----------
            case "click": {
              if (!params.target) throw new Error("browser.action click requires `target` ref/selector");
              const safeTarget = assertNonFlagArg("click target", params.target);
              args = observe ? ["--observe", "click", "--", safeTarget] : ["click", "--", safeTarget];
              break;
            }
            case "dblclick": {
              if (!params.target) throw new Error("browser.action dblclick requires `target` ref/selector");
              const safeTarget = assertNonFlagArg("dblclick target", params.target);
              args = observe
                ? ["--observe", "dblclick", "--", safeTarget]
                : ["dblclick", "--", safeTarget];
              break;
            }
            case "hover": {
              if (!params.target) throw new Error("browser.action hover requires `target` ref/selector");
              const safeTarget = assertNonFlagArg("hover target", params.target);
              args = observe ? ["--observe", "hover", "--", safeTarget] : ["hover", "--", safeTarget];
              break;
            }
            case "fill": {
              if (!params.target) throw new Error("browser.action fill requires `target` ref/selector");
              const safeTarget = assertNonFlagArg("fill target", params.target);
              // Zero-argv secret handling: pass value via stdin `batch --json --omit-command`,
              // keeping global `--observe` on the outer `batch` invocation (never inside a batch item).
              const fillCmd = ["fill", safeTarget, "--", params.value ?? ""];
              args = observe
                ? ["--observe", "batch", "--json", "--omit-command"]
                : ["batch", "--json", "--omit-command"];
              runOpts.stdin = JSON.stringify([fillCmd]);
              break;
            }
            case "insert_text": {
              // Zero-argv secret handling: pass value via stdin `batch --json --omit-command`
              args = ["batch", "--json", "--omit-command"];
              runOpts.stdin = JSON.stringify([["keyboard", "inserttext", "--", params.value ?? ""]]);
              break;
            }
            case "press": {
              const key = params.value ?? params.target;
              if (!key) throw new Error("browser.action press requires `value` or `target` key name");
              const safeKey = assertNonFlagArg("press key", key);
              args = observe ? ["--observe", "press", "--", safeKey] : ["press", "--", safeKey];
              break;
            }
            case "select": {
              if (!params.target) throw new Error("browser.action select requires `target` selector");
              if (params.value === undefined) {
                throw new Error("browser.action select requires `value`");
              }
              const safeTarget = assertNonFlagArg("select target", params.target);
              const by = params.by ?? "value";
              // Verified live on agent-browser@0.45.1: `<selector>` MUST precede `--by`
              args = observe
                ? ["--observe", "select", safeTarget, "--by", by, "--", params.value]
                : ["select", safeTarget, "--by", by, "--", params.value];
              break;
            }
            case "scroll": {
              if (params.direction) {
                const amount = Math.max(1, Math.min(20_000, Math.trunc(params.amount ?? 500)));
                args = observe
                  ? ["--observe", "scroll", params.direction, String(amount)]
                  : ["scroll", params.direction, String(amount)];
                const scrollSel = params.selector ?? params.target;
                if (scrollSel) {
                  const safeSel = assertNonFlagArg("scroll selector", scrollSel);
                  args.push("--selector", safeSel);
                }
              } else {
                const target = params.target ?? params.selector;
                if (!target) {
                  throw new Error(
                    "browser.action scroll requires either `direction` or `target`/`selector`",
                  );
                }
                const safeTarget = assertNonFlagArg("scroll target", target);
                args = observe
                  ? ["--observe", "scrollintoview", "--", safeTarget]
                  : ["scrollintoview", "--", safeTarget];
              }
              break;
            }
            case "upload": {
              const target = params.target ?? params.selector;
              if (!target) throw new Error("browser.action upload requires `target` file input selector");
              const guardedFiles = this.validateUploadFilesFn
                ? this.validateUploadFilesFn(params.files ?? [])
                : params.files;
              if (!guardedFiles || guardedFiles.length === 0) {
                throw new Error("browser.action upload requires non-empty `files` array");
              }
              if (guardedFiles.length > 10) {
                throw new Error("browser.action upload accepts at most 10 files");
              }
              const safeTarget = assertNonFlagArg("upload target", target);
              const validatedFiles = guardedFiles.map((f) => assertNonFlagArg("upload file", f));
              // Verified live on agent-browser@0.45.1: `upload` does NOT accept `--`
              args = ["upload", safeTarget, ...validatedFiles];
              break;
            }
            case "wait": {
              const timeoutMs = Math.max(
                1,
                Math.min(MAX_BROWSER_LONG_ACTION_TIMEOUT_MS, Math.trunc(params.timeoutMs ?? 10_000)),
              );
              runOpts.timeoutMs = Math.max(DEFAULT_CLI_TIMEOUT_MS, timeoutMs + 10_000);
              const mode =
                params.waitMode ??
                (params.loadState
                  ? "load"
                  : params.target || params.selector
                    ? "selector"
                    : undefined);
              if (!mode) {
                throw new Error(
                  "browser.action wait requires `waitMode` (selector | text | url | load)",
                );
              }
              // Verified live on agent-browser@0.45.1: `--timeout` is a subcommand flag AFTER `wait`
              // NEVER support `--fn` (blocks arbitrary JS evaluation)
              switch (mode) {
                case "selector": {
                  const sel = params.target ?? params.selector;
                  if (!sel) throw new Error("browser.action wait(selector) requires `target` or `selector`");
                  const safeSel = assertNonFlagArg("wait selector", sel);
                  args = ["wait", safeSel];
                  if (params.waitState) args.push("--state", params.waitState);
                  args.push("--timeout", String(timeoutMs));
                  break;
                }
                case "text": {
                  if (!params.value) throw new Error("browser.action wait(text) requires `value`");
                  const safeText = assertNonFlagArg("wait text", params.value);
                  args = ["wait", "--text", safeText, "--timeout", String(timeoutMs)];
                  break;
                }
                case "url": {
                  const pattern = params.value ?? params.target;
                  if (!pattern) throw new Error("browser.action wait(url) requires `value` or `target` pattern");
                  const safePattern = assertNonFlagArg("wait url pattern", pattern);
                  args = ["wait", "--url", safePattern, "--timeout", String(timeoutMs)];
                  break;
                }
                case "load": {
                  const loadState = params.loadState ?? "load";
                  args = ["wait", "--load", loadState, "--timeout", String(timeoutMs)];
                  break;
                }
              }
              break;
            }

            // ---------- Context (2) ----------
            case "frame": {
              const target = params.target ?? params.selector ?? "main";
              if (target === "main") {
                args = ["frame", "main"];
                pendingSubframeState = false;
              } else {
                const safeTarget = assertNonFlagArg("frame target", target);
                args = ["frame", safeTarget];
                pendingSubframeState = true;
              }
              break;
            }
            case "dialog": {
              const dialogAction = params.dialogAction ?? "status";
              if (dialogAction === "status") {
                args = ["dialog", "status", "--json"];
              } else {
                args = ["dialog", dialogAction];
                if (dialogAction === "accept" && params.value !== undefined) {
                  args.push(assertNonFlagArg("dialog prompt value", params.value));
                }
              }
              break;
            }

            default: {
              throw new Error(`Unsupported browser action: ${String(params.action)}`);
            }
          }

          try {
            const { stdout } = await this.runForLease(lease, args, runOpts);
            if (
              (params.action === "fill" || params.action === "insert_text") &&
              this.hasBatchFailure(stdout)
            ) {
              throw new Error(
                params.action === "insert_text" ? "Browser text input failed" : "Browser fill action failed",
              );
            }
            if (pendingUrlUpdate) {
              lease.url = pendingUrlUpdate;
            }
            if (pendingSubframeState !== undefined) {
              lease.inSubframe = pendingSubframeState;
            }

            let containmentInfo: { newPopups: BrowserPopupDescriptor[]; tabCount?: number } | undefined;
            if (needsDomainContainment) {
              containmentInfo = await this.enforcePostActionDomainContainment(
                lease,
                preActionTabs,
                runOpts,
              );
            }

            const buildStateSummary = (extra?: Partial<BrowserStateSummary>): BrowserStateSummary => ({
              ...(lease.url ? { currentUrl: redactBrowserUrl(lease.url) } : {}),
              ...(containmentInfo?.tabCount !== undefined ? { tabCount: containmentInfo.tabCount } : {}),
              ...(containmentInfo && containmentInfo.newPopups.length > 0
                ? { newPopups: containmentInfo.newPopups }
                : {}),
              refsInvalidated,
              paused: this.pausedLeases.has(lease.leaseId),
              opsExecuted: 1,
              hotChannelOps: 0,
              cliFallbackOps: 1,
              durationMs: Math.max(0, Date.now() - actionStartedAt),
              launchMode: lease.launchMode,
              inputMode: lease.inputMode,
              ...(lease.challenge ? { challenge: lease.challenge } : {}),
              ...(extra ?? {}),
            });

            if (params.action === "screenshot" && screenshotTmpPath) {
              const parsedShot = tryParseJson(stdout);
              const unwrapped =
                parsedShot && typeof parsedShot === "object"
                  ? ((parsedShot as { data?: { annotations?: unknown[] } }).data ??
                      (parsedShot as { annotations?: unknown[] }))
                  : undefined;
              const annotations = Array.isArray(unwrapped?.annotations)
                ? unwrapped.annotations
                : undefined;

              if (!existsSync(screenshotTmpPath)) {
                throw new Error(`Browser screenshot file was not written to ${screenshotTmpPath}`);
              }
              const buf = readFileSync(screenshotTmpPath);
              if (buf.byteLength > MAX_SCREENSHOT_BYTES) {
                throw new Error(
                  `Browser screenshot size (${buf.byteLength} bytes) exceeds 4 MiB limit`,
                );
              }
              const screenshot: BrowserScreenshotPayload = {
                mimeType: params.format === "png" ? "image/png" : "image/jpeg",
                base64: buf.toString("base64"),
                byteSize: buf.byteLength,
                ...(annotations !== undefined ? { annotations } : {}),
              };
              const summaryOutput = JSON.stringify({
                mimeType: screenshot.mimeType,
                byteSize: screenshot.byteSize,
                ...(annotations !== undefined ? { annotations } : {}),
              });
              return {
                leaseId: lease.leaseId,
                action: params.action,
                output: summaryOutput,
                screenshot,
                stateSummary: buildStateSummary(),
              };
            }

            if (params.action === "network") {
              const limit = Math.max(1, Math.min(50, Math.trunc(params.limit ?? 20)));
              const { projected, cleared } = this.projectNetworkRequests(stdout, limit);
              return {
                leaseId: lease.leaseId,
                action: params.action,
                output: JSON.stringify(
                  cleared ? { cleared: true, requests: projected } : { requests: projected },
                ),
                networkRequests: projected,
                stateSummary: buildStateSummary(),
              };
            }

            if (params.action === "get_url") {
              const rawUrl = stdout.trim();
              if (rawUrl && looksLikeBrowserUrl(rawUrl)) {
                lease.url = rawUrl;
              }
              this.recordLeaseTrajectory(lease.leaseId, { op: "url" });
              return {
                leaseId: lease.leaseId,
                action: params.action,
                output: redactBrowserUrl(rawUrl),
                stateSummary: buildStateSummary({
                  ...(rawUrl ? { currentUrl: redactBrowserUrl(rawUrl) } : {}),
                }),
              };
            }

            let dialogOpen: boolean | undefined;
            if (params.action === "dialog" && (params.dialogAction ?? "status") === "status") {
              const parsedDialog = tryParseJson(stdout);
              if (parsedDialog && typeof parsedDialog === "object") {
                const obj = parsedDialog as {
                  open?: unknown;
                  hasDialog?: unknown;
                  data?: { open?: unknown; hasDialog?: unknown };
                };
                const flag = obj.data?.open ?? obj.data?.hasDialog ?? obj.open ?? obj.hasDialog;
                if (typeof flag === "boolean") {
                  dialogOpen = flag;
                }
              }
            }

            if (params.action === "snapshot") {
              await this.cacheSnapshotRefsBestEffort(lease, stdout, { signal: controller.signal });
            }

            await this.recordCliActionTrajectory(lease, params, controller.signal);

            let redactedOutput = redactBrowserText(stdout);
            if (
              params.action === "open" ||
              params.action === "back" ||
              params.action === "forward" ||
              params.action === "reload" ||
              params.action === "snapshot" ||
              params.action === "click" ||
              params.action === "dblclick"
            ) {
              let detectedChallenge = detectBrowserChallenge({
                url: lease.url,
                snapshot: params.action === "snapshot" ? redactedOutput : undefined,
                text: params.action !== "snapshot" ? redactedOutput : undefined,
                hasGraphicalDesktop: this.hasGraphicalDesktop(),
                launchMode: lease.launchMode,
                redactUrl: redactBrowserUrl,
                redactText: redactBrowserText,
              });
              lease.challenge = detectedChallenge;

              if (
                detectedChallenge?.detected &&
                lease.autoEscalateHeaded &&
                !lease.autoEscalated &&
                lease.launchMode === "headless" &&
                !lease.ephemeral &&
                this.hasGraphicalDesktop()
              ) {
                lease.autoEscalated = true;
                await this.escalateProfileModeLocked(lease.profileId, {
                  profileId: lease.profileId,
                  leaseId: lease.leaseId,
                  targetMode: "headed",
                  inputMode: lease.inputMode === "instant" ? "human" : lease.inputMode,
                  focusWindow: false,
                });
                const profileDir = join(this.profilesDir, lease.profileId);
                if (params.action === "snapshot") {
                  const snapAfter = await this.runForProfile(
                    lease.profileId,
                    profileDir,
                    ["snapshot", "-i"],
                    undefined,
                    runOpts,
                  ).catch(() => null);
                  if (snapAfter) {
                    redactedOutput = redactBrowserText(snapAfter.stdout);
                    await this.cacheSnapshotRefsBestEffort(lease, snapAfter.stdout, {
                      signal: controller.signal,
                    });
                  }
                }
                const tabsAfter = await this.tryListRawTabs(lease.profileId, profileDir, runOpts);
                const tabAfter = tabsAfter?.find((t) => t.label === lease.label);
                if (tabAfter?.url && looksLikeBrowserUrl(tabAfter.url)) {
                  lease.url = tabAfter.url;
                }
                detectedChallenge = detectBrowserChallenge({
                  url: lease.url,
                  title: tabAfter?.title,
                  snapshot: params.action === "snapshot" ? redactedOutput : undefined,
                  text: params.action !== "snapshot" ? redactedOutput : undefined,
                  hasGraphicalDesktop: this.hasGraphicalDesktop(),
                  launchMode: lease.launchMode,
                  redactUrl: redactBrowserUrl,
                  redactText: redactBrowserText,
                });
                lease.challenge = detectedChallenge;
              }
            }

            return {
              leaseId: lease.leaseId,
              action: params.action,
              output: redactedOutput,
              stateSummary: buildStateSummary({
                ...(dialogOpen !== undefined ? { dialogOpen } : {}),
                launchMode: lease.launchMode,
                inputMode: lease.inputMode,
                ...(lease.challenge ? { challenge: lease.challenge } : {}),
              }),
            };
          } catch (err) {
            if (isSessionResetError(err)) {
              this.activeTabBySession.delete(lease.sessionName);
            }
            if (this.isDaemonOrTabGoneError(err)) {
              if (!lease.ephemeral) {
                const profileDir = join(this.profilesDir, lease.profileId);
                const alive = await this.probeDaemonRunning(lease.profileId, profileDir, runOpts);
                if (!alive) {
                  this.evictProfileLeases(lease.profileId, true);
                  throw new BrowserGuardError(
                    "BROWSER_LEASE_GONE",
                    `Browser tab lease "${lease.leaseId}" is gone (Chrome daemon stopped): ${err instanceof Error ? err.message : String(err)}`,
                  );
                }
                if (/target.*not found|tab.*not found|no such tab/i.test(err instanceof Error ? err.message : String(err))) {
                  this.evictLease(lease, true);
                  throw new BrowserGuardError(
                    "BROWSER_LEASE_GONE",
                    `Browser tab lease "${lease.leaseId}" tab was closed: ${err instanceof Error ? err.message : String(err)}`,
                  );
                }
              } else {
                this.evictLease(lease, true);
                throw new BrowserGuardError(
                  "BROWSER_LEASE_GONE",
                  `Ephemeral browser tab lease "${lease.leaseId}" is gone: ${err instanceof Error ? err.message : String(err)}`,
                );
              }
            }
            if (
              (params.action === "insert_text" || params.action === "fill") &&
              !(err instanceof BrowserGuardError)
            ) {
              throw sanitizeInsertTextError(err, params.value ?? "");
            }
            throw err;
          } finally {
            if (screenshotTmpPath) {
              rmSync(screenshotTmpPath, { force: true });
            }
          }
        });
      });
    } finally {
      opts.signal?.removeEventListener("abort", onExternalAbort);
      const set = this.activeSessionAborts.get(lease.sessionId);
      set?.delete(controller);
      if (set && set.size === 0) {
        this.activeSessionAborts.delete(lease.sessionId);
      }
    }
  }

  /**
   * Releases a single Tab lease (closing ONLY that tab for persistent profiles;
   * closes the dedicated ephemeral Chrome daemon for `ephemeral: true` leases).
   */
  public async releaseTabLease(leaseId: string, closeProfileIfLast = false): Promise<boolean> {
    const lease = this.leases.get(leaseId);
    if (!lease) return false;

    const lockKey = lease.ephemeral ? lease.leaseId : lease.profileId;
    return this.withProfileLock(lockKey, async () => {
      if (!this.leases.has(leaseId)) return false;

      this.leases.delete(leaseId);
      this.pausedLeases.delete(leaseId);
      this.leaseTrajectories.delete(leaseId);
      if (lease.launchMode === "attach" && lease.modifiedAttachDownloadBehavior) {
        const conn = this.cdpPool.getConnection(lease.sessionName);
        if (conn?.isOpen) {
          await this.cdpPool
            .setDownloadBehavior(conn, { behavior: "default", timeoutMs: 2_000 })
            .catch(() => undefined);
        }
      }
      this.cleanupLeaseDownloads(lease);
      this.activeTabBySession.delete(lease.sessionName);
      if (lease.targetId) {
        this.cdpPool.invalidateTarget(lease.sessionName, lease.targetId);
      }

      if (lease.ephemeral) {
        this.sessionCdpUrls.delete(lease.sessionName);
        this.cdpPool.closeSession(lease.sessionName, "ephemeral_lease_released");
        await this.runForEphemeral(
          lease.sessionName,
          lease.allowedDomains,
          ["close"],
          undefined,
          { launchMode: lease.launchMode, inputMode: lease.inputMode },
        ).catch(() => undefined);
        return true;
      }

      const profileDir = join(this.profilesDir, lease.profileId);
      const set = this.profileLeases.get(lease.profileId);
      set?.delete(leaseId);

      await this.runForProfile(lease.profileId, profileDir, ["tab", "close", lease.label]).catch(
        () => undefined,
      );

      const profileMode = this.profileModes.get(lease.profileId)?.launchMode ?? lease.launchMode;
      if (closeProfileIfLast && (!set || set.size === 0)) {
        this.profileLeases.delete(lease.profileId);
        this.activeTabBySession.delete(lease.sessionName);
        this.sessionCdpUrls.delete(lease.sessionName);
        this.cdpPool.closeSession(lease.sessionName, "profile_closed");
        await this.stopStream(lease.profileId);
        // CRITICAL SAFETY INVARIANT: NEVER close user's attached Chrome browser process!
        if (profileMode !== "attach") {
          await this.runForProfile(lease.profileId, profileDir, ["close"]).catch(() => undefined);
        }
      }
      return true;
    });
  }

  /**
   * Escalates a managed profile in-place from `headless` to `headed` (preserving the exact same
   * persistent `<profilesDir>/<profileId>` directory, cookies/storage, and active lease handles).
   */
  public async escalateProfileMode(
    params: BrowserEscalateModeParams,
  ): Promise<BrowserEscalateModeResult> {
    const profileKey = sanitizeSessionToken(params.profileId);
    if (!this.hasGraphicalDesktop()) {
      throw new BrowserGuardError(
        "BROWSER_HEADED_UNAVAILABLE",
        "Headed browser mode requires an active graphical desktop session (DISPLAY/WAYLAND_DISPLAY on Linux)",
      );
    }
    return this.withProfileLock(profileKey, async () =>
      this.escalateProfileModeLocked(profileKey, params),
    );
  }

  private async escalateProfileModeLocked(
    profileKey: string,
    params: BrowserEscalateModeParams,
  ): Promise<BrowserEscalateModeResult> {
    const profileDir = join(this.profilesDir, profileKey);
    const sessionName = this.getSessionName(profileKey);
    const existingMode = this.profileModes.get(profileKey);
    const targetInputMode: BrowserInputMode = params.inputMode ?? "human";

    const profileLeases = [...this.leases.values()].filter(
      (l) => !l.ephemeral && l.profileId === profileKey,
    );

    if (existingMode?.launchMode === "attach") {
      let focused = false;
      if (params.focusWindow) {
        const focusRes = await this.focusWindowLocked(profileKey, params.leaseId);
        focused = focusRes.focused;
      }
      return {
        profileId: profileKey,
        launchMode: "attach",
        inputMode: existingMode.inputMode,
        escalated: false,
        ...(params.focusWindow !== undefined ? { focused } : {}),
        leaseIds: profileLeases.map((l) => l.leaseId),
        leases: profileLeases.map((l) => this.toPublicLease(l)),
        detail: "Profile is already attached to an existing desktop browser",
      };
    }

    if (existingMode?.launchMode === "headed") {
      this.profileModes.set(profileKey, {
        launchMode: "headed",
        inputMode: targetInputMode,
      });
      for (const lease of profileLeases) {
        lease.launchMode = "headed";
        lease.inputMode = targetInputMode;
      }
      let focused = false;
      if (params.focusWindow) {
        const focusRes = await this.focusWindowLocked(profileKey, params.leaseId);
        focused = focusRes.focused;
      }
      return {
        profileId: profileKey,
        launchMode: "headed",
        inputMode: targetInputMode,
        escalated: false,
        ...(params.focusWindow !== undefined ? { focused } : {}),
        leaseIds: profileLeases.map((l) => l.leaseId),
        leases: profileLeases.map((l) => this.toPublicLease(l)),
        detail: "Profile is already running in headed mode",
      };
    }

    mkdirSync(profileDir, { recursive: true });

    // Capture current URLs before gracefully stopping headless Chrome (keeping profileDir intact!)
    const capturedLeases = profileLeases.map((lease) => ({
      lease,
      targetUrl:
        lease.url && looksLikeBrowserUrl(lease.url) ? lease.url : "about:blank",
    }));

    await this.stopStream(profileKey).catch(() => undefined);
    this.activeTabBySession.delete(sessionName);
    this.sessionCdpUrls.delete(sessionName);
    this.cdpPool.closeSession(sessionName, "escalate_to_headed");
    await this.runForProfile(profileKey, profileDir, ["close"]).catch(() => undefined);

    // Flip profile mode to headed + human input and relaunch against exact same profileDir
    this.profileModes.set(profileKey, {
      launchMode: "headed",
      inputMode: targetInputMode,
    });

    await this.runForProfile(profileKey, profileDir, ["open", "--", "about:blank"]);
    const initialTabs = await this.tryListRawTabs(profileKey, profileDir);
    const blankTab = initialTabs?.find((t) => t.url === "about:blank") ?? initialTabs?.[0];
    const blankTabHandle = blankTab?.targetId || blankTab?.tabId || null;

    for (const item of capturedLeases) {
      const safeUrl =
        item.targetUrl === "about:blank"
          ? "about:blank"
          : assertSafeBrowserUrl("escalate lease url", item.targetUrl, {
              allowAboutBlank: true,
            });
      await this.runForProfile(profileKey, profileDir, [
        "tab",
        "new",
        "--label",
        item.lease.label,
        "--",
        safeUrl,
      ]);
      item.lease.launchMode = "headed";
      item.lease.inputMode = targetInputMode;
      item.lease.autoEscalated = true;
      item.lease.lastUsedAt = Date.now();
    }

    if (blankTabHandle && capturedLeases.length > 0) {
      await this.runForProfile(profileKey, profileDir, ["tab", "close", blankTabHandle]).catch(
        () => undefined,
      );
    }

    const focusLease =
      (params.leaseId
        ? capturedLeases.find((c) => c.lease.leaseId === params.leaseId)?.lease
        : undefined) ?? capturedLeases[0]?.lease;
    if (focusLease) {
      await this.runForProfile(profileKey, profileDir, ["tab", focusLease.label]).catch(
        () => undefined,
      );
      this.activeTabBySession.set(sessionName, focusLease.label);
    }

    const postTabs = await this.tryListRawTabs(profileKey, profileDir);
    if (postTabs) {
      for (const item of capturedLeases) {
        const matched = postTabs.find((t) => t.label === item.lease.label);
        item.lease.targetId = matched?.targetId;
        if (matched?.url && looksLikeBrowserUrl(matched.url)) {
          item.lease.url = matched.url;
        }
      }
    }

    // Refresh CDP URL cache best-effort for subsequent hot-channel ops
    await this.probeDaemonState(profileKey, profileDir).catch(() => undefined);

    let focused: boolean | undefined;
    if (params.focusWindow) {
      const focusRes = await this.focusWindowLocked(profileKey, focusLease?.leaseId);
      focused = focusRes.focused;
    }

    return {
      profileId: profileKey,
      launchMode: "headed",
      inputMode: targetInputMode,
      escalated: true,
      ...(focused !== undefined ? { focused } : {}),
      leaseIds: capturedLeases.map((c) => c.lease.leaseId),
      leases: capturedLeases.map((c) => this.toPublicLease(c.lease)),
    };
  }

  /**
   * Brings a leased browser tab to the foreground via CDP `Page.bringToFront` (or CLI tab focus)
   * and activates the native OS browser window for human native-window takeover.
   */
  public async focusWindow(
    params: BrowserFocusWindowParams,
  ): Promise<BrowserFocusWindowResult> {
    const profileKey = sanitizeSessionToken(params.profileId);
    return this.withProfileLock(profileKey, async () =>
      this.focusWindowLocked(profileKey, params.leaseId),
    );
  }

  private async focusWindowLocked(
    profileKey: string,
    leaseId?: string,
  ): Promise<BrowserFocusWindowResult> {
    const profileDir = join(this.profilesDir, profileKey);
    const sessionName = this.getSessionName(profileKey);
    const targetLease =
      (leaseId ? this.leases.get(leaseId) : undefined) ??
      [...this.leases.values()].find((l) => !l.ephemeral && l.profileId === profileKey);

    let tabBroughtToFront = false;
    let titleHint: string | undefined;

    if (targetLease) {
      try {
        const handle = await this.resolveHotTabHandle(targetLease);
        await this.cdpPool.bringToFront(handle.conn, handle.sessionId);
        tabBroughtToFront = true;
      } catch {
        // Fallback to CLI tab focus when CDP hot channel is unavailable
        try {
          await this.runForProfile(profileKey, profileDir, ["tab", targetLease.label]);
          this.activeTabBySession.set(sessionName, targetLease.label);
          tabBroughtToFront = true;
        } catch {
          tabBroughtToFront = false;
        }
      }
      const rawTabs = await this.tryListRawTabs(profileKey, profileDir).catch(() => null);
      const matched = rawTabs?.find(
        (t) =>
          t.label === targetLease.label ||
          (targetLease.targetId !== undefined && t.targetId === targetLease.targetId),
      );
      if (typeof matched?.title === "string" && matched.title.trim()) {
        titleHint = matched.title.trim();
      }
    }

    const nativeRes = await this.focusNativeWindowFn({
      ...(titleHint ? { titleHint } : {}),
    });

    const method = tabBroughtToFront
      ? nativeRes.method && nativeRes.method !== "cdp_only"
        ? `cdp+${nativeRes.method}`
        : "cdp"
      : nativeRes.method;

    return {
      profileId: profileKey,
      ...(targetLease ? { leaseId: targetLease.leaseId } : {}),
      focused: nativeRes.focused || tabBroughtToFront,
      tabBroughtToFront,
      method,
      ...(nativeRes.detail ? { detail: nativeRes.detail } : {}),
    };
  }

  /**
   * Focuses a tab in a persistent profile (by tabId, targetId, label, or leaseId)
   * inside `withProfileLock` with strict non-flag argument validation.
   */
  public async focusTab(profileId: string, target: string): Promise<BrowserFocusTabResult> {
    const profileKey = sanitizeSessionToken(profileId);
    const safeTarget = assertNonFlagArg("tab target", target.trim());
    if (!safeTarget) {
      throw new Error("browser.focus_tab requires non-empty `target`");
    }

    return this.withProfileLock(profileKey, async () => {
      const profileDir = join(this.profilesDir, profileKey);
      const sessionName = this.getSessionName(profileKey);
      const matchedLease = this.findProfileLeaseByTarget(profileKey, safeTarget);
      const cliTarget =
        matchedLease && matchedLease.leaseId === safeTarget ? matchedLease.label : safeTarget;
      this.activeTabBySession.delete(sessionName);
      await this.runForProfile(profileKey, profileDir, ["tab", cliTarget]);
      if (matchedLease) {
        matchedLease.lastUsedAt = Date.now();
        this.activeTabBySession.set(sessionName, matchedLease.label);
      }
      return {
        profileId: profileKey,
        target: safeTarget,
        focused: true,
      };
    });
  }

  /**
   * Closes a tab in a persistent profile (by tabId, targetId, label, or leaseId)
   * inside `withProfileLock` and cleans up any matching lease and pause state.
   */
  public async closeTab(profileId: string, target: string): Promise<BrowserCloseTabResult> {
    const profileKey = sanitizeSessionToken(profileId);
    const safeTarget = assertNonFlagArg("tab target", target.trim());
    if (!safeTarget) {
      throw new Error("browser.close_tab requires non-empty `target`");
    }

    return this.withProfileLock(profileKey, async () => {
      const profileDir = join(this.profilesDir, profileKey);
      const sessionName = this.getSessionName(profileKey);
      const matchedLease = this.findProfileLeaseByTarget(profileKey, safeTarget);
      const cliTarget =
        matchedLease && matchedLease.leaseId === safeTarget ? matchedLease.label : safeTarget;

      this.activeTabBySession.delete(sessionName);
      await this.runForProfile(profileKey, profileDir, ["tab", "close", cliTarget]);

      if (matchedLease) {
        this.leases.delete(matchedLease.leaseId);
        this.pausedLeases.delete(matchedLease.leaseId);
        if (matchedLease.targetId) {
          this.cdpPool.invalidateTarget(sessionName, matchedLease.targetId);
        }
        const set = this.profileLeases.get(profileKey);
        set?.delete(matchedLease.leaseId);
        if (set && set.size === 0) {
          this.profileLeases.delete(profileKey);
        }
        return {
          profileId: profileKey,
          target: safeTarget,
          closed: true,
          releasedLeaseId: matchedLease.leaseId,
        };
      }

      return {
        profileId: profileKey,
        target: safeTarget,
        closed: true,
      };
    });
  }

  /**
   * Navigates a browser profile (for human takeover nav bar or targeted lease):
   * supports `open` (strict `http:`/`https:` scheme guard), `back`, `forward`, and `reload`.
   * When `leaseId` is provided, focuses that lease's tab first and refreshes `lastUsedAt`;
   * otherwise operates on the profile's currently active tab.
   */
  public async navigateProfile(params: BrowserNavigateParams): Promise<BrowserNavigateResult> {
    const profileKey = sanitizeSessionToken(params.profileId);
    let safeUrl: string | undefined;

    switch (params.action) {
      case "open": {
        if (!params.url) {
          throw new Error("browser.navigate open requires `url`");
        }
        safeUrl = assertSafeBrowserUrl("navigate url", params.url);
        break;
      }
      case "back":
      case "forward":
      case "reload":
        break;
      default: {
        const _exhaustive: never = params.action;
        throw new Error(`Unsupported browser.navigate action: ${String(_exhaustive)}`);
      }
    }

    let lease: InternalLease | undefined;
    if (params.leaseId) {
      lease = this.leases.get(params.leaseId);
      if (!lease) {
        throw new Error(`Unknown or released browser tab lease: ${params.leaseId}`);
      }
      if (lease.profileId !== profileKey) {
        throw new Error(
          `Browser tab lease ${params.leaseId} does not belong to profile ${profileKey}`,
        );
      }
      if (safeUrl && lease.allowedDomains.length > 0) {
        assertAllowedDomain(safeUrl, lease.allowedDomains);
      }
    }

    const args =
      params.action === "open" ? ["open", "--", safeUrl!] : [params.action];
    const lockKey = lease?.ephemeral ? lease.leaseId : profileKey;

    return this.withProfileLock(lockKey, async () => {
      if (lease) {
        if (!this.leases.has(lease.leaseId)) {
          throw new Error(`Unknown or released browser tab lease: ${lease.leaseId}`);
        }
        lease.lastUsedAt = Date.now();
        await this.ensureLeaseTabFocused(lease);
        const preActionTabs =
          lease.allowedDomains.length > 0 ? await this.tryListRawTabsForLease(lease) : null;
        const { stdout } = await this.runForLease(lease, args);
        if (safeUrl) {
          lease.url = safeUrl;
        }
        if (lease.allowedDomains.length > 0) {
          await this.enforcePostActionDomainContainment(lease, preActionTabs);
        }

        let resolvedUrl: string | undefined = safeUrl ?? lease.url;
        if (params.action !== "open") {
          const urlRes = await this.runForLease(lease, ["get", "url"]).catch(() => null);
          const rawUrl = urlRes?.stdout.trim();
          if (rawUrl && looksLikeBrowserUrl(rawUrl)) {
            lease.url = rawUrl;
            resolvedUrl = rawUrl;
          }
        } else if (lease.url) {
          resolvedUrl = lease.url;
        }

        return {
          profileId: profileKey,
          action: params.action,
          ...(resolvedUrl ? { url: redactBrowserUrl(resolvedUrl) } : {}),
          output: redactBrowserText(stdout),
        };
      }

      const profileDir = join(this.profilesDir, profileKey);
      mkdirSync(profileDir, { recursive: true });
      this.activeTabBySession.delete(this.getSessionName(profileKey));
      const { stdout } = await this.runForProfile(profileKey, profileDir, args);
      let resolvedUrl: string | undefined = safeUrl;
      if (params.action !== "open") {
        const urlRes = await this.runForProfile(profileKey, profileDir, ["get", "url"]).catch(
          () => null,
        );
        const rawUrl = urlRes?.stdout.trim();
        if (rawUrl && looksLikeBrowserUrl(rawUrl)) {
          resolvedUrl = rawUrl;
        }
      }

      return {
        profileId: profileKey,
        action: params.action,
        ...(resolvedUrl ? { url: redactBrowserUrl(resolvedUrl) } : {}),
        output: redactBrowserText(stdout),
      };
    });
  }

  /**
   * Lightweight SSO health check on a persistent profile:
   * - When `params.leaseId` is provided and active on `profileId`, probes in-place on that
   *   exact lease's tab (focusing it, checking `get url`, optionally navigating if `checkUrl`
   *   differs, and NEVER closing the lease).
   * - Otherwise opens a temporary probe tab, focuses it strictly inside `withProfileLock`,
   *   inspects URL/selector, caches the result for `listProfiles()`, and releases the probe tab.
   */
  public async probeSsoHealth(params: BrowserSsoProbeParams): Promise<BrowserSsoHealth> {
    const profileKey = sanitizeSessionToken(params.profileId);
    const checkedAt = Date.now();

    let result: BrowserSsoHealth;
    try {
      const safeCheckUrl = assertSafeBrowserUrl("checkUrl", params.checkUrl);
      const existingLease = params.leaseId ? this.leases.get(params.leaseId) : undefined;

      if (existingLease && existingLease.profileId === profileKey) {
        const lockKey = existingLease.ephemeral ? existingLease.leaseId : profileKey;
        result = await this.withProfileLock(lockKey, async () => {
          if (!this.leases.has(existingLease.leaseId)) {
            throw new Error(`Unknown or released browser tab lease: ${existingLease.leaseId}`);
          }
          existingLease.lastUsedAt = Date.now();
          await this.ensureLeaseTabFocused(existingLease);

          const initialUrlRes = await this.runForLease(existingLease, ["get", "url"]);
          let rawUrl = initialUrlRes.stdout.trim();
          if (!rawUrl || !looksLikeBrowserUrl(rawUrl) || !urlsMatchForProbe(rawUrl, safeCheckUrl)) {
            if (existingLease.allowedDomains.length > 0) {
              assertAllowedDomain(safeCheckUrl, existingLease.allowedDomains);
            }
            await this.runForLease(existingLease, ["open", "--", safeCheckUrl]);
            const afterOpenRes = await this.runForLease(existingLease, ["get", "url"]);
            rawUrl = afterOpenRes.stdout.trim();
          }

          if (rawUrl && looksLikeBrowserUrl(rawUrl)) {
            existingLease.url = rawUrl;
          }

          return this.evaluateSsoProbe(profileKey, rawUrl, checkedAt, params, (safeSelector) =>
            this.runForLease(existingLease, ["get", "text", safeSelector]),
          );
        });
      } else {
        const lease = await this.acquireTabLease({
          profileId: profileKey,
          sessionId: `sso_probe_${checkedAt}`,
          initialUrl: safeCheckUrl,
          allowedDomains: [],
        });
        const internalLease = this.leases.get(lease.leaseId);

        try {
          const profileDir = join(this.profilesDir, profileKey);
          const sessionName = this.getSessionName(profileKey);
          result = await this.withProfileLock(profileKey, async () => {
            if (internalLease) {
              this.activeTabBySession.delete(sessionName);
              await this.runForProfile(profileKey, profileDir, ["tab", internalLease.label]);
              this.activeTabBySession.set(sessionName, internalLease.label);
            }
            const urlRes = await this.runForProfile(profileKey, profileDir, ["get", "url"]);
            const rawUrl = urlRes.stdout.trim();
            return this.evaluateSsoProbe(profileKey, rawUrl, checkedAt, params, (safeSelector) =>
              this.runForProfile(profileKey, profileDir, ["get", "text", safeSelector]),
            );
          });
        } finally {
          await this.releaseTabLease(lease.leaseId, false);
        }
      }
    } catch (err) {
      result = {
        profileId: profileKey,
        status: "error",
        checkedAt,
        detail: redactBrowserText(err instanceof Error ? err.message : String(err)),
      };
    }

    this.lastSsoHealth.set(profileKey, result);
    return result;
  }

  /**
   * Starts a live per-viewer `agent-browser stream` bridge for a profile using `pacing=ack`.
   * Supports up to `MAX_VIEWERS_PER_PROFILE` (8) concurrent independent viewers per profile.
   * STRICT:
   * - Does NOT auto-ack frames! Caller MUST call `forwardStreamAck(profileId, seq, viewerId?)`
   *   only after the remote browser `<canvas>` has drawn frame `seq` (`AGENTS.md` §4.6).
   * - Strictly allowlists safe upstream events (`frame`, `frame_clear`, `status`, `tabs`, `url`,
   *   `pointer`) and DROPS `command`/`result`/`clipboard`/`console`/`page_error`/unknown frames.
   */
  public async startStream(opts: BrowserStreamStartOptions): Promise<BrowserStreamStartResult>;
  public async startStream(
    profileId: string,
    opts?: Omit<BrowserStreamStartOptions, "profileId">,
  ): Promise<BrowserStreamStartResult>;
  public async startStream(
    profileIdOrOpts: string | BrowserStreamStartOptions,
    maybeOpts?: Omit<BrowserStreamStartOptions, "profileId">,
  ): Promise<BrowserStreamStartResult> {
    const opts: BrowserStreamStartOptions =
      typeof profileIdOrOpts === "string"
        ? { profileId: profileIdOrOpts, ...(maybeOpts ?? {}) }
        : profileIdOrOpts;

    const profileKey = sanitizeSessionToken(opts.profileId);
    const viewerId = normalizeViewerId(opts.viewerId);
    const viewerKey = makeStreamKey(profileKey, viewerId);
    const maxFps = Math.max(1, Math.min(30, opts.maxFps ?? 15));

    const existingSameViewer = this.streams.get(viewerKey);
    if (
      !existingSameViewer &&
      this.getProfileStreams(profileKey).length >= MAX_VIEWERS_PER_PROFILE
    ) {
      throw new Error(
        `Browser stream viewer limit (${MAX_VIEWERS_PER_PROFILE}) reached for profile "${profileKey}"`,
      );
    }

    if (existingSameViewer) {
      this.closeViewerEntry(existingSameViewer, "replaced");
    }

    const profileDir = join(this.profilesDir, profileKey);
    mkdirSync(profileDir, { recursive: true });

    // Hold streamInitLocks across port resolution, `this.streams.set(...)`, and immediate listener
    // attachment so a concurrent `stopStream` -> `disableUpstreamStream` can never disable the
    // upstream server out from under us AND immediate server frames never race (`AGENTS.md` §5).
    let opened = false;
    const { streamPort, wsUrl, ws, active, openPromise } = await this.withKeyedLock(
      this.streamInitLocks,
      profileKey,
      async () => {
        const port = await this.ensureUpstreamStreamPortLocked(profileKey, profileDir);

        // Re-check viewer cap after async port resolution in case concurrent connects raced
        const racingExisting = this.streams.get(viewerKey);
        if (racingExisting) {
          this.closeViewerEntry(racingExisting, "replaced");
        }
        if (this.getProfileStreams(profileKey).length >= MAX_VIEWERS_PER_PROFILE) {
          throw new Error(
            `Browser stream viewer limit (${MAX_VIEWERS_PER_PROFILE}) reached for profile "${profileKey}"`,
          );
        }

        const url = `ws://127.0.0.1:${port}/?pacing=ack&maxFps=${maxFps}`;
        const socket = this.createStreamSocket(url);

        const entry: ActiveStream = {
          profileId: profileKey,
          viewerId,
          viewerKey,
          ws: socket,
          streamPort: port,
          maxFps,
          framesForwarded: 0,
          acksForwarded: 0,
          closeNotified: false,
          onFrame: opts.onFrame,
          onEvent: opts.onEvent,
          onClose: opts.onClose,
        };

        // Register stream and attach listeners BEFORE awaiting open so immediate frame 1,
        // initial status/tabs events, and synchronous acks never race (`AGENTS.md` §5).
        this.streams.set(viewerKey, entry);

        socket.on("message", (raw) => {
          this.handleIncomingStreamMessage(entry, raw);
        });

        socket.on("error", (err) => {
          if (!opened) return;
          const detail = err instanceof Error ? err.message : String(err);
          this.handleStreamClosed(entry, `stream_error: ${redactBrowserText(detail)}`);
        });

        socket.on("close", (code, reasonBuf) => {
          if (!opened) {
            if (this.streams.get(viewerKey) === entry) {
              this.streams.delete(viewerKey);
            }
            return;
          }
          const rawReason = reasonBuf?.length ? reasonBuf.toString("utf-8") : undefined;
          const reason =
            entry.closeReason ??
            (rawReason || (typeof code === "number" && code !== 1000 ? `closed_${code}` : "closed"));
          this.handleStreamClosed(entry, reason);
        });

        const pendingOpen = new Promise<void>((resolveOpen, rejectOpen) => {
          let settled = false;
          const finish = (err?: Error) => {
            if (settled) return;
            settled = true;
            clearTimeout(timer);
            socket.off("open", onOpen);
            socket.off("error", onOpenError);
            socket.off("close", onOpenClose);
            if (err) rejectOpen(err);
            else resolveOpen();
          };
          const timer = setTimeout(
            () => finish(new Error(`Timeout connecting to ${url}`)),
            8000,
          );
          const onOpen = () => {
            opened = true;
            entry.onEvent?.({
              type: "stream_ready",
              profileId: profileKey,
              viewerId,
              streamPort: port,
            });
            finish();
          };
          const onOpenError = (err: Error) => finish(err);
          const onOpenClose = () =>
            finish(new Error(`Stream socket closed before opening (${url})`));

          socket.once("open", onOpen);
          socket.once("error", onOpenError);
          socket.once("close", onOpenClose);
        });
        // Prevent unhandled rejection if caller fails before awaiting `openPromise`
        pendingOpen.catch(() => undefined);

        return { streamPort: port, wsUrl: url, ws: socket, active: entry, openPromise: pendingOpen };
      },
    );

    void wsUrl;
    try {
      await openPromise;
    } catch (err) {
      if (this.streams.get(viewerKey) === active) {
        this.streams.delete(viewerKey);
      }
      active.closeNotified = true;
      try {
        ws.close();
      } catch {
        // ignore close failure on aborted socket
      }
      throw err;
    }

    return { profileId: profileKey, viewerId, streamPort, maxFps };
  }

  /**
   * Forwards a REAL end-to-end `ack` generated by the remote Web `<canvas>` after painting frame `seq`.
   * Strictly targets the viewer's own upstream stream WS and NEVER fabricates synthetic acks.
   */
  public forwardStreamAck(profileId: string, seq: number, viewerId?: string): boolean {
    const profileKey = sanitizeSessionToken(profileId);
    const viewerKey = makeStreamKey(profileKey, normalizeViewerId(viewerId));
    const active = this.streams.get(viewerKey);
    if (!active || active.ws.readyState !== WebSocket.OPEN) return false;
    active.ws.send(JSON.stringify({ type: "ack", seq }));
    active.acksForwarded += 1;
    return true;
  }

  /**
   * Routes interactive mouse/keyboard/touch events over the viewer's stream WS, and routes
   * `insert_text` with ZERO OS `argv` secret exposure:
   * - Single-line text without control chars (`<= 256` UTF-16 units) when viewer WS is open:
   *   code-point chunked `{ type: "input_keyboard", eventType: "char", text: cp }` over WS
   *   (each code point is 1–2 UTF-16 code units, safely under Chromium's `UChar[4]` cap, with
   *   0 subprocess spawns and 0 `command` WS broadcasts).
   * - Multi-line / long paste / control chars / no open WS:
   *   piped via `stdin` to `agent-browser batch --json --omit-command`.
   * - Any error during `insert_text` is scrubbed to `"Browser text input failed"`.
   */
  public async forwardStreamInput(
    profileId: string,
    event: BrowserInputEvent,
    viewerId?: string,
  ): Promise<boolean> {
    const profileKey = sanitizeSessionToken(profileId);
    const viewerKey = makeStreamKey(profileKey, normalizeViewerId(viewerId));

    if (event.type === "insert_text") {
      if (event.text.length === 0) {
        return true;
      }
      return this.enqueueInsertText(profileKey, async () => {
        try {
          const active = this.streams.get(viewerKey);
          const canUseWsChar =
            event.text.length <= MAX_WS_CHAR_INSERT_LENGTH &&
            !INSERT_TEXT_CONTROL_CHAR_RE.test(event.text) &&
            Boolean(active && active.ws.readyState === WebSocket.OPEN);

          if (canUseWsChar && active) {
            for (const cp of Array.from(event.text)) {
              active.ws.send(
                JSON.stringify({
                  type: "input_keyboard",
                  eventType: "char",
                  text: cp,
                }),
              );
            }
            return true;
          }

          const profileDir = join(this.profilesDir, profileKey);
          const stdinPayload = JSON.stringify([["keyboard", "inserttext", "--", event.text]]);
          const { stdout } = await this.runForProfile(
            profileKey,
            profileDir,
            ["batch", "--json", "--omit-command"],
            undefined,
            { stdin: stdinPayload },
          );
          if (this.hasBatchFailure(stdout)) {
            throw new Error("Browser text input failed");
          }
          return true;
        } catch {
          throw new Error("Browser text input failed");
        }
      });
    }

    const active = this.streams.get(viewerKey);
    if (!active || active.ws.readyState !== WebSocket.OPEN) return false;

    switch (event.type) {
      case "input_mouse": {
        active.ws.send(
          JSON.stringify({
            type: "input_mouse",
            eventType: event.eventType,
            x: event.x,
            y: event.y,
            ...(event.button !== undefined ? { button: event.button } : {}),
            ...(event.buttons !== undefined ? { buttons: event.buttons } : {}),
            ...(event.clickCount !== undefined ? { clickCount: event.clickCount } : {}),
            ...(event.deltaX !== undefined ? { deltaX: event.deltaX } : {}),
            ...(event.deltaY !== undefined ? { deltaY: event.deltaY } : {}),
            ...(event.modifiers !== undefined ? { modifiers: event.modifiers } : {}),
          }),
        );
        return true;
      }
      case "input_keyboard": {
        active.ws.send(
          JSON.stringify({
            type: "input_keyboard",
            eventType: event.eventType,
            ...(event.key !== undefined ? { key: event.key } : {}),
            ...(event.code !== undefined ? { code: event.code } : {}),
            ...(event.text !== undefined ? { text: event.text } : {}),
            ...(event.windowsVirtualKeyCode !== undefined
              ? { windowsVirtualKeyCode: event.windowsVirtualKeyCode }
              : {}),
            ...(event.modifiers !== undefined ? { modifiers: event.modifiers } : {}),
            ...(event.commands !== undefined ? { commands: event.commands } : {}),
          }),
        );
        return true;
      }
      case "input_touch": {
        active.ws.send(
          JSON.stringify({
            type: "input_touch",
            eventType: event.eventType,
            touchPoints: event.touchPoints.map((pt) => ({ x: pt.x, y: pt.y })),
            ...(event.modifiers !== undefined ? { modifiers: event.modifiers } : {}),
          }),
        );
        return true;
      }
      default: {
        const _exhaustive: never = event;
        void _exhaustive;
        return false;
      }
    }
  }

  /**
   * Stops either a single viewer stream (`viewerId` provided) or all viewers for `profileId`
   * (`viewerId` omitted). Disables the upstream `agent-browser` stream server only when the
   * last viewer for `profileId` disconnects.
   */
  public async stopStream(profileId: string, viewerId?: string): Promise<void> {
    const profileKey = sanitizeSessionToken(profileId);

    if (viewerId !== undefined) {
      const viewerKey = makeStreamKey(profileKey, normalizeViewerId(viewerId));
      const active = this.streams.get(viewerKey);
      if (!active) return;
      this.closeViewerEntry(active, "stopped");
      if (!this.hasActiveStream(profileKey)) {
        await this.disableUpstreamStream(profileKey);
      }
      return;
    }

    const viewers = this.getProfileStreams(profileKey);
    if (viewers.length === 0) return;
    for (const active of viewers) {
      this.closeViewerEntry(active, "stopped");
    }
    await this.disableUpstreamStream(profileKey);
  }

  public async dispose(): Promise<void> {
    this.stopIdleReaper();
    for (const sessionId of [...this.activeSessionAborts.keys()]) {
      this.abortSessionActions(sessionId);
    }
    const streamProfileIds = [...new Set([...this.streams.values()].map((s) => s.profileId))];
    for (const profileId of streamProfileIds) {
      await this.stopStream(profileId);
    }
    const profileIds = [...new Set([...this.profileLeases.keys(), ...this.touchedProfiles])];
    const attachLeasesByProfile = new Map<string, InternalLease[]>();
    for (const lease of this.leases.values()) {
      if (!lease.ephemeral && lease.launchMode === "attach") {
        const list = attachLeasesByProfile.get(lease.profileId) ?? [];
        list.push(lease);
        attachLeasesByProfile.set(lease.profileId, list);
      }
    }
    const profileModeSnapshot = new Map(this.profileModes);
    const ephemeralLeases = [...this.leases.values()].filter((l) => l.ephemeral);
    for (const lease of this.leases.values()) {
      this.cleanupLeaseDownloads(lease);
    }
    for (const transferId of [...this.downloadTransfers.keys()]) {
      this.cleanupDownloadTransfer(transferId);
    }
    this.leases.clear();
    this.deadLeases.clear();
    this.pausedLeases.clear();
    this.leaseTrajectories.clear();
    this.profileLeases.clear();
    this.touchedProfiles.clear();
    this.activeTabBySession.clear();
    this.sessionCdpUrls.clear();
    this.cdpPool.dispose();
    for (const profileId of profileIds) {
      const profileDir = join(this.profilesDir, profileId);
      const mode = profileModeSnapshot.get(profileId)?.launchMode ?? "headless";
      if (mode === "attach") {
        // CRITICAL SAFETY INVARIANT: NEVER close user's attached Chrome on dispose();
        // close ONLY tabs owned by leases created by this BrowserBridge.
        const owned = attachLeasesByProfile.get(profileId) ?? [];
        for (const lease of owned) {
          await this.runForProfile(profileId, profileDir, ["tab", "close", lease.label]).catch(
            () => undefined,
          );
        }
        continue;
      }
      await this.runForProfile(profileId, profileDir, ["close"]).catch(() => undefined);
    }
    this.profileModes.clear();
    for (const eph of ephemeralLeases) {
      await this.runForEphemeral(
        eph.sessionName,
        eph.allowedDomains,
        ["close"],
        undefined,
        { launchMode: eph.launchMode, inputMode: eph.inputMode },
      ).catch(() => undefined);
    }
  }

  private getProfileStreams(profileKey: string): ActiveStream[] {
    const list: ActiveStream[] = [];
    for (const stream of this.streams.values()) {
      if (stream.profileId === profileKey) {
        list.push(stream);
      }
    }
    return list;
  }

  private findProfileLeaseByTarget(profileKey: string, target: string): InternalLease | undefined {
    for (const lease of this.leases.values()) {
      if (lease.ephemeral || lease.profileId !== profileKey) continue;
      if (
        lease.leaseId === target ||
        lease.label === target ||
        (lease.targetId !== undefined && lease.targetId === target)
      ) {
        return lease;
      }
    }
    return undefined;
  }

  private enrichRawTabs(profileKey: string, rawTabs: RawAgentBrowserTab[]): BrowserTabInfo[] {
    const profileLeases = [...this.leases.values()].filter(
      (l) => !l.ephemeral && l.profileId === profileKey,
    );

    return rawTabs.map((raw, idx) => {
      const matched = profileLeases.find(
        (l) =>
          (raw.label && l.label === raw.label) ||
          (raw.targetId && l.targetId && l.targetId === raw.targetId),
      );
      return {
        tabId: raw.tabId || raw.targetId || `tab_${idx}`,
        ...(raw.targetId ? { targetId: raw.targetId } : {}),
        label: raw.label ?? null,
        ...(raw.title !== undefined ? { title: redactBrowserText(raw.title) } : {}),
        url: redactBrowserUrl(raw.url ?? "about:blank"),
        active: Boolean(raw.active),
        leaseId: matched?.leaseId ?? null,
        sessionId: matched?.sessionId ?? null,
        owner: matched ? matched.owner : "unmanaged",
        paused: matched ? this.pausedLeases.has(matched.leaseId) : false,
      };
    });
  }

  private async evaluateSsoProbe(
    profileKey: string,
    rawUrl: string,
    checkedAt: number,
    params: BrowserSsoProbeParams,
    readSelectorText: (safeSelector: string) => Promise<{ stdout: string; stderr: string }>,
  ): Promise<BrowserSsoHealth> {
    const currentUrl = redactBrowserUrl(rawUrl);
    const lowerUrl = rawUrl.toLowerCase();
    const pattern = params.loginUrlPattern.toLowerCase();

    if (pattern && lowerUrl.includes(pattern)) {
      return {
        profileId: profileKey,
        status: "expired",
        currentUrl,
        checkedAt,
        detail: `Redirected to login URL matching "${params.loginUrlPattern}". Takeover required.`,
      };
    }

    if (params.expectedSelector) {
      const safeSelector = assertNonFlagArg("expectedSelector", params.expectedSelector);
      const textRes = await readSelectorText(safeSelector).catch(() => null);
      if (!textRes || !textRes.stdout.trim()) {
        return {
          profileId: profileKey,
          status: "expired",
          currentUrl,
          checkedAt,
          detail: `Expected authenticated selector "${params.expectedSelector}" not present.`,
        };
      }
    }

    return {
      profileId: profileKey,
      status: "healthy",
      currentUrl,
      checkedAt,
    };
  }

  private handleIncomingStreamMessage(active: ActiveStream, raw: WebSocket.RawData): void {
    let parsed: unknown;
    try {
      parsed = JSON.parse(raw.toString("utf-8")) as unknown;
    } catch {
      return;
    }
    if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) return;
    const msg = parsed as Record<string, unknown>;
    const type = typeof msg.type === "string" ? msg.type : "";

    // STRICT ALLOWLIST: ONLY forward safe visual/navigation events.
    // NEVER forward `command`, `result`, `clipboard`, `console`, `page_error`, or unknown types
    // because `agent-browser` broadcasts them (including secret text) to ALL stream clients!
    switch (type) {
      case "frame": {
        if (
          typeof msg.seq !== "number" ||
          !Number.isInteger(msg.seq) ||
          msg.seq < 0 ||
          typeof msg.data !== "string" ||
          msg.data.length === 0
        ) {
          return;
        }
        const meta =
          msg.metadata && typeof msg.metadata === "object"
            ? (msg.metadata as Record<string, unknown>)
            : undefined;
        const deviceWidth =
          typeof meta?.deviceWidth === "number" &&
          Number.isFinite(meta.deviceWidth) &&
          meta.deviceWidth > 0
            ? meta.deviceWidth
            : 1280;
        const deviceHeight =
          typeof meta?.deviceHeight === "number" &&
          Number.isFinite(meta.deviceHeight) &&
          meta.deviceHeight > 0
            ? meta.deviceHeight
            : 720;
        const rawCaptureTs =
          typeof meta?.timestamp === "number"
            ? meta.timestamp
            : typeof meta?.captureTimestampMs === "number"
              ? meta.captureTimestampMs
              : typeof msg.captureTimestampMs === "number"
                ? msg.captureTimestampMs
                : undefined;
        const captureTimestampMs =
          rawCaptureTs !== undefined && Number.isFinite(rawCaptureTs) && rawCaptureTs > 0
            ? rawCaptureTs < 1e11
              ? Math.trunc(rawCaptureTs * 1000)
              : Math.trunc(rawCaptureTs)
            : undefined;

        const frame: BrowserStreamFrame = {
          type: "frame",
          profileId: active.profileId,
          viewerId: active.viewerId,
          seq: msg.seq,
          data: msg.data,
          mimeType: "image/jpeg",
          ...(captureTimestampMs !== undefined ? { captureTimestampMs } : {}),
          metadata: {
            deviceWidth,
            deviceHeight,
            ...(typeof meta?.offsetTop === "number" && Number.isFinite(meta.offsetTop)
              ? { offsetTop: meta.offsetTop }
              : {}),
            ...(typeof meta?.pageScaleFactor === "number" &&
            Number.isFinite(meta.pageScaleFactor) &&
            meta.pageScaleFactor > 0
              ? { pageScaleFactor: meta.pageScaleFactor }
              : {}),
            ...(typeof meta?.scrollOffsetX === "number" && Number.isFinite(meta.scrollOffsetX)
              ? { scrollOffsetX: meta.scrollOffsetX }
              : {}),
            ...(typeof meta?.scrollOffsetY === "number" && Number.isFinite(meta.scrollOffsetY)
              ? { scrollOffsetY: meta.scrollOffsetY }
              : {}),
            timestampMs: Date.now(),
            ...(captureTimestampMs !== undefined ? { captureTimestampMs } : {}),
          },
        };
        active.framesForwarded += 1;
        active.onFrame?.(frame);
        active.onEvent?.(frame);
        return;
      }

      case "frame_clear": {
        active.onEvent?.({
          type: "frame_clear",
          profileId: active.profileId,
          viewerId: active.viewerId,
        });
        return;
      }

      case "status": {
        active.onEvent?.({
          type: "status",
          profileId: active.profileId,
          viewerId: active.viewerId,
          connected: Boolean(msg.connected),
          screencasting: Boolean(msg.screencasting),
          ...(typeof msg.recording === "boolean" ? { recording: msg.recording } : {}),
          ...(typeof msg.viewportWidth === "number" &&
          Number.isFinite(msg.viewportWidth) &&
          msg.viewportWidth >= 0
            ? { viewportWidth: Math.trunc(msg.viewportWidth) }
            : {}),
          ...(typeof msg.viewportHeight === "number" &&
          Number.isFinite(msg.viewportHeight) &&
          msg.viewportHeight >= 0
            ? { viewportHeight: Math.trunc(msg.viewportHeight) }
            : {}),
          ...(typeof msg.engine === "string" && msg.engine.length > 0
            ? { engine: msg.engine }
            : {}),
        });
        return;
      }

      case "tabs": {
        const rawTabs = Array.isArray(msg.tabs)
          ? msg.tabs.filter((t): t is RawAgentBrowserTab => Boolean(t && typeof t === "object"))
          : [];
        this.syncActiveTabFromRawTabs(active.profileId, rawTabs);
        const enrichedTabs: BrowserStreamTabInfo[] = this.enrichRawTabs(
          active.profileId,
          rawTabs,
        );
        const ts =
          typeof msg.timestamp === "number" &&
          Number.isFinite(msg.timestamp) &&
          msg.timestamp > 0
            ? Math.trunc(msg.timestamp)
            : undefined;
        active.onEvent?.({
          type: "tabs",
          profileId: active.profileId,
          viewerId: active.viewerId,
          tabs: enrichedTabs,
          ...(ts !== undefined ? { timestamp: ts } : {}),
        });
        return;
      }

      case "url": {
        if (typeof msg.url !== "string") return;
        const ts =
          typeof msg.timestamp === "number" &&
          Number.isFinite(msg.timestamp) &&
          msg.timestamp > 0
            ? Math.trunc(msg.timestamp)
            : undefined;
        active.onEvent?.({
          type: "url",
          profileId: active.profileId,
          viewerId: active.viewerId,
          url: redactBrowserUrl(msg.url),
          ...(ts !== undefined ? { timestamp: ts } : {}),
        });
        return;
      }

      case "pointer": {
        if (
          typeof msg.x !== "number" ||
          !Number.isFinite(msg.x) ||
          typeof msg.y !== "number" ||
          !Number.isFinite(msg.y)
        ) {
          return;
        }
        const action =
          typeof msg.action === "string" && ALLOWED_POINTER_ACTIONS.has(msg.action)
            ? (msg.action as "move" | "click" | "dblclick" | "hover" | "scroll" | "down" | "up")
            : undefined;
        const label = typeof msg.label === "string" ? redactBrowserText(msg.label) : undefined;
        const ts =
          typeof msg.timestamp === "number" &&
          Number.isFinite(msg.timestamp) &&
          msg.timestamp > 0
            ? Math.trunc(msg.timestamp)
            : undefined;
        active.onEvent?.({
          type: "pointer",
          profileId: active.profileId,
          viewerId: active.viewerId,
          x: msg.x,
          y: msg.y,
          ...(action !== undefined ? { action } : {}),
          ...(label !== undefined ? { label } : {}),
          ...(ts !== undefined ? { timestamp: ts } : {}),
        });
        return;
      }

      default:
        return;
    }
  }

  private handleStreamClosed(active: ActiveStream, reason: string): void {
    if (this.streams.get(active.viewerKey) === active) {
      this.streams.delete(active.viewerKey);
    }
    if (active.closeNotified) return;
    active.closeNotified = true;
    active.onEvent?.({
      type: "stream_closed",
      profileId: active.profileId,
      viewerId: active.viewerId,
      reason,
    });
    active.onClose?.(reason);
  }

  private closeViewerEntry(active: ActiveStream, reason: string): void {
    active.closeReason = reason;
    this.handleStreamClosed(active, reason);
    try {
      active.ws.close();
    } catch {
      // ignore socket close race
    }
  }

  private async ensureUpstreamStreamPortLocked(profileKey: string, profileDir: string): Promise<number> {
    let status = await this.getStreamStatus(profileKey, profileDir);
    if (!status.enabled || !status.port) {
      await this.runForProfile(profileKey, profileDir, ["stream", "enable"]);
      status = await this.getStreamStatus(profileKey, profileDir);
    }
    if (!status.port) {
      throw new Error(`agent-browser stream failed to report port for profile ${profileKey}`);
    }
    return status.port;
  }

  private async disableUpstreamStream(profileKey: string): Promise<void> {
    await this.withKeyedLock(this.streamInitLocks, profileKey, async () => {
      if (this.hasActiveStream(profileKey)) return;
      const profileDir = join(this.profilesDir, profileKey);
      await this.runForProfile(profileKey, profileDir, ["stream", "disable"]).catch(() => undefined);
    });
  }

  private hasBatchFailure(stdout: string): boolean {
    const parsed = tryParseJson(stdout);
    if (!parsed) return false;
    if (Array.isArray(parsed)) {
      return parsed.some(
        (entry) =>
          Boolean(entry && typeof entry === "object" && (entry as { success?: unknown }).success === false),
      );
    }
    if (typeof parsed === "object") {
      const obj = parsed as { success?: unknown; data?: unknown };
      if (obj.success === false) return true;
      if (Array.isArray(obj.data)) {
        return obj.data.some(
          (entry) =>
            Boolean(entry && typeof entry === "object" && (entry as { success?: unknown }).success === false),
        );
      }
    }
    return false;
  }

  private async enqueueInsertText<T>(profileKey: string, fn: () => Promise<T>): Promise<T> {
    return this.withKeyedLock(this.insertTextQueues, profileKey, fn);
  }

  private async withKeyedLock<T>(
    lockMap: Map<string, Promise<void>>,
    key: string,
    fn: () => Promise<T>,
  ): Promise<T> {
    const prev = lockMap.get(key) ?? Promise.resolve();
    let release!: () => void;
    const next = new Promise<void>((r) => {
      release = r;
    });
    const tail = prev.then(() => next);
    lockMap.set(key, tail);
    await prev;
    try {
      return await fn();
    } finally {
      release();
      if (lockMap.get(key) === tail) {
        lockMap.delete(key);
      }
    }
  }

  private toPublicLease(lease: InternalLease): BrowserTabLease {
    const pauseInfo = this.pausedLeases.get(lease.leaseId);
    return {
      leaseId: lease.leaseId,
      profileId: lease.profileId,
      sessionId: lease.sessionId,
      tabIndex: lease.tabIndex,
      ...(lease.url !== undefined ? { url: lease.url } : {}),
      createdAt: lease.createdAt,
      ...(lease.targetId !== undefined ? { targetId: lease.targetId } : {}),
      lastUsedAt: lease.lastUsedAt,
      owner: lease.owner,
      paused: Boolean(pauseInfo),
      ...(pauseInfo?.takeoverId ? { takeoverId: pauseInfo.takeoverId } : {}),
      launchMode: lease.launchMode,
      inputMode: lease.inputMode,
      ...(lease.challenge ? { challenge: lease.challenge } : {}),
    };
  }

  private async runAgentBrowserProcess(
    args: string[],
    extraEnv?: NodeJS.ProcessEnv,
    runOpts?: BrowserCliRunOptions,
  ): Promise<{ stdout: string; stderr: string }> {
    if (runOpts?.signal?.aborted) {
      throw makeAbortError(runOpts.signal.reason);
    }

    const bin = this.binaryPath ?? this.refreshBinaryPath();
    if (!bin) {
      throw new Error(
        "agent-browser binary not found. Install agent-browser@0.45.1 or run `nous doctor`.",
      );
    }

    // Unwrap Windows npm/pnpm .cmd shims and direct .js entrypoints into `node <script>`
    // with `shell: false` so URLs with `&` never pass through cmd.exe and Windows never hits ENOEXEC.
    const resolved = unwrapWindowsCommandShim(bin, { rejectUnwrappedBatch: true });

    const sanitizedEnv = sanitizeSubprocessEnv(process.env, {
      ...resolved.extraEnv,
      AGENT_BROWSER_NO_VERSION_CHECK: "1",
      AGENT_BROWSER_CONTENT_BOUNDARIES: "1",
      AGENT_BROWSER_MAX_OUTPUT: "24000",
      AGENT_BROWSER_FLOWS_DIR: join(this.profilesDir, ".flows"),
      ...extraEnv,
    });
    if (!(extraEnv && "AGENT_BROWSER_ALLOWED_DOMAINS" in extraEnv)) {
      // Never leak an ambient AGENT_BROWSER_ALLOWED_DOMAINS into `--profile` launches
      delete sanitizedEnv.AGENT_BROWSER_ALLOWED_DOMAINS;
    }

    const timeoutMs = runOpts?.timeoutMs ?? DEFAULT_CLI_TIMEOUT_MS;
    const hasStdin = runOpts?.stdin !== undefined;
    const child = spawn(resolved.command, [...resolved.argsPrefix, ...args], {
      shell: false,
      windowsHide: true,
      stdio: [hasStdin ? "pipe" : "ignore", "pipe", "pipe"],
      env: sanitizedEnv,
      detached: process.platform !== "win32",
    });

    if (hasStdin && child.stdin) {
      child.stdin.on("error", () => {
        // Ignore EPIPE if child exits before consuming stdin
      });
      child.stdin.end(runOpts.stdin, "utf-8");
    }

    let stdout = "";
    let stderr = "";
    let stdoutBytes = 0;
    let stderrBytes = 0;
    const stdoutDecoder = new StringDecoder("utf8");
    const stderrDecoder = new StringDecoder("utf8");
    let timedOut = false;
    let aborted = false;
    let killPromise: Promise<void> | null = null;

    const triggerKill = () => {
      if (!killPromise && child.pid) {
        killPromise = killProcessTree(child.pid, 500);
      }
    };

    const append = (chunk: Buffer, kind: "stdout" | "stderr") => {
      if (kind === "stdout") {
        if (stdoutBytes < MAX_CLI_OUTPUT_BYTES) {
          const remaining = MAX_CLI_OUTPUT_BYTES - stdoutBytes;
          stdout += stdoutDecoder.write(chunk.subarray(0, remaining));
          stdoutBytes += Math.min(chunk.byteLength, remaining);
        }
      } else if (stderrBytes < MAX_CLI_OUTPUT_BYTES) {
        const remaining = MAX_CLI_OUTPUT_BYTES - stderrBytes;
        stderr += stderrDecoder.write(chunk.subarray(0, remaining));
        stderrBytes += Math.min(chunk.byteLength, remaining);
      }
    };

    child.stdout?.on("data", (chunk: Buffer) => append(chunk, "stdout"));
    child.stderr?.on("data", (chunk: Buffer) => append(chunk, "stderr"));

    const onAbort = () => {
      aborted = true;
      triggerKill();
    };
    runOpts?.signal?.addEventListener("abort", onAbort, { once: true });
    if (runOpts?.signal?.aborted) {
      onAbort();
    }

    const timer = setTimeout(() => {
      timedOut = true;
      triggerKill();
    }, timeoutMs);

    try {
      const { exitCode } = await new Promise<{ exitCode: number | null; signal: NodeJS.Signals | null }>(
        (resolveClose, rejectClose) => {
          child.once("error", rejectClose);
          child.once("close", (code, sig) => resolveClose({ exitCode: code, signal: sig }));
        },
      );

      stdout += stdoutDecoder.end();
      stderr += stderrDecoder.end();

      if (killPromise) {
        await killPromise;
      }

      if (aborted) {
        throw makeAbortError(runOpts?.signal?.reason);
      }
      if (timedOut) {
        throw new Error(`agent-browser command timed out after ${timeoutMs}ms`);
      }
      if (exitCode !== 0) {
        const detail = stderr.trim() || stdout.trim() || `exit code ${String(exitCode)}`;
        throw new Error(`agent-browser failed (${String(exitCode)}): ${detail}`);
      }

      return { stdout: stdout.trim(), stderr: stderr.trim() };
    } finally {
      clearTimeout(timer);
      runOpts?.signal?.removeEventListener("abort", onAbort);
    }
  }

  private async probeDaemonState(
    profileKey: string,
    profileDir: string,
    runOpts?: BrowserCliRunOptions,
  ): Promise<"running" | "stopped" | "unknown"> {
    const sessionName = this.getSessionName(profileKey);
    try {
      const { stdout } = await this.runForProfile(
        profileKey,
        profileDir,
        ["get", "cdp-url", "--json"],
        undefined,
        runOpts,
      );
      const parsed = tryParseJson(stdout);
      if (!parsed || typeof parsed !== "object") {
        this.activeTabBySession.delete(sessionName);
        this.sessionCdpUrls.delete(sessionName);
        this.cdpPool.closeSession(sessionName, "daemon_unknown");
        return "unknown";
      }
      const obj = parsed as { success?: boolean; data?: { cdpUrl?: unknown } | null; cdpUrl?: unknown };
      if (obj.success === false) {
        this.activeTabBySession.delete(sessionName);
        this.sessionCdpUrls.delete(sessionName);
        this.cdpPool.closeSession(sessionName, "daemon_stopped");
        return "stopped";
      }
      const cdpUrl = obj.data?.cdpUrl ?? obj.cdpUrl;
      const alive = typeof cdpUrl === "string" && cdpUrl.length > 0;
      if (!alive) {
        this.activeTabBySession.delete(sessionName);
        this.sessionCdpUrls.delete(sessionName);
        this.cdpPool.closeSession(sessionName, "daemon_stopped");
        return "stopped";
      }
      this.sessionCdpUrls.set(sessionName, cdpUrl);
      return "running";
    } catch {
      this.activeTabBySession.delete(sessionName);
      this.sessionCdpUrls.delete(sessionName);
      this.cdpPool.closeSession(sessionName, "daemon_stopped");
      return "stopped";
    }
  }

  private async probeDaemonRunning(
    profileKey: string,
    profileDir: string,
    runOpts?: BrowserCliRunOptions,
  ): Promise<boolean> {
    return (await this.probeDaemonState(profileKey, profileDir, runOpts)) === "running";
  }

  private async resolveHotTabHandle(
    lease: InternalLease,
    opts: { signal?: AbortSignal; timeoutMs?: number } = {},
  ): Promise<{ conn: CdpBrowserConnection; sessionId: string; targetId: string }> {
    if (!this.cdpHotChannelEnabled) {
      throw new CdpFallbackError("CDP hot channel disabled");
    }
    if (lease.inSubframe) {
      throw new CdpFallbackError("Lease is currently targeting a subframe");
    }
    if (!lease.targetId) {
      throw new CdpFallbackError("Lease has no targetId for direct CDP attach");
    }

    let cdpUrl = this.sessionCdpUrls.get(lease.sessionName);
    if (!cdpUrl) {
      const { stdout } = await this.runForLease(lease, ["get", "cdp-url", "--json"], {
        signal: opts.signal,
        timeoutMs: Math.min(5_000, opts.timeoutMs ?? 5_000),
      }).catch((err) => {
        throw new CdpFallbackError(
          `Failed to query CDP URL: ${err instanceof Error ? err.message : String(err)}`,
        );
      });
      const parsed = tryParseJson(stdout);
      const obj =
        parsed && typeof parsed === "object"
          ? (parsed as { success?: boolean; data?: { cdpUrl?: unknown } | null; cdpUrl?: unknown })
          : null;
      const candidate = obj?.data?.cdpUrl ?? obj?.cdpUrl;
      if (typeof candidate !== "string" || !candidate.trim()) {
        throw new CdpFallbackError("Daemon did not return a CDP URL");
      }
      cdpUrl = candidate.trim();
      // Fail-closed loopback validation BEFORE caching or connecting!
      assertLoopbackCdpUrl(cdpUrl);
      this.sessionCdpUrls.set(lease.sessionName, cdpUrl);
    } else {
      assertLoopbackCdpUrl(cdpUrl);
    }

    const conn = await this.cdpPool.getOrConnect(lease.sessionName, cdpUrl, {
      signal: opts.signal,
    });
    const sessionId = await conn.attachTarget(lease.targetId, {
      signal: opts.signal,
      timeoutMs: opts.timeoutMs,
    });
    // Proactively isolate downloads for managed (non-attach) leases so regular clicks
    // triggering downloads never write into user ~/Downloads and can be captured by omit-target download.
    if (lease.launchMode !== "attach") {
      const downloadDir = this.ensureLeaseDownloadDir(lease);
      if (this.configuredDownloadPathByConn.get(conn) !== downloadDir) {
        this.configuredDownloadPathByConn.set(conn, downloadDir);
        await this.cdpPool
          .setDownloadBehavior(conn, {
            behavior: "allowAndName",
            downloadPath: downloadDir,
            eventsEnabled: true,
            sessionId,
            signal: opts.signal,
            timeoutMs: 3_000,
          })
          .catch(() => {
            if (this.configuredDownloadPathByConn.get(conn) === downloadDir) {
              this.configuredDownloadPathByConn.delete(conn);
            }
          });
      }
    }
    return { conn, sessionId, targetId: lease.targetId };
  }

  private async executeDownloadOnLeaseLocked(
    lease: InternalLease,
    params: {
      target?: string;
      locators?: readonly string[];
      savePath?: string;
      materializeArtifact?: boolean;
      maxBytes?: number;
      timeoutMs?: number;
      flowAllowedDomains?: readonly string[];
      recordTrajectory?: boolean;
    },
    opts: { signal: AbortSignal; startedAt: number },
  ): Promise<{
    download: BrowserNodeDownloadPayload;
    matchedLocator?: string;
    actionResult: BrowserActionResult;
  }> {
    const validatedSavePath =
      params.savePath !== undefined
        ? this.validateDownloadSavePathFn
          ? this.validateDownloadSavePathFn(params.savePath)
          : params.savePath
        : undefined;

    const effectiveMaxBytes = Math.max(
      1,
      Math.min(MAX_BROWSER_DOWNLOAD_BYTES, Math.trunc(params.maxBytes ?? MAX_BROWSER_DOWNLOAD_BYTES)),
    );
    const timeoutMs = Math.max(
      1,
      Math.min(
        MAX_BROWSER_LONG_ACTION_TIMEOUT_MS,
        Math.trunc(params.timeoutMs ?? DEFAULT_BROWSER_DOWNLOAD_TIMEOUT_MS),
      ),
    );
    const materializeArtifact = params.materializeArtifact !== false;

    // Ensure targetId is populated if lease was acquired before CDP target tracking
    if (!lease.targetId) {
      const rawTabs = await this.tryListRawTabsForLease(lease, {
        signal: opts.signal,
        timeoutMs: 5_000,
      });
      const matched = rawTabs?.find((t) => t.label === lease.label) ?? rawTabs?.find((t) => t.active);
      if (matched?.targetId) {
        lease.targetId = matched.targetId;
      }
    }

    const handle = await this.resolveHotTabHandle(lease, {
      signal: opts.signal,
      timeoutMs: Math.min(10_000, timeoutMs),
    });
    const downloadDir = this.ensureLeaseDownloadDir(lease);
    if (lease.launchMode === "attach") {
      lease.modifiedAttachDownloadBehavior = true;
    }
    this.configuredDownloadPathByConn.set(handle.conn, downloadDir);

    const locatorsToClick: string[] = [];
    if (params.locators && params.locators.length > 0) {
      locatorsToClick.push(...params.locators);
    } else if (params.target && params.target.trim().length > 0) {
      locatorsToClick.push(params.target.trim());
    }

    let matchedLocator: string | undefined;
    let recordedStableLocators: string[] = [];
    let usedCliFallbackClick = false;

    const trigger =
      locatorsToClick.length > 0
        ? async () => {
            const clickTimeoutMs = Math.min(15_000, timeoutMs);
            const firstTarget = locatorsToClick[0]!;
            // 1. Cached @eN ref fast-path
            if (locatorsToClick.length === 1 && isAgentBrowserRefTarget(firstTarget)) {
              if (handle.conn.getRefBackendNodeId(handle.sessionId, firstTarget) !== undefined) {
                try {
                  const res = await this.cdpPool.pointerActionByRef(
                    handle.conn,
                    handle.sessionId,
                    firstTarget,
                    "click",
                    {
                      signal: opts.signal,
                      timeoutMs: clickTimeoutMs,
                      inputMode: lease.inputMode,
                    },
                  );
                  recordedStableLocators = res.stableLocators ?? [];
                  return;
                } catch (err) {
                  if (!(err instanceof CdpFallbackError)) throw err;
                }
              }
            }

            // 2. Direct CDP multi-candidate locator click (respecting lease.inputMode)
            const hotLocators = locatorsToClick.filter((loc) => isHotEligibleLocator(loc));
            if (hotLocators.length > 0) {
              try {
                const res = await this.cdpPool.pointerActionLocators(
                  handle.conn,
                  handle.sessionId,
                  hotLocators,
                  "click",
                  {
                    signal: opts.signal,
                    timeoutMs: clickTimeoutMs,
                    inputMode: lease.inputMode,
                  },
                );
                matchedLocator = res.matchedLocator;
                recordedStableLocators = res.stableLocators ?? [];
                return;
              } catch (err) {
                if (!(err instanceof CdpFallbackError)) throw err;
              }
            }

            // 3. CLI click fallback (CDP Browser.setDownloadBehavior is already armed)
            usedCliFallbackClick = true;
            await this.ensureLeaseTabFocusedOrEvict(lease, {
              signal: opts.signal,
              timeoutMs: clickTimeoutMs,
            });
            let lastErr: unknown;
            for (const loc of locatorsToClick) {
              const cliSel = assertNonFlagArg("download target", this.normalizeLocatorForCli(loc));
              try {
                await this.runForLease(lease, ["click", "--", cliSel], {
                  signal: opts.signal,
                  timeoutMs: clickTimeoutMs,
                });
                matchedLocator = loc;
                return;
              } catch (err) {
                if (err instanceof BrowserGuardError) throw err;
                lastErr = err;
              }
            }
            throw lastErr instanceof Error
              ? lastErr
              : new Error(`Failed to click download target: ${locatorsToClick.join(" | ")}`);
          }
        : undefined;

    const effectiveAllowedDomains = [
      ...new Set([...lease.allowedDomains, ...(params.flowAllowedDomains ?? [])]),
    ];
    const checkDownloadUrl =
      effectiveAllowedDomains.length > 0
        ? (rawUrl: string) => {
            const trimmed = rawUrl.trim();
            if (!trimmed || /^blob:/i.test(trimmed) || /^data:/i.test(trimmed)) {
              return;
            }
            const safeUrl = assertSafeBrowserUrl("download URL", trimmed);
            assertAllowedDomain(safeUrl, effectiveAllowedDomains);
          }
        : undefined;

    const captured = await this.cdpPool.captureDownload(handle.conn, {
      downloadPath: downloadDir,
      sessionId: handle.sessionId,
      maxBytes: effectiveMaxBytes,
      timeoutMs,
      signal: opts.signal,
      trigger,
      checkDownloadUrl,
    });

    let keepTempForTransfer = false;
    try {
      const sanitizedFilename = sanitizeBrowserDownloadFilename(
        captured.suggestedFilename,
        "download.bin",
      );
      const headerBytes = readFileHeaderBytes(captured.filePath, 512);
      const mimeType = detectBrowserDownloadMimeType(headerBytes, sanitizedFilename);
      const { sha256, byteSize } = await computeFileSha256AndSize(captured.filePath);

      if (byteSize > effectiveMaxBytes) {
        throw new Error(
          `DOWNLOAD_FILE_TOO_LARGE: Downloaded file (${byteSize} bytes) exceeds maxBytes limit (${effectiveMaxBytes} bytes)`,
        );
      }

      let localPath: string | undefined;
      if (validatedSavePath) {
        copyDownloadToValidatedPath(captured.filePath, validatedSavePath);
        localPath = validatedSavePath;
      }

      const payload: BrowserNodeDownloadPayload = {
        suggestedFilename: sanitizedFilename,
        mimeType,
        byteSize,
        sha256,
        ...(localPath ? { localPath } : {}),
      };

      if (materializeArtifact) {
        if (byteSize <= BROWSER_DOWNLOAD_INLINE_MAX_BYTES) {
          payload.inlineBase64 = readFileSync(captured.filePath).toString("base64");
        } else {
          const transferId = `bdl_${randomUUID().replaceAll("-", "")}`;
          const timer = setTimeout(() => {
            this.cleanupDownloadTransfer(transferId);
          }, BROWSER_DOWNLOAD_TRANSFER_TTL_MS);
          timer.unref?.();
          this.downloadTransfers.set(transferId, {
            transferId,
            leaseId: lease.leaseId,
            filePath: captured.filePath,
            byteSize,
            sha256,
            mimeType,
            suggestedFilename: sanitizedFilename,
            createdAt: Date.now(),
            timer,
          });
          payload.transferId = transferId;
          keepTempForTransfer = true;
        }
      }

      if (params.recordTrajectory) {
        this.recordLeaseTrajectory(lease.leaseId, {
          op: "download",
          ...(recordedStableLocators.length > 0 || locatorsToClick.length > 0
            ? { locators: [...recordedStableLocators, ...locatorsToClick] }
            : {}),
          ...(params.target ? { rawTarget: params.target } : {}),
          ...(params.savePath ? { savePath: params.savePath } : {}),
          ...(params.materializeArtifact !== undefined
            ? { materializeArtifact: params.materializeArtifact }
            : {}),
          ...(params.maxBytes !== undefined ? { maxBytes: params.maxBytes } : {}),
          ...(params.timeoutMs !== undefined ? { timeoutMs: params.timeoutMs } : {}),
        });
      }

      const stateSummary: BrowserStateSummary = {
        ...(lease.url ? { currentUrl: redactBrowserUrl(lease.url) } : {}),
        refsInvalidated: false,
        paused: this.pausedLeases.has(lease.leaseId),
        opsExecuted: 1,
        hotChannelOps: usedCliFallbackClick ? 0 : 1,
        cliFallbackOps: usedCliFallbackClick ? 1 : 0,
        durationMs: Math.max(0, Date.now() - opts.startedAt),
        launchMode: lease.launchMode,
        inputMode: lease.inputMode,
      };

      return {
        download: payload,
        ...(matchedLocator ? { matchedLocator } : {}),
        actionResult: {
          leaseId: lease.leaseId,
          action: "download",
          ok: true,
          output: `Downloaded ${sanitizedFilename} (${byteSize} bytes, ${mimeType})`,
          download: payload,
          stateSummary,
        },
      };
    } finally {
      if (!keepTempForTransfer) {
        removePathBestEffort(captured.filePath);
      }
    }
  }

  private isHotEligibleTargetForLease(
    lease: InternalLease,
    target: string | undefined,
  ): boolean {
    if (!target) return false;
    if (isHotEligibleLocator(target)) return true;
    if (isAgentBrowserRefTarget(target) && lease.targetId) {
      const conn = this.cdpPool.getConnection(lease.sessionName);
      return Boolean(conn && conn.hasCachedRefForTarget(lease.targetId, target));
    }
    return false;
  }

  private async cacheSnapshotRefsBestEffort(
    lease: InternalLease,
    snapshotText: string,
    opts: { signal?: AbortSignal; timeoutMs?: number } = {},
  ): Promise<void> {
    if (!this.cdpHotChannelEnabled || lease.inSubframe || !lease.targetId) {
      return;
    }
    if (!snapshotText || !snapshotText.includes("[ref=e")) {
      return;
    }
    try {
      const handle = await this.resolveHotTabHandle(lease, {
        signal: opts.signal,
        timeoutMs: Math.min(opts.timeoutMs ?? 3_000, 3_000),
      });
      await this.cdpPool.cacheRefsFromSnapshotText(handle.conn, handle.sessionId, snapshotText, {
        signal: opts.signal,
        timeoutMs: Math.min(opts.timeoutMs ?? 3_000, 3_000),
      });
    } catch {
      // Non-fatal: uncached @eN refs cleanly fall back to agent-browser CLI
    }
  }

  private formatPostActionObservation(obs: CdpPostActionObservation): string {
    const parts: string[] = [];
    if (obs.url) parts.push(`URL: ${redactBrowserUrl(obs.url)}`);
    if (obs.title) parts.push(`Title: ${redactBrowserText(obs.title)}`);
    if (obs.activeElement) parts.push(`Focus: ${redactBrowserText(obs.activeElement)}`);
    if (obs.interactiveCount !== undefined) parts.push(`Interactive: ${obs.interactiveCount}`);
    if (obs.dialogOpen) parts.push("Dialog: open");
    return parts.length > 0 ? parts.join(" | ") : "OK";
  }

  private async captureLeaseScreenshotBestEffort(
    lease: InternalLease,
    lockKey: string,
    shotOpts: {
      format?: "jpeg" | "png";
      quality?: number;
      maxWidth?: number;
      fullPage?: boolean;
      crop?: { x: number; y: number; width: number; height: number };
      label?: string;
      compactToInlineBudget?: boolean;
    },
    signal?: AbortSignal,
  ): Promise<BrowserScreenshotPayload> {
    if (this.cdpHotChannelEnabled && lease.targetId && !lease.inSubframe) {
      try {
        const res = await this.withSharedProfileRead(lockKey, lease.leaseId, async () => {
          const handle = await this.resolveHotTabHandle(lease, { signal });
          return this.cdpPool.captureScreenshot(handle.conn, handle.sessionId, {
            format: shotOpts.format,
            quality: shotOpts.quality,
            maxWidth: shotOpts.maxWidth,
            fullPage: shotOpts.fullPage,
            crop: shotOpts.crop,
            compactToInlineBudget: shotOpts.compactToInlineBudget ?? true,
            signal,
          });
        });
        return {
          mimeType: res.mimeType,
          base64: res.base64,
          byteSize: res.byteSize,
          ...(shotOpts.label ? { label: shotOpts.label } : {}),
          ...(res.compacted ? { compacted: true } : {}),
        };
      } catch (err) {
        if (!(err instanceof CdpFallbackError)) {
          throw err;
        }
      }
    }

    // CLI fallback when CDP is unavailable or disabled
    return this.withProfileLock(lockKey, async () => {
      await this.ensureLeaseTabFocusedOrEvict(lease, { signal });
      const format = shotOpts.format === "png" ? "png" : "jpeg";
      const ext = format === "png" ? "png" : "jpg";
      const quality = Math.max(10, Math.min(100, Math.trunc(shotOpts.quality ?? 75)));
      const tmpPath = join(tmpdir(), `nous-shot-${randomUUID()}.${ext}`);
      try {
        const cliArgs = ["screenshot", "--screenshot-format", format];
        if (format === "jpeg") cliArgs.push("--screenshot-quality", String(quality));
        if (shotOpts.fullPage) cliArgs.push("--full");
        cliArgs.push("--json", "--", tmpPath);
        await this.runForLease(lease, cliArgs, { signal });
        if (!existsSync(tmpPath)) {
          throw new Error(`Browser screenshot file was not written to ${tmpPath}`);
        }
        const buf = readFileSync(tmpPath);
        if (buf.byteLength > MAX_SCREENSHOT_BYTES) {
          throw new Error(`Browser screenshot size (${buf.byteLength} bytes) exceeds 4 MiB limit`);
        }
        return {
          mimeType: format === "png" ? "image/png" : "image/jpeg",
          base64: buf.toString("base64"),
          byteSize: buf.byteLength,
          ...(shotOpts.label ? { label: shotOpts.label } : {}),
        };
      } finally {
        rmSync(tmpPath, { force: true });
      }
    });
  }

  private isSharedHotReadAction(
    lease: InternalLease,
    params: Omit<BrowserActionParams, "observe" | "delta"> & { observe?: boolean; delta?: boolean },
  ): boolean {
    if (!this.cdpHotChannelEnabled || lease.inSubframe || !lease.targetId) {
      return false;
    }
    switch (params.action) {
      case "extract":
        return Boolean(params.extract);
      case "get_url":
        return true;
      case "screenshot":
        return !params.annotate;
      case "get_text":
        return this.isHotEligibleTargetForLease(lease, params.target ?? params.selector);
      case "wait": {
        const mode =
          params.waitMode ??
          (params.loadState
            ? "load"
            : params.target || params.selector
              ? "selector"
              : undefined);
        if (!mode) return false;
        if (mode === "load") return params.loadState !== "networkidle";
        if (mode === "selector") return isHotEligibleLocator(params.target ?? params.selector);
        return mode === "text" || mode === "url";
      }
      default:
        return false;
    }
  }

  private isExclusiveHotInteractiveAction(
    lease: InternalLease,
    params: Omit<BrowserActionParams, "observe" | "delta"> & { observe?: boolean; delta?: boolean },
    _observe: boolean,
  ): boolean {
    if (!this.cdpHotChannelEnabled || lease.inSubframe || !lease.targetId) {
      return false;
    }
    switch (params.action) {
      case "open":
      case "back":
      case "forward":
      case "reload":
      case "insert_text":
      case "press":
      case "dialog":
        return true;
      case "click":
      case "dblclick":
      case "hover":
      case "fill":
      case "select":
        return this.isHotEligibleTargetForLease(lease, params.target);
      case "scroll": {
        if (params.direction) {
          const sel = params.selector ?? params.target;
          return sel ? this.isHotEligibleTargetForLease(lease, sel) : true;
        }
        return this.isHotEligibleTargetForLease(lease, params.target ?? params.selector);
      }
      default:
        return false;
    }
  }

  private async enforceCdpPostActionDomainContainment(
    lease: InternalLease,
    conn: CdpBrowserConnection,
    sessionId: string,
    targetId: string,
    prePageTargetIds: ReadonlySet<string> | null,
    opts: { signal?: AbortSignal; timeoutMs?: number } = {},
  ): Promise<{ newPopups: BrowserPopupDescriptor[]; tabCount?: number }> {
    const newPopups: BrowserPopupDescriptor[] = [];
    let tabCount: number | undefined;

    const currentUrl = (await this.cdpPool.getUrl(conn, sessionId, targetId, opts)).trim();
    if (currentUrl && looksLikeBrowserUrl(currentUrl)) {
      if (!isUrlAllowedByDomains(currentUrl, lease.allowedDomains)) {
        await conn
          .send("Page.navigate", { url: "about:blank" }, { sessionId, timeoutMs: 3_000 })
          .catch(() => undefined);
        lease.url = "about:blank";
        throw new BrowserGuardError(
          "BROWSER_DOMAIN_BLOCKED",
          `Navigation to "${redactBrowserUrl(currentUrl)}" blocked (outside allowedDomains [${lease.allowedDomains.join(", ")}])`,
        );
      }
      lease.url = currentUrl;
    }

    if (prePageTargetIds !== null) {
      const knownLeaseTargetIds = new Set<string>(
        [...this.leases.values()]
          .filter((l) => l.sessionName === lease.sessionName && Boolean(l.targetId))
          .map((l) => l.targetId!),
      );
      const postTargets = await this.cdpPool.getPageTargets(conn, opts);
      tabCount = postTargets.length;
      for (const tab of postTargets) {
        if (prePageTargetIds.has(tab.targetId) || knownLeaseTargetIds.has(tab.targetId)) {
          continue;
        }
        const tabUrl = tab.url.trim();
        const isDisallowedOrOpaquePopup =
          !tabUrl ||
          tabUrl === "about:blank" ||
          !isUrlAllowedByDomains(tabUrl, lease.allowedDomains);
        if (isDisallowedOrOpaquePopup) {
          await this.cdpPool.closeTarget(conn, tab.targetId, opts).catch(() => undefined);
          throw new BrowserGuardError(
            "BROWSER_DOMAIN_BLOCKED",
            `Popup tab "${redactBrowserUrl(tabUrl || "about:blank")}" blocked (outside allowedDomains [${lease.allowedDomains.join(", ")}])`,
          );
        }
        newPopups.push({
          targetId: tab.targetId,
          url: redactBrowserUrl(tabUrl),
        });
      }
    }

    return {
      newPopups,
      ...(tabCount !== undefined ? { tabCount } : {}),
    };
  }

  private async executeHotSharedReadAction(
    lease: InternalLease,
    params: Omit<BrowserActionParams, "observe" | "delta"> & { observe?: boolean; delta?: boolean },
    ctx: { signal: AbortSignal; startedAt: number },
  ): Promise<BrowserActionResult> {
    const handle = await this.resolveHotTabHandle(lease, { signal: ctx.signal });
    const cdpOpts = { signal: ctx.signal };

    const buildHotSummary = (extra?: Partial<BrowserStateSummary>): BrowserStateSummary => ({
      ...(lease.url ? { currentUrl: redactBrowserUrl(lease.url) } : {}),
      refsInvalidated: false,
      paused: this.pausedLeases.has(lease.leaseId),
      opsExecuted: 1,
      hotChannelOps: 1,
      cliFallbackOps: 0,
      durationMs: Math.max(0, Date.now() - ctx.startedAt),
      ...(extra ?? {}),
    });

    if (params.action === "extract") {
      if (!params.extract) {
        throw new Error("browser.action extract requires `extract` spec with `selector`");
      }
      const spec = BrowserExtractSpecSchema.parse(params.extract);
      const expr = buildControlledExtractExpression(spec);
      const rawRows = await this.cdpPool.evaluateValue<unknown>(
        handle.conn,
        handle.sessionId,
        expr,
        cdpOpts,
      );
      const extracted = sanitizeExtractedRowValues(rawRows, spec);
      if (lease.allowedDomains.length > 0) {
        await this.enforceCdpPostActionDomainContainment(
          lease,
          handle.conn,
          handle.sessionId,
          handle.targetId,
          null,
          cdpOpts,
        );
      }
      this.recordLeaseTrajectory(lease.leaseId, {
        op: "extract",
        extract: spec,
      });
      return {
        leaseId: lease.leaseId,
        action: "extract",
        output: JSON.stringify(extracted),
        extracted,
        stateSummary: buildHotSummary(),
      };
    }

    if (params.action === "get_url") {
      const rawUrl = (
        await this.cdpPool.getUrl(handle.conn, handle.sessionId, handle.targetId, cdpOpts)
      ).trim();
      if (rawUrl && looksLikeBrowserUrl(rawUrl)) {
        if (lease.allowedDomains.length > 0 && !isUrlAllowedByDomains(rawUrl, lease.allowedDomains)) {
          await handle.conn
            .send("Page.navigate", { url: "about:blank" }, { sessionId: handle.sessionId, timeoutMs: 3_000 })
            .catch(() => undefined);
          lease.url = "about:blank";
          throw new BrowserGuardError(
            "BROWSER_DOMAIN_BLOCKED",
            `Navigation to "${redactBrowserUrl(rawUrl)}" blocked (outside allowedDomains [${lease.allowedDomains.join(", ")}])`,
          );
        }
        lease.url = rawUrl;
      }
      this.recordLeaseTrajectory(lease.leaseId, { op: "url" });
      return {
        leaseId: lease.leaseId,
        action: "get_url",
        output: redactBrowserUrl(rawUrl),
        stateSummary: buildHotSummary({
          ...(rawUrl ? { currentUrl: redactBrowserUrl(rawUrl) } : {}),
        }),
      };
    }

    if (params.action === "screenshot") {
      if (params.annotate) {
        throw new CdpFallbackError("Annotated screenshots use agent-browser CLI");
      }
      const shotOpts: CdpCaptureScreenshotOptions = {
        format: params.format,
        quality: params.quality,
        maxWidth: params.maxWidth,
        fullPage: params.fullPage,
        crop: params.crop,
        compactToInlineBudget: params.inlineImage !== false,
        signal: ctx.signal,
      };
      const shot = await this.cdpPool.captureScreenshot(handle.conn, handle.sessionId, shotOpts);
      if (lease.allowedDomains.length > 0) {
        await this.enforceCdpPostActionDomainContainment(
          lease,
          handle.conn,
          handle.sessionId,
          handle.targetId,
          null,
          cdpOpts,
        );
      }
      const screenshot: BrowserScreenshotPayload = {
        mimeType: shot.mimeType,
        base64: shot.base64,
        byteSize: shot.byteSize,
        ...(shot.compacted ? { compacted: true } : {}),
      };
      return {
        leaseId: lease.leaseId,
        action: "screenshot",
        output: JSON.stringify({
          mimeType: screenshot.mimeType,
          byteSize: screenshot.byteSize,
          ...(shot.compacted ? { compacted: true } : {}),
        }),
        screenshot,
        stateSummary: buildHotSummary(),
      };
    }

    if (params.action === "get_text") {
      const target = params.target ?? params.selector;
      if (!target) throw new Error("browser.action get_text requires `target` selector");
      const safeTarget = assertNonFlagArg("get_text target", target);
      let text: string;
      let trajectoryLocators: string[] = [safeTarget];
      if (isAgentBrowserRefTarget(safeTarget)) {
        text = await this.cdpPool.getTextByRef(handle.conn, handle.sessionId, safeTarget, cdpOpts);
      } else if (isHotEligibleCssSelector(safeTarget)) {
        text = await this.cdpPool.getText(handle.conn, handle.sessionId, safeTarget, cdpOpts);
      } else {
        const res = await this.cdpPool.getTextLocators(
          handle.conn,
          handle.sessionId,
          [safeTarget],
          cdpOpts,
        );
        text = res.text;
        trajectoryLocators = [...(res.stableLocators ?? []), safeTarget];
      }
      if (lease.allowedDomains.length > 0) {
        await this.enforceCdpPostActionDomainContainment(
          lease,
          handle.conn,
          handle.sessionId,
          handle.targetId,
          null,
          cdpOpts,
        );
      }
      this.recordLeaseTrajectory(lease.leaseId, {
        op: "text",
        locators: trajectoryLocators,
        rawTarget: safeTarget,
      });
      return {
        leaseId: lease.leaseId,
        action: "get_text",
        output: redactBrowserText(text),
        stateSummary: buildHotSummary(),
      };
    }

    if (params.action === "wait") {
      const timeoutMs = Math.max(
        1,
        Math.min(MAX_BROWSER_LONG_ACTION_TIMEOUT_MS, Math.trunc(params.timeoutMs ?? 10_000)),
      );
      const mode =
        params.waitMode ??
        (params.loadState ? "load" : params.target || params.selector ? "selector" : undefined);
      if (!mode) {
        throw new Error("browser.action wait requires `waitMode` (selector | text | url | load)");
      }
      if (mode === "selector") {
        const sel = params.target ?? params.selector;
        if (!sel) throw new Error("browser.action wait(selector) requires `target` or `selector`");
        const safeSel = assertNonFlagArg("wait selector", sel);
        if (isHotEligibleCssSelector(safeSel)) {
          await this.cdpPool.waitFor(
            handle.conn,
            handle.sessionId,
            handle.targetId,
            { mode: "selector", selector: safeSel, state: params.waitState ?? "visible" },
            timeoutMs,
            cdpOpts,
          );
        } else {
          await this.cdpPool.waitForLocators(
            handle.conn,
            handle.sessionId,
            [safeSel],
            params.waitState ?? "visible",
            timeoutMs,
            cdpOpts,
          );
        }
      } else if (mode === "text") {
        if (!params.value) throw new Error("browser.action wait(text) requires `value`");
        await this.cdpPool.waitFor(
          handle.conn,
          handle.sessionId,
          handle.targetId,
          { mode: "text", text: assertNonFlagArg("wait text", params.value) },
          timeoutMs,
          cdpOpts,
        );
      } else if (mode === "url") {
        const pattern = params.value ?? params.target;
        if (!pattern) throw new Error("browser.action wait(url) requires `value` or `target` pattern");
        await this.cdpPool.waitFor(
          handle.conn,
          handle.sessionId,
          handle.targetId,
          { mode: "url", pattern: assertNonFlagArg("wait url pattern", pattern) },
          timeoutMs,
          cdpOpts,
        );
      } else if (mode === "load") {
        const loadState = params.loadState ?? "load";
        if (loadState === "networkidle") {
          throw new CdpFallbackError("networkidle wait uses CLI");
        }
        await this.cdpPool.waitFor(
          handle.conn,
          handle.sessionId,
          handle.targetId,
          { mode: "load", loadState },
          timeoutMs,
          cdpOpts,
        );
      }
      if (lease.allowedDomains.length > 0) {
        await this.enforceCdpPostActionDomainContainment(
          lease,
          handle.conn,
          handle.sessionId,
          handle.targetId,
          null,
          cdpOpts,
        );
      }
      return {
        leaseId: lease.leaseId,
        action: "wait",
        output: "OK",
        stateSummary: buildHotSummary(),
      };
    }

    throw new CdpFallbackError(`Action ${params.action} is not a shared hot read action`);
  }

  private async executeHotExclusiveAction(
    lease: InternalLease,
    params: Omit<BrowserActionParams, "observe" | "delta"> & { observe?: boolean; delta?: boolean },
    ctx: { signal: AbortSignal; startedAt: number; observe: boolean },
  ): Promise<BrowserActionResult> {
    const handle = await this.resolveHotTabHandle(lease, { signal: ctx.signal });
    const cdpOpts = { signal: ctx.signal };
    const needsDomainContainment = lease.allowedDomains.length > 0;
    const preTargetIds = needsDomainContainment
      ? new Set((await this.cdpPool.getPageTargets(handle.conn, cdpOpts)).map((t) => t.targetId))
      : null;

    let output = "OK";
    let dialogOpen: boolean | undefined;

    try {
      switch (params.action) {
        case "open": {
          if (!params.target) throw new Error("browser.action open requires `target` URL");
          const safeUrl = assertSafeBrowserUrl("open target URL", params.target);
          assertAllowedDomain(safeUrl, lease.allowedDomains);
          await this.cdpPool.navigate(handle.conn, handle.sessionId, safeUrl, cdpOpts);
          lease.url = safeUrl;
          lease.inSubframe = false;
          output = redactBrowserUrl(safeUrl);
          this.recordLeaseTrajectory(lease.leaseId, { op: "open", url: safeUrl });
          break;
        }
        case "back":
          await this.cdpPool.navigateHistory(handle.conn, handle.sessionId, -1, cdpOpts);
          lease.inSubframe = false;
          break;
        case "forward":
          await this.cdpPool.navigateHistory(handle.conn, handle.sessionId, 1, cdpOpts);
          lease.inSubframe = false;
          break;
        case "reload":
          await this.cdpPool.reload(handle.conn, handle.sessionId, cdpOpts);
          lease.inSubframe = false;
          break;
        case "click":
        case "dblclick":
        case "hover": {
          if (!params.target) throw new Error(`browser.action ${params.action} requires \`target\``);
          const safeTarget = assertNonFlagArg(`${params.action} target`, params.target);
          const res = isAgentBrowserRefTarget(safeTarget)
            ? await this.cdpPool.pointerActionByRef(
                handle.conn,
                handle.sessionId,
                safeTarget,
                params.action,
                { ...cdpOpts, inputMode: lease.inputMode },
              )
            : isHotEligibleCssSelector(safeTarget)
              ? await this.cdpPool.pointerAction(
                  handle.conn,
                  handle.sessionId,
                  safeTarget,
                  params.action,
                  { ...cdpOpts, inputMode: lease.inputMode },
                )
              : await this.cdpPool.pointerActionLocators(
                  handle.conn,
                  handle.sessionId,
                  [safeTarget],
                  params.action,
                  { ...cdpOpts, inputMode: lease.inputMode },
                );
          this.recordLeaseTrajectory(lease.leaseId, {
            op: params.action,
            locators: [...(res.stableLocators ?? []), ...(isAgentBrowserRefTarget(safeTarget) ? [] : [safeTarget])],
            rawTarget: safeTarget,
          });
          break;
        }
        case "fill": {
          if (!params.target) throw new Error("browser.action fill requires `target` ref/selector");
          const safeTarget = assertNonFlagArg("fill target", params.target);
          try {
            const res = isAgentBrowserRefTarget(safeTarget)
              ? await this.cdpPool.fillByRef(
                  handle.conn,
                  handle.sessionId,
                  safeTarget,
                  params.value ?? "",
                  cdpOpts,
                )
              : isHotEligibleCssSelector(safeTarget)
                ? await this.cdpPool.fill(
                    handle.conn,
                    handle.sessionId,
                    safeTarget,
                    params.value ?? "",
                    cdpOpts,
                  )
                : await this.cdpPool.fillLocators(
                    handle.conn,
                    handle.sessionId,
                    [safeTarget],
                    params.value ?? "",
                    cdpOpts,
                  );
            this.recordLeaseTrajectory(lease.leaseId, {
              op: "fill",
              locators: [...(res.stableLocators ?? []), ...(isAgentBrowserRefTarget(safeTarget) ? [] : [safeTarget])],
              rawTarget: safeTarget,
              value: params.value ?? "",
              isPasswordInput: res.isPasswordInput,
              inputHint: res.inputNameHint,
            });
          } catch (err) {
            if (err instanceof CdpFallbackError || err instanceof BrowserGuardError) throw err;
            throw sanitizeInsertTextError(err, params.value ?? "");
          }
          break;
        }
        case "insert_text": {
          try {
            await this.cdpPool.insertText(handle.conn, handle.sessionId, params.value ?? "", cdpOpts);
            this.recordLeaseTrajectory(lease.leaseId, {
              op: "insert_text",
              value: params.value ?? "",
            });
          } catch (err) {
            if (err instanceof CdpFallbackError || err instanceof BrowserGuardError) throw err;
            throw sanitizeInsertTextError(err, params.value ?? "");
          }
          break;
        }
        case "press": {
          const key = params.value ?? params.target;
          if (!key) throw new Error("browser.action press requires `value` or `target` key name");
          const safeKey = assertNonFlagArg("press key", key);
          await this.cdpPool.press(handle.conn, handle.sessionId, safeKey, cdpOpts);
          this.recordLeaseTrajectory(lease.leaseId, { op: "press", value: safeKey });
          break;
        }
        case "select": {
          if (!params.target) throw new Error("browser.action select requires `target` selector");
          if (params.value === undefined) throw new Error("browser.action select requires `value`");
          const safeTarget = assertNonFlagArg("select target", params.target);
          const by = params.by ?? "value";
          const res = isAgentBrowserRefTarget(safeTarget)
            ? await this.cdpPool.selectByRef(
                handle.conn,
                handle.sessionId,
                safeTarget,
                params.value,
                by,
                cdpOpts,
              )
            : isHotEligibleCssSelector(safeTarget)
              ? await this.cdpPool.select(
                  handle.conn,
                  handle.sessionId,
                  safeTarget,
                  params.value,
                  by,
                  cdpOpts,
                )
              : await this.cdpPool.selectLocators(
                  handle.conn,
                  handle.sessionId,
                  [safeTarget],
                  params.value,
                  by,
                  cdpOpts,
                );
          this.recordLeaseTrajectory(lease.leaseId, {
            op: "select",
            locators: [...(res.stableLocators ?? []), ...(isAgentBrowserRefTarget(safeTarget) ? [] : [safeTarget])],
            rawTarget: safeTarget,
            value: params.value,
            by,
          });
          break;
        }
        case "scroll": {
          if (params.direction) {
            const amount = Math.max(1, Math.min(20_000, Math.trunc(params.amount ?? 500)));
            const sel = params.selector ?? params.target;
            if (sel && isAgentBrowserRefTarget(sel)) {
              await this.cdpPool.scrollByRef(
                handle.conn,
                handle.sessionId,
                assertNonFlagArg("scroll selector", sel),
                { direction: params.direction, amount },
                cdpOpts,
              );
            } else if (sel && !isHotEligibleCssSelector(sel)) {
              await this.cdpPool.scrollLocators(
                handle.conn,
                handle.sessionId,
                {
                  direction: params.direction,
                  amount,
                  locators: [assertNonFlagArg("scroll selector", sel)],
                },
                cdpOpts,
              );
            } else {
              await this.cdpPool.scroll(
                handle.conn,
                handle.sessionId,
                {
                  direction: params.direction,
                  amount,
                  ...(sel ? { selector: assertNonFlagArg("scroll selector", sel) } : {}),
                },
                cdpOpts,
              );
            }
          } else {
            const target = params.target ?? params.selector;
            if (!target) {
              throw new Error(
                "browser.action scroll requires either `direction` or `target`/`selector`",
              );
            }
            const safeTarget = assertNonFlagArg("scroll target", target);
            if (isAgentBrowserRefTarget(safeTarget)) {
              await this.cdpPool.scrollByRef(
                handle.conn,
                handle.sessionId,
                safeTarget,
                undefined,
                cdpOpts,
              );
            } else if (isHotEligibleCssSelector(safeTarget)) {
              await this.cdpPool.scroll(
                handle.conn,
                handle.sessionId,
                { target: safeTarget },
                cdpOpts,
              );
            } else {
              await this.cdpPool.scrollLocators(
                handle.conn,
                handle.sessionId,
                { locators: [safeTarget] },
                cdpOpts,
              );
            }
          }
          break;
        }
        case "dialog": {
          const dialogAction = params.dialogAction ?? "status";
          const res = await this.cdpPool.dialog(
            handle.conn,
            handle.sessionId,
            dialogAction,
            dialogAction === "accept" && params.value !== undefined
              ? assertNonFlagArg("dialog prompt value", params.value)
              : undefined,
            cdpOpts,
          );
          dialogOpen = res.open;
          output =
            dialogAction === "status"
              ? redactBrowserText(JSON.stringify({ open: res.open, dialog: res.dialog ?? null }))
              : "OK";
          break;
        }
        default:
          throw new CdpFallbackError(`Action ${params.action} uses CLI`);
      }

      let containmentInfo: { newPopups: BrowserPopupDescriptor[]; tabCount?: number } | undefined;
      if (needsDomainContainment) {
        containmentInfo = await this.enforceCdpPostActionDomainContainment(
          lease,
          handle.conn,
          handle.sessionId,
          handle.targetId,
          preTargetIds,
          cdpOpts,
        );
      }

      // Lightweight post-action CDP observation when observe=true (0 CLI spawns!)
      let observedChallenge: BrowserChallengeInfo | undefined;
      if (ctx.observe && params.action !== "insert_text" && params.action !== "dialog") {
        const obs = await this.cdpPool
          .observePostAction(handle.conn, handle.sessionId, handle.targetId, cdpOpts)
          .catch(() => null);
        if (obs) {
          if (obs.url && looksLikeBrowserUrl(obs.url)) {
            lease.url = obs.url;
          }
          if (obs.dialogOpen !== undefined) {
            dialogOpen = obs.dialogOpen;
          }
          output = this.formatPostActionObservation(obs);
          observedChallenge = detectBrowserChallenge({
            url: obs.url || lease.url,
            title: obs.title,
            interactiveCount: obs.interactiveCount,
            hasGraphicalDesktop: this.hasGraphicalDesktop(),
            launchMode: lease.launchMode,
            redactUrl: redactBrowserUrl,
            redactText: redactBrowserText,
          });
          lease.challenge = observedChallenge;

          if (
            observedChallenge?.detected &&
            lease.autoEscalateHeaded &&
            !lease.autoEscalated &&
            lease.launchMode === "headless" &&
            !lease.ephemeral &&
            this.hasGraphicalDesktop()
          ) {
            lease.autoEscalated = true;
            await this.escalateProfileModeLocked(lease.profileId, {
              profileId: lease.profileId,
              leaseId: lease.leaseId,
              targetMode: "headed",
              inputMode: lease.inputMode === "instant" ? "human" : lease.inputMode,
              focusWindow: false,
            });
            const profileDir = join(this.profilesDir, lease.profileId);
            const postTabs = await this.tryListRawTabs(lease.profileId, profileDir).catch(
              () => null,
            );
            const postTab = postTabs?.find((t) => t.label === lease.label);
            if (postTab?.url && looksLikeBrowserUrl(postTab.url)) {
              lease.url = postTab.url;
            }
            observedChallenge = detectBrowserChallenge({
              url: lease.url,
              title: postTab?.title,
              hasGraphicalDesktop: this.hasGraphicalDesktop(),
              launchMode: lease.launchMode,
              redactUrl: redactBrowserUrl,
              redactText: redactBrowserText,
            });
            lease.challenge = observedChallenge;
          }
        }
      }

      return {
        leaseId: lease.leaseId,
        action: params.action,
        output,
        stateSummary: {
          ...(lease.url ? { currentUrl: redactBrowserUrl(lease.url) } : {}),
          ...(containmentInfo?.tabCount !== undefined ? { tabCount: containmentInfo.tabCount } : {}),
          ...(containmentInfo && containmentInfo.newPopups.length > 0
            ? { newPopups: containmentInfo.newPopups }
            : {}),
          ...(dialogOpen !== undefined ? { dialogOpen } : {}),
          refsInvalidated: false,
          paused: this.pausedLeases.has(lease.leaseId),
          opsExecuted: 1,
          hotChannelOps: 1,
          cliFallbackOps: 0,
          durationMs: Math.max(0, Date.now() - ctx.startedAt),
          launchMode: lease.launchMode,
          inputMode: lease.inputMode,
          ...(observedChallenge ? { challenge: observedChallenge } : {}),
        },
      };
    } catch (err) {
      if (err instanceof CdpNonLoopbackError) throw err;
      throw err;
    }
  }

  private async executeExtractOnLease(
    lease: InternalLease,
    spec: BrowserExtractSpec,
    runOpts?: BrowserCliRunOptions,
  ): Promise<Array<Record<string, string | null>>> {
    const expr = buildControlledExtractExpression(spec);
    const { stdout } = await this.runForLease(lease, ["eval", "--stdin", "--json"], {
      ...runOpts,
      stdin: expr,
    });
    return sanitizeExtractedRows(stdout, spec);
  }

  private async executeScriptOnLease(
    lease: InternalLease,
    params: Omit<BrowserActionParams, "observe" | "delta"> & { observe?: boolean; delta?: boolean },
    ctx: { signal: AbortSignal; startedAt: number; lockKey: string },
  ): Promise<BrowserActionResult> {
    if (!params.script || params.script.trim().length === 0) {
      throw new Error("browser.action script requires non-empty `script`");
    }
    const maxOps = params.maxOps ?? DEFAULT_BROWSER_SCRIPT_MAX_OPS;
    const timeoutMs = Math.max(
      1,
      Math.min(MAX_BROWSER_SCRIPT_TIMEOUT_MS, Math.trunc(params.timeoutMs ?? DEFAULT_BROWSER_SCRIPT_TIMEOUT_MS)),
    );
    const finalObserve: BrowserFinalObserve = params.finalObserve ?? "delta_snapshot";

    let refsInvalidated = false;
    let hotChannelOps = 0;
    let cliFallbackOps = 0;
    const keyframes: BrowserScreenshotPayload[] = [];
    const MAX_SCRIPT_KEYFRAMES = 3;

    const buildPausedResult = (takeoverId: string | undefined, opsExecuted: number): BrowserActionResult => ({
      leaseId: lease.leaseId,
      action: "script",
      output: "Browser script paused for human takeover.",
      paused: true,
      ...(takeoverId ? { takeoverId } : {}),
      stateSummary: {
        ...(lease.url ? { currentUrl: redactBrowserUrl(lease.url) } : {}),
        refsInvalidated,
        paused: true,
        opsExecuted,
        hotChannelOps,
        cliFallbackOps,
        durationMs: Math.max(0, Date.now() - ctx.startedAt),
      },
    });

    const initialPause = this.pausedLeases.get(lease.leaseId);
    if (initialPause) {
      return buildPausedResult(initialPause.takeoverId, 0);
    }

    let preScriptTargetIds: Set<string> | null = null;
    let preScriptTabs: RawAgentBrowserTab[] | null = null;
    if (lease.allowedDomains.length > 0) {
      let capturedViaCdp = false;
      if (this.cdpHotChannelEnabled && lease.targetId && !lease.inSubframe) {
        try {
          preScriptTargetIds = await this.withSharedProfileRead(
            ctx.lockKey,
            lease.leaseId,
            async () => {
              const handle = await this.resolveHotTabHandle(lease, { signal: ctx.signal });
              const targets = await this.cdpPool.getPageTargets(handle.conn, {
                signal: ctx.signal,
              });
              return new Set(targets.map((t) => t.targetId));
            },
          );
          capturedViaCdp = true;
        } catch (err) {
          if (err instanceof CdpNonLoopbackError || (err instanceof Error && err.name === "AbortError")) {
            throw err;
          }
          capturedViaCdp = false;
        }
      }
      if (!capturedViaCdp) {
        preScriptTabs = await this.withProfileLock(ctx.lockKey, async () =>
          this.tryListRawTabsForLease(lease, { signal: ctx.signal }),
        );
      }
    }

    const observedPopups: BrowserPopupDescriptor[] = [];
    const seenPopupKeys = new Set<string>();
    let latestDialogOpen: boolean | undefined;
    let latestTabCount: number | undefined;

    const recordPopups = (popups: BrowserPopupDescriptor[]): void => {
      for (const p of popups) {
        const key = `${p.targetId ?? ""}|${p.label ?? ""}|${p.url}`;
        if (!seenPopupKeys.has(key)) {
          seenPopupKeys.add(key);
          observedPopups.push(p);
        }
      }
    };

    let runRes: Awaited<ReturnType<typeof runSandboxedBrowserScript>>;
    try {
      runRes = await runSandboxedBrowserScript(
        {
          isPaused: () => {
            const entry = this.pausedLeases.get(lease.leaseId);
            return entry
              ? { paused: true, ...(entry.takeoverId ? { takeoverId: entry.takeoverId } : {}) }
              : { paused: false };
          },
          onPauseInterrupt: (listener) => {
            let set = this.activeLeasePauseListeners.get(lease.leaseId);
            if (!set) {
              set = new Set();
              this.activeLeasePauseListeners.set(lease.leaseId, set);
            }
            set.add(listener);
            return () => {
              const current = this.activeLeasePauseListeners.get(lease.leaseId);
              current?.delete(listener);
              if (current && current.size === 0) {
                this.activeLeasePauseListeners.delete(lease.leaseId);
              }
            };
          },
          executeOp: async (op, args, opCtx) =>
            this.executeScriptOpOnLease(lease, op, args, {
              signal: opCtx.signal,
              remainingMs: opCtx.remainingMs,
              lockKey: ctx.lockKey,
              keyframes,
              maxKeyframes: MAX_SCRIPT_KEYFRAMES,
              onRefsInvalidated: () => {
                refsInvalidated = true;
              },
              onHotOp: () => {
                hotChannelOps += 1;
              },
              onCliFallbackOp: () => {
                cliFallbackOps += 1;
              },
              onContainment: (info) => {
                if (info.tabCount !== undefined) latestTabCount = info.tabCount;
                recordPopups(info.newPopups);
              },
              onDialogOpen: (open) => {
                latestDialogOpen = open;
              },
            }),
          redactText: (text) => redactBrowserText(text),
        },
        {
          script: params.script,
          maxOps,
          timeoutMs,
          signal: ctx.signal,
        },
      );
    } catch (err) {
      if (err instanceof BrowserScriptExecutionError && err.details.recoverable) {
        const preRecoveryPause = this.pausedLeases.get(lease.leaseId);
        if (preRecoveryPause) {
          return buildPausedResult(preRecoveryPause.takeoverId, err.details.opsExecuted);
        }
        // Best-effort lightweight recovery observation so caller can fix & continue in 1 turn
        let recoveryOutput = "";
        if (this.cdpHotChannelEnabled && lease.targetId && !lease.inSubframe) {
          try {
            const obs = await this.withSharedProfileRead(ctx.lockKey, lease.leaseId, async () => {
              const handle = await this.resolveHotTabHandle(lease, {
                signal: ctx.signal,
                timeoutMs: 2_500,
              });
              return this.cdpPool.observePostAction(handle.conn, handle.sessionId, handle.targetId, {
                signal: ctx.signal,
                timeoutMs: 2_500,
              });
            });
            if (obs.url && looksLikeBrowserUrl(obs.url)) {
              lease.url = obs.url;
            }
            if (obs.dialogOpen !== undefined) latestDialogOpen = obs.dialogOpen;
            recoveryOutput = this.formatPostActionObservation(obs);
          } catch {
            // Fall back to lightweight URL / cached lease URL below
          }
        }
        if (!recoveryOutput) {
          try {
            recoveryOutput = await this.withProfileLock(ctx.lockKey, async () => {
              if (!this.leases.has(lease.leaseId)) return "";
              const { stdout } = await this.runForLease(lease, ["get", "url"], {
                signal: ctx.signal,
                timeoutMs: 3_000,
              });
              const rawUrl = stdout.trim();
              if (rawUrl && looksLikeBrowserUrl(rawUrl)) lease.url = rawUrl;
              return rawUrl ? `URL: ${redactBrowserUrl(rawUrl)}` : "";
            });
          } catch {
            recoveryOutput = lease.url ? `URL: ${redactBrowserUrl(lease.url)}` : "";
          }
        }
        const postRecoveryPause = this.pausedLeases.get(lease.leaseId);
        if (postRecoveryPause) {
          return buildPausedResult(postRecoveryPause.takeoverId, err.details.opsExecuted);
        }
        return {
          leaseId: lease.leaseId,
          action: "script",
          ok: false,
          error: redactBrowserText(err.message),
          output: recoveryOutput,
          ...(err.details.logs.length > 0 ? { logs: err.details.logs } : {}),
          ...(keyframes.length > 0 ? { keyframes } : {}),
          stateSummary: {
            ...(lease.url ? { currentUrl: redactBrowserUrl(lease.url) } : {}),
            ...(latestTabCount !== undefined ? { tabCount: latestTabCount } : {}),
            ...(observedPopups.length > 0 ? { newPopups: observedPopups } : {}),
            ...(latestDialogOpen !== undefined ? { dialogOpen: latestDialogOpen } : {}),
            refsInvalidated,
            paused: false,
            opsExecuted: err.details.opsExecuted,
            hotChannelOps,
            cliFallbackOps,
            durationMs: Math.max(0, Date.now() - ctx.startedAt),
          },
        };
      }
      throw err;
    }

    if (runRes.status === "paused") {
      return buildPausedResult(runRes.takeoverId, runRes.opsExecuted);
    }

    // Post-script domain containment verification (fast-path over CDP when available)
    if (lease.allowedDomains.length > 0) {
      let verifiedViaCdp = false;
      if (this.cdpHotChannelEnabled && lease.targetId && !lease.inSubframe) {
        try {
          const postContainment = await this.withSharedProfileRead(
            ctx.lockKey,
            lease.leaseId,
            async () => {
              const handle = await this.resolveHotTabHandle(lease, { signal: ctx.signal });
              return this.enforceCdpPostActionDomainContainment(
                lease,
                handle.conn,
                handle.sessionId,
                handle.targetId,
                preScriptTargetIds,
                { signal: ctx.signal },
              );
            },
          );
          if (postContainment.tabCount !== undefined) latestTabCount = postContainment.tabCount;
          recordPopups(postContainment.newPopups);
          verifiedViaCdp = true;
        } catch (err) {
          if (!(err instanceof CdpFallbackError)) {
            throw err;
          }
        }
      }
      if (!verifiedViaCdp) {
        const postContainment = await this.withProfileLock(ctx.lockKey, async () => {
          if (await this.ensureLeaseTabFocusedOrEvict(lease, { signal: ctx.signal })) {
            refsInvalidated = true;
          }
          return this.enforcePostActionDomainContainment(lease, preScriptTabs, {
            signal: ctx.signal,
          });
        });
        if (postContainment.tabCount !== undefined) latestTabCount = postContainment.tabCount;
        recordPopups(postContainment.newPopups);
      }
    }

    // Re-check pause before finalObserve
    const preFinalPause = this.pausedLeases.get(lease.leaseId);
    if (preFinalPause) {
      return buildPausedResult(preFinalPause.takeoverId, runRes.opsExecuted);
    }

    let output = "";
    let finalScreenshot: BrowserScreenshotPayload | undefined;
    const finalRunOpts: BrowserCliRunOptions = { signal: ctx.signal };
    if (finalObserve === "delta_snapshot" || finalObserve === "snapshot") {
      output = await this.withProfileLock(ctx.lockKey, async () => {
        if (await this.ensureLeaseTabFocusedOrEvict(lease, finalRunOpts)) {
          refsInvalidated = true;
        }
        const snapArgs =
          finalObserve === "delta_snapshot" ? ["snapshot", "-i", "--delta"] : ["snapshot", "-i"];
        const { stdout } = await this.runForLease(lease, snapArgs, finalRunOpts);
        await this.cacheSnapshotRefsBestEffort(lease, stdout, { signal: ctx.signal });
        return redactBrowserText(stdout);
      });
    } else if (finalObserve === "screenshot") {
      finalScreenshot = await this.captureLeaseScreenshotBestEffort(
        lease,
        ctx.lockKey,
        {
          format: params.format,
          quality: params.quality,
          maxWidth: params.maxWidth,
          fullPage: params.fullPage,
          crop: params.crop,
          compactToInlineBudget: params.inlineImage !== false,
        },
        ctx.signal,
      );
      output = JSON.stringify({
        mimeType: finalScreenshot.mimeType,
        byteSize: finalScreenshot.byteSize,
        ...(finalScreenshot.compacted ? { compacted: true } : {}),
      });
    } else if (finalObserve === "url") {
      let urlObservedViaCdp = false;
      if (this.cdpHotChannelEnabled && lease.targetId && !lease.inSubframe) {
        try {
          output = await this.withSharedProfileRead(ctx.lockKey, lease.leaseId, async () => {
            const handle = await this.resolveHotTabHandle(lease, { signal: ctx.signal });
            const rawUrl = (
              await this.cdpPool.getUrl(handle.conn, handle.sessionId, handle.targetId, {
                signal: ctx.signal,
              })
            ).trim();
            if (rawUrl && looksLikeBrowserUrl(rawUrl)) {
              lease.url = rawUrl;
            }
            return redactBrowserUrl(rawUrl);
          });
          urlObservedViaCdp = true;
        } catch (err) {
          if (!(err instanceof CdpFallbackError)) {
            throw err;
          }
        }
      }
      if (!urlObservedViaCdp) {
        output = await this.withProfileLock(ctx.lockKey, async () => {
          if (await this.ensureLeaseTabFocusedOrEvict(lease, finalRunOpts)) {
            refsInvalidated = true;
          }
          const { stdout } = await this.runForLease(lease, ["get", "url"], finalRunOpts);
          const rawUrl = stdout.trim();
          if (rawUrl && looksLikeBrowserUrl(rawUrl)) {
            lease.url = rawUrl;
          }
          return redactBrowserUrl(rawUrl);
        });
      }
    }

    const postFinalPause = this.pausedLeases.get(lease.leaseId);
    if (postFinalPause) {
      return buildPausedResult(postFinalPause.takeoverId, runRes.opsExecuted);
    }

    const stateSummary: BrowserStateSummary = {
      ...(lease.url ? { currentUrl: redactBrowserUrl(lease.url) } : {}),
      ...(latestTabCount !== undefined ? { tabCount: latestTabCount } : {}),
      ...(observedPopups.length > 0 ? { newPopups: observedPopups } : {}),
      ...(latestDialogOpen !== undefined ? { dialogOpen: latestDialogOpen } : {}),
      refsInvalidated,
      paused: false,
      opsExecuted: runRes.opsExecuted,
      hotChannelOps,
      cliFallbackOps,
      durationMs: Math.max(0, Date.now() - ctx.startedAt),
    };

    return {
      leaseId: lease.leaseId,
      action: "script",
      ok: true,
      output,
      ...(finalScreenshot ? { screenshot: finalScreenshot } : {}),
      ...(keyframes.length > 0 ? { keyframes } : {}),
      ...(runRes.logs.length > 0 ? { logs: runRes.logs } : {}),
      ...(runRes.result !== undefined ? { result: runRes.result } : {}),
      stateSummary,
    };
  }

  private async ensureLeaseTabFocusedOrEvict(
    lease: InternalLease,
    runOpts?: BrowserCliRunOptions,
  ): Promise<boolean> {
    if (!this.leases.has(lease.leaseId)) {
      if (this.deadLeases.has(lease.leaseId)) {
        throw new BrowserGuardError(
          "BROWSER_LEASE_GONE",
          `Browser tab lease "${lease.leaseId}" is no longer valid (Chrome daemon exited or tab closed)`,
        );
      }
      throw new Error(`Unknown or released browser tab lease: ${lease.leaseId}`);
    }
    try {
      return await this.ensureLeaseTabFocused(lease, runOpts);
    } catch (err) {
      if (this.isDaemonOrTabGoneError(err)) {
        if (!lease.ephemeral) {
          const profileDir = join(this.profilesDir, lease.profileId);
          const alive = await this.probeDaemonRunning(lease.profileId, profileDir, runOpts);
          if (!alive) {
            this.evictProfileLeases(lease.profileId, true);
          } else {
            this.evictLease(lease, true);
          }
        } else {
          this.evictLease(lease, true);
        }
        throw new BrowserGuardError(
          "BROWSER_LEASE_GONE",
          `Browser tab lease "${lease.leaseId}" is gone: ${err instanceof Error ? err.message : String(err)}`,
        );
      }
      throw err;
    }
  }

  private async executeScriptOpOnLease(
    lease: InternalLease,
    op: BrowserScriptOpName,
    args: unknown[],
    ctx: {
      signal: AbortSignal;
      remainingMs: number;
      lockKey: string;
      keyframes: BrowserScreenshotPayload[];
      maxKeyframes: number;
      onRefsInvalidated: () => void;
      onHotOp: () => void;
      onCliFallbackOp: () => void;
      onContainment: (info: { newPopups: BrowserPopupDescriptor[]; tabCount?: number }) => void;
      onDialogOpen: (open: boolean) => void;
    },
  ): Promise<unknown> {
    if (op === "sleep") {
      return undefined;
    }

    if (op === "screenshot") {
      if (ctx.keyframes.length >= ctx.maxKeyframes) {
        throw new Error(
          `BROWSER_SCRIPT_SCREENSHOT_LIMIT: Maximum ${ctx.maxKeyframes} page.screenshot() keyframes allowed per script`,
        );
      }
      const rawOpts =
        args[0] && typeof args[0] === "object" && !Array.isArray(args[0])
          ? (args[0] as Record<string, unknown>)
          : {};
      const parsedFormat =
        rawOpts.format !== undefined ? BrowserScreenshotFormatSchema.parse(rawOpts.format) : undefined;
      const parsedCrop =
        rawOpts.crop !== undefined ? BrowserScreenshotCropSchema.parse(rawOpts.crop) : undefined;
      const quality =
        typeof rawOpts.quality === "number" && Number.isFinite(rawOpts.quality)
          ? Math.max(10, Math.min(100, Math.trunc(rawOpts.quality)))
          : undefined;
      const maxWidth =
        typeof rawOpts.maxWidth === "number" && Number.isFinite(rawOpts.maxWidth)
          ? Math.max(160, Math.min(4096, Math.trunc(rawOpts.maxWidth)))
          : undefined;
      const label =
        typeof rawOpts.label === "string" && rawOpts.label.trim().length > 0
          ? redactBrowserText(rawOpts.label.trim().slice(0, 120))
          : undefined;

      let usedHot = false;
      let shot: BrowserScreenshotPayload;
      if (this.cdpHotChannelEnabled && lease.targetId && !lease.inSubframe) {
        try {
          const cdpShot = await this.withSharedProfileRead(ctx.lockKey, lease.leaseId, async () => {
            if (!this.leases.has(lease.leaseId)) {
              throw new BrowserGuardError(
                "BROWSER_LEASE_GONE",
                `Browser tab lease "${lease.leaseId}" is no longer valid`,
              );
            }
            const handle = await this.resolveHotTabHandle(lease, {
              signal: ctx.signal,
              timeoutMs: Math.min(DEFAULT_CLI_TIMEOUT_MS, Math.max(1_000, ctx.remainingMs)),
            });
            return this.cdpPool.captureScreenshot(handle.conn, handle.sessionId, {
              format: parsedFormat,
              quality,
              maxWidth,
              fullPage: rawOpts.fullPage === true,
              crop: parsedCrop,
              compactToInlineBudget: true,
              signal: ctx.signal,
              timeoutMs: Math.min(DEFAULT_CLI_TIMEOUT_MS, Math.max(1_000, ctx.remainingMs)),
            });
          });
          usedHot = true;
          ctx.onHotOp();
          shot = {
            mimeType: cdpShot.mimeType,
            base64: cdpShot.base64,
            byteSize: cdpShot.byteSize,
            ...(label ? { label } : {}),
            ...(cdpShot.compacted ? { compacted: true } : {}),
          };
        } catch (err) {
          if (!(err instanceof CdpFallbackError)) {
            throw err;
          }
          shot = await this.captureLeaseScreenshotBestEffort(
            lease,
            ctx.lockKey,
            {
              format: parsedFormat,
              quality,
              maxWidth,
              fullPage: rawOpts.fullPage === true,
              crop: parsedCrop,
              label,
              compactToInlineBudget: true,
            },
            ctx.signal,
          );
          ctx.onCliFallbackOp();
        }
      } else {
        shot = await this.captureLeaseScreenshotBestEffort(
          lease,
          ctx.lockKey,
          {
            format: parsedFormat,
            quality,
            maxWidth,
            fullPage: rawOpts.fullPage === true,
            crop: parsedCrop,
            label,
            compactToInlineBudget: true,
          },
          ctx.signal,
        );
        ctx.onCliFallbackOp();
      }
      void usedHot;
      const index = ctx.keyframes.length;
      ctx.keyframes.push(shot);
      return {
        index,
        mimeType: shot.mimeType,
        byteSize: shot.byteSize,
        ...(shot.label ? { label: shot.label } : {}),
        ...(shot.compacted ? { compacted: true } : {}),
      };
    }

    if (op === "assert") {
      const spec =
        args[0] && typeof args[0] === "object" && !Array.isArray(args[0])
          ? (args[0] as {
              selector?: unknown;
              text?: unknown;
              url?: unknown;
              hidden?: unknown;
              timeoutMs?: unknown;
              message?: unknown;
            })
          : undefined;
      const customMsg =
        typeof args[1] === "string" && args[1].trim()
          ? args[1].trim()
          : typeof spec?.message === "string" && spec.message.trim()
            ? spec.message.trim()
            : undefined;
      if (!spec) {
        throw new Error(customMsg ? `Assertion failed: ${customMsg}` : "Assertion failed");
      }
      const assertTimeoutMs =
        typeof spec.timeoutMs === "number" && Number.isFinite(spec.timeoutMs)
          ? Math.max(1, Math.min(10_000, Math.trunc(spec.timeoutMs)))
          : 500;

      if (typeof spec.selector === "string" && spec.selector.trim()) {
        const state = spec.hidden === true ? "hidden" : "visible";
        try {
          await this.executeScriptOpOnLease(
            lease,
            "waitFor",
            [{ selector: spec.selector, state, timeoutMs: assertTimeoutMs }],
            ctx,
          );
          return true;
        } catch (err) {
          if (err instanceof BrowserGuardError || (err instanceof Error && err.name === "AbortError")) {
            throw err;
          }
          throw new Error(
            customMsg
              ? `Assertion failed: ${customMsg} (selector "${spec.selector}" not ${state})`
              : `Assertion failed: selector "${spec.selector}" not ${state}`,
          );
        }
      }
      if (typeof spec.text === "string" && spec.text.trim()) {
        try {
          await this.executeScriptOpOnLease(
            lease,
            "waitFor",
            [{ text: spec.text, timeoutMs: assertTimeoutMs }],
            ctx,
          );
          return true;
        } catch (err) {
          if (err instanceof BrowserGuardError || (err instanceof Error && err.name === "AbortError")) {
            throw err;
          }
          throw new Error(
            customMsg
              ? `Assertion failed: ${customMsg} (text "${spec.text}" not found)`
              : `Assertion failed: text "${spec.text}" not found`,
          );
        }
      }
      if (typeof spec.url === "string" && spec.url.trim()) {
        try {
          await this.executeScriptOpOnLease(
            lease,
            "waitFor",
            [{ url: spec.url, timeoutMs: assertTimeoutMs }],
            ctx,
          );
          return true;
        } catch (err) {
          if (err instanceof BrowserGuardError || (err instanceof Error && err.name === "AbortError")) {
            throw err;
          }
          throw new Error(
            customMsg
              ? `Assertion failed: ${customMsg} (url did not match "${spec.url}")`
              : `Assertion failed: url did not match "${spec.url}"`,
          );
        }
      }
      throw new Error("page.assert(spec) requires condition boolean or { selector | text | url }");
    }

    const opTimeoutMs = Math.min(DEFAULT_CLI_TIMEOUT_MS, Math.max(1_000, ctx.remainingMs));
    const runOpts: BrowserCliRunOptions = {
      signal: ctx.signal,
      timeoutMs: opTimeoutMs,
    };
    const cdpOpts = {
      signal: ctx.signal,
      timeoutMs: opTimeoutMs,
    };

    const canAttemptCdp = this.cdpHotChannelEnabled && Boolean(lease.targetId) && !lease.inSubframe;

    // ---------- 1. Tab-scoped Read-Only Hot Ops (Shared Profile Gate) ----------
    if (canAttemptCdp) {
      const trySharedHot = async <T>(
        fn: (handle: { conn: CdpBrowserConnection; sessionId: string; targetId: string }) => Promise<T>,
      ): Promise<{ ok: true; value: T } | { ok: false }> => {
        try {
          const value = await this.withSharedProfileRead(ctx.lockKey, lease.leaseId, async () => {
            if (!this.leases.has(lease.leaseId)) {
              throw new BrowserGuardError(
                "BROWSER_LEASE_GONE",
                `Browser tab lease "${lease.leaseId}" is no longer valid`,
              );
            }
            const handle = await this.resolveHotTabHandle(lease, cdpOpts);
            return fn(handle);
          });
          ctx.onHotOp();
          return { ok: true, value };
        } catch (err) {
          if (err instanceof CdpFallbackError) {
            return { ok: false };
          }
          throw err;
        }
      };

      if (op === "url") {
        const res = await trySharedHot(async (handle) => {
          const rawUrl = (
            await this.cdpPool.getUrl(handle.conn, handle.sessionId, handle.targetId, cdpOpts)
          ).trim();
          if (rawUrl && looksLikeBrowserUrl(rawUrl)) {
            if (lease.allowedDomains.length > 0 && !isUrlAllowedByDomains(rawUrl, lease.allowedDomains)) {
              await handle.conn
                .send("Page.navigate", { url: "about:blank" }, { sessionId: handle.sessionId, timeoutMs: 3_000 })
                .catch(() => undefined);
              lease.url = "about:blank";
              throw new BrowserGuardError(
                "BROWSER_DOMAIN_BLOCKED",
                `Navigation to "${redactBrowserUrl(rawUrl)}" blocked (outside allowedDomains [${lease.allowedDomains.join(", ")}])`,
              );
            }
            lease.url = rawUrl;
          }
          return redactBrowserUrl(rawUrl);
        });
        if (res.ok) return res.value;
      } else if (op === "extract") {
        const spec = BrowserExtractSpecSchema.parse(args[0]);
        const res = await trySharedHot(async (handle) => {
          const expr = buildControlledExtractExpression(spec);
          const rawRows = await this.cdpPool.evaluateValue<unknown>(
            handle.conn,
            handle.sessionId,
            expr,
            cdpOpts,
          );
          const rows = sanitizeExtractedRowValues(rawRows, spec);
          if (lease.allowedDomains.length > 0) {
            const info = await this.enforceCdpPostActionDomainContainment(
              lease,
              handle.conn,
              handle.sessionId,
              handle.targetId,
              null,
              cdpOpts,
            );
            ctx.onContainment(info);
          }
          return rows;
        });
        if (res.ok) return res.value;
      } else if (op === "text") {
        const target = typeof args[0] === "string" ? args[0] : "";
        if (!target) throw new Error("page.text(target) requires target selector/ref");
        if (this.isHotEligibleTargetForLease(lease, target)) {
          const safeTarget = assertNonFlagArg("get_text target", target);
          const res = await trySharedHot(async (handle) => {
            const text = isAgentBrowserRefTarget(safeTarget)
              ? await this.cdpPool.getTextByRef(handle.conn, handle.sessionId, safeTarget, cdpOpts)
              : isHotEligibleCssSelector(safeTarget)
                ? await this.cdpPool.getText(handle.conn, handle.sessionId, safeTarget, cdpOpts)
                : (
                    await this.cdpPool.getTextLocators(
                      handle.conn,
                      handle.sessionId,
                      [safeTarget],
                      cdpOpts,
                    )
                  ).text;
            if (lease.allowedDomains.length > 0) {
              const info = await this.enforceCdpPostActionDomainContainment(
                lease,
                handle.conn,
                handle.sessionId,
                handle.targetId,
                null,
                cdpOpts,
              );
              ctx.onContainment(info);
            }
            return redactBrowserText(text);
          });
          if (res.ok) return res.value;
        }
      } else if (op === "exists") {
        const selector = typeof args[0] === "string" ? args[0].trim() : "";
        if (!selector) throw new Error("page.exists(selector, timeoutMs?) requires a selector");
        if (isHotEligibleLocator(selector)) {
          const safeSel = assertNonFlagArg("exists selector", selector);
          const requestedTimeout =
            typeof args[1] === "number" && Number.isFinite(args[1])
              ? Math.max(1, Math.min(10_000, Math.trunc(args[1])))
              : 400;
          const effectiveTimeout = Math.max(1, Math.min(requestedTimeout, ctx.remainingMs));
          const res = await trySharedHot(async (handle) =>
            isHotEligibleCssSelector(safeSel)
              ? this.cdpPool.exists(handle.conn, handle.sessionId, safeSel, effectiveTimeout, {
                  signal: ctx.signal,
                })
              : (
                  await this.cdpPool.existsLocators(
                    handle.conn,
                    handle.sessionId,
                    [safeSel],
                    effectiveTimeout,
                    { signal: ctx.signal },
                  )
                ).found,
          );
          if (res.ok) return res.value;
        }
      } else if (op === "waitFor") {
        const opts =
          args[0] && typeof args[0] === "object"
            ? (args[0] as {
                selector?: unknown;
                text?: unknown;
                url?: unknown;
                load?: unknown;
                state?: unknown;
                timeoutMs?: unknown;
                fn?: unknown;
              })
            : undefined;
        if (!opts) throw new Error("page.waitFor(opts) requires an options object");
        if (opts.fn !== undefined) {
          throw new Error("BROWSER_SCRIPT_OP_FORBIDDEN: page.waitFor does not allow arbitrary fn evaluation");
        }
        const requestedTimeout =
          typeof opts.timeoutMs === "number" && Number.isFinite(opts.timeoutMs)
            ? Math.max(1, Math.min(30_000, Math.trunc(opts.timeoutMs)))
            : 10_000;
        const effectiveTimeout = Math.max(1, Math.min(requestedTimeout, ctx.remainingMs));

        let waitSpec:
          | { mode: "selector"; selector: string; state: "visible" | "hidden" | "attached" | "detached" }
          | { mode: "text"; text: string }
          | { mode: "url"; pattern: string }
          | { mode: "load"; loadState: "domcontentloaded" | "load" }
          | null = null;

        if (typeof opts.selector === "string" && opts.selector.trim()) {
          if (isHotEligibleLocator(opts.selector)) {
            const state =
              opts.state === "visible" ||
              opts.state === "hidden" ||
              opts.state === "attached" ||
              opts.state === "detached"
                ? opts.state
                : "visible";
            waitSpec = {
              mode: "selector",
              selector: assertNonFlagArg("wait selector", opts.selector),
              state,
            };
          }
        } else if (typeof opts.text === "string" && opts.text.trim()) {
          waitSpec = { mode: "text", text: assertNonFlagArg("wait text", opts.text) };
        } else if (typeof opts.url === "string" && opts.url.trim()) {
          waitSpec = { mode: "url", pattern: assertNonFlagArg("wait url pattern", opts.url) };
        } else if (opts.load === "domcontentloaded" || opts.load === "load") {
          waitSpec = { mode: "load", loadState: opts.load };
        }

        if (waitSpec) {
          const specRef = waitSpec;
          const res = await trySharedHot(async (handle) => {
            if (specRef.mode === "selector" && !isHotEligibleCssSelector(specRef.selector)) {
              await this.cdpPool.waitForLocators(
                handle.conn,
                handle.sessionId,
                [specRef.selector],
                specRef.state,
                effectiveTimeout,
                { signal: ctx.signal },
              );
            } else {
              await this.cdpPool.waitFor(
                handle.conn,
                handle.sessionId,
                handle.targetId,
                specRef,
                effectiveTimeout,
                { signal: ctx.signal },
              );
            }
            if (lease.allowedDomains.length > 0) {
              const info = await this.enforceCdpPostActionDomainContainment(
                lease,
                handle.conn,
                handle.sessionId,
                handle.targetId,
                null,
                cdpOpts,
              );
              ctx.onContainment(info);
            }
            return "OK";
          });
          if (res.ok) return res.value;
        }
      }
    }

    // ---------- 2. Exclusive Profile Gate (Hot Interactive Ops OR CLI Fallback) ----------
    return this.withProfileLock(ctx.lockKey, async () => {
      if (!this.leases.has(lease.leaseId)) {
        throw new BrowserGuardError(
          "BROWSER_LEASE_GONE",
          `Browser tab lease "${lease.leaseId}" is no longer valid`,
        );
      }

      if (canAttemptCdp) {
        try {
          const hotResult = await this.tryExecuteScriptInteractiveOpViaCdp(lease, op, args, {
            signal: ctx.signal,
            timeoutMs: opTimeoutMs,
            onContainment: ctx.onContainment,
            onDialogOpen: ctx.onDialogOpen,
          });
          if (hotResult.handled) {
            ctx.onHotOp();
            return hotResult.value;
          }
        } catch (err) {
          if (!(err instanceof CdpFallbackError)) {
            throw err;
          }
          // Fall through to CLI path cleanly
        }
      }

      // CLI Fallback Path (focuses tab on demand and counts cliFallbackOps)
      if (await this.ensureLeaseTabFocusedOrEvict(lease, runOpts)) {
        ctx.onRefsInvalidated();
      }
      ctx.onCliFallbackOp();

      const runInteractiveWithContainment = async (
        cliArgs: string[],
        extraOpts?: BrowserCliRunOptions,
      ): Promise<string> => {
        const preTabs =
          lease.allowedDomains.length > 0 ? await this.tryListRawTabsForLease(lease, runOpts) : null;
        const { stdout } = await this.runForLease(lease, cliArgs, { ...runOpts, ...extraOpts });
        if (lease.allowedDomains.length > 0) {
          const info = await this.enforcePostActionDomainContainment(lease, preTabs, runOpts);
          ctx.onContainment(info);
        }
        return redactBrowserText(stdout);
      };

      switch (op) {
        case "open": {
          const url = typeof args[0] === "string" ? args[0] : "";
          if (!url) throw new Error("page.open(url) requires a non-empty URL string");
          const safeUrl = assertSafeBrowserUrl("page.open URL", url);
          assertAllowedDomain(safeUrl, lease.allowedDomains);
          const preTabs =
            lease.allowedDomains.length > 0 ? await this.tryListRawTabsForLease(lease, runOpts) : null;
          await this.runForLease(lease, ["open", "--", safeUrl], runOpts);
          lease.url = safeUrl;
          lease.inSubframe = false;
          if (lease.allowedDomains.length > 0) {
            const info = await this.enforcePostActionDomainContainment(lease, preTabs, runOpts);
            ctx.onContainment(info);
          }
          return redactBrowserUrl(lease.url ?? safeUrl);
        }
        case "back":
          lease.inSubframe = false;
          return runInteractiveWithContainment(["back"]);
        case "forward":
          lease.inSubframe = false;
          return runInteractiveWithContainment(["forward"]);
        case "reload":
          lease.inSubframe = false;
          return runInteractiveWithContainment(["reload"]);
        case "url": {
          const { stdout } = await this.runForLease(lease, ["get", "url"], runOpts);
          const rawUrl = stdout.trim();
          if (rawUrl && looksLikeBrowserUrl(rawUrl)) {
            if (lease.allowedDomains.length > 0 && !isUrlAllowedByDomains(rawUrl, lease.allowedDomains)) {
              await this.runForLease(lease, ["open", "--", "about:blank"], runOpts).catch(() => undefined);
              lease.url = "about:blank";
              throw new BrowserGuardError(
                "BROWSER_DOMAIN_BLOCKED",
                `Navigation to "${redactBrowserUrl(rawUrl)}" blocked (outside allowedDomains [${lease.allowedDomains.join(", ")}])`,
              );
            }
            lease.url = rawUrl;
          }
          return redactBrowserUrl(rawUrl);
        }
        case "click": {
          const target = typeof args[0] === "string" ? args[0] : "";
          if (!target) throw new Error("page.click(target) requires target ref/selector");
          return runInteractiveWithContainment(["click", "--", assertNonFlagArg("click target", target)]);
        }
        case "dblclick": {
          const target = typeof args[0] === "string" ? args[0] : "";
          if (!target) throw new Error("page.dblclick(target) requires target ref/selector");
          return runInteractiveWithContainment([
            "dblclick",
            "--",
            assertNonFlagArg("dblclick target", target),
          ]);
        }
        case "hover": {
          const target = typeof args[0] === "string" ? args[0] : "";
          if (!target) throw new Error("page.hover(target) requires target ref/selector");
          return runInteractiveWithContainment(["hover", "--", assertNonFlagArg("hover target", target)]);
        }
        case "fill": {
          const target = typeof args[0] === "string" ? args[0] : "";
          const value = args[1] === undefined || args[1] === null ? "" : String(args[1]);
          if (!target) throw new Error("page.fill(target, value) requires target ref/selector");
          const safeTarget = assertNonFlagArg("fill target", target);
          const preTabs =
            lease.allowedDomains.length > 0 ? await this.tryListRawTabsForLease(lease, runOpts) : null;
          try {
            const { stdout } = await this.runForLease(lease, ["batch", "--json", "--omit-command"], {
              ...runOpts,
              stdin: JSON.stringify([["fill", safeTarget, "--", value]]),
            });
            if (this.hasBatchFailure(stdout)) {
              throw new Error("Browser fill action failed");
            }
          } catch (err) {
            if (err instanceof BrowserGuardError) throw err;
            throw sanitizeInsertTextError(err, value);
          }
          if (lease.allowedDomains.length > 0) {
            const info = await this.enforcePostActionDomainContainment(lease, preTabs, runOpts);
            ctx.onContainment(info);
          }
          return true;
        }
        case "insertText": {
          const value = args[0] === undefined || args[0] === null ? "" : String(args[0]);
          const preTabs =
            lease.allowedDomains.length > 0 ? await this.tryListRawTabsForLease(lease, runOpts) : null;
          try {
            const { stdout } = await this.runForLease(lease, ["batch", "--json", "--omit-command"], {
              ...runOpts,
              stdin: JSON.stringify([["keyboard", "inserttext", "--", value]]),
            });
            if (this.hasBatchFailure(stdout)) {
              throw new Error("Browser text input failed");
            }
          } catch (err) {
            if (err instanceof BrowserGuardError) throw err;
            throw sanitizeInsertTextError(err, value);
          }
          if (lease.allowedDomains.length > 0) {
            const info = await this.enforcePostActionDomainContainment(lease, preTabs, runOpts);
            ctx.onContainment(info);
          }
          return true;
        }
        case "press": {
          const key = typeof args[0] === "string" ? args[0] : "";
          if (!key) throw new Error("page.press(key) requires a key name");
          return runInteractiveWithContainment(["press", "--", assertNonFlagArg("press key", key)]);
        }
        case "select": {
          const target = typeof args[0] === "string" ? args[0] : "";
          const value = args[1] === undefined || args[1] === null ? undefined : String(args[1]);
          const opts =
            args[2] && typeof args[2] === "object" ? (args[2] as { by?: unknown }) : undefined;
          if (!target || value === undefined) {
            throw new Error("page.select(target, value, opts?) requires target and value");
          }
          const safeTarget = assertNonFlagArg("select target", target);
          const by = opts?.by === "label" ? "label" : "value";
          return runInteractiveWithContainment(["select", safeTarget, "--by", by, "--", value]);
        }
        case "scroll": {
          const opts =
            args[0] && typeof args[0] === "object"
              ? (args[0] as {
                  direction?: unknown;
                  amount?: unknown;
                  selector?: unknown;
                  target?: unknown;
                })
              : undefined;
          if (!opts) throw new Error("page.scroll(opts) requires an options object");
          const dir =
            opts.direction === "up" ||
            opts.direction === "down" ||
            opts.direction === "left" ||
            opts.direction === "right"
              ? opts.direction
              : undefined;
          if (dir) {
            const rawAmt = typeof opts.amount === "number" && Number.isFinite(opts.amount) ? opts.amount : 500;
            const amount = Math.max(1, Math.min(20_000, Math.trunc(rawAmt)));
            const cliArgs = ["scroll", dir, String(amount)];
            const sel =
              typeof opts.selector === "string"
                ? opts.selector
                : typeof opts.target === "string"
                  ? opts.target
                  : undefined;
            if (sel) {
              cliArgs.push("--selector", assertNonFlagArg("scroll selector", sel));
            }
            return runInteractiveWithContainment(cliArgs);
          }
          const target =
            typeof opts.target === "string"
              ? opts.target
              : typeof opts.selector === "string"
                ? opts.selector
                : "";
          if (!target) {
            throw new Error("page.scroll(opts) requires either direction or target/selector");
          }
          return runInteractiveWithContainment([
            "scrollintoview",
            "--",
            assertNonFlagArg("scroll target", target),
          ]);
        }
        case "waitFor": {
          const opts =
            args[0] && typeof args[0] === "object"
              ? (args[0] as {
                  selector?: unknown;
                  text?: unknown;
                  url?: unknown;
                  load?: unknown;
                  state?: unknown;
                  timeoutMs?: unknown;
                  fn?: unknown;
                })
              : undefined;
          if (!opts) throw new Error("page.waitFor(opts) requires an options object");
          if (opts.fn !== undefined) {
            throw new Error("BROWSER_SCRIPT_OP_FORBIDDEN: page.waitFor does not allow arbitrary fn evaluation");
          }
          const requestedTimeout =
            typeof opts.timeoutMs === "number" && Number.isFinite(opts.timeoutMs)
              ? Math.max(1, Math.min(30_000, Math.trunc(opts.timeoutMs)))
              : 10_000;
          const effectiveTimeout = Math.max(1, Math.min(requestedTimeout, ctx.remainingMs));
          let cliArgs: string[];
          if (typeof opts.selector === "string" && opts.selector.trim()) {
            cliArgs = ["wait", assertNonFlagArg("wait selector", opts.selector)];
            if (
              opts.state === "visible" ||
              opts.state === "hidden" ||
              opts.state === "attached" ||
              opts.state === "detached"
            ) {
              cliArgs.push("--state", opts.state);
            }
            cliArgs.push("--timeout", String(effectiveTimeout));
          } else if (typeof opts.text === "string" && opts.text.trim()) {
            cliArgs = [
              "wait",
              "--text",
              assertNonFlagArg("wait text", opts.text),
              "--timeout",
              String(effectiveTimeout),
            ];
          } else if (typeof opts.url === "string" && opts.url.trim()) {
            cliArgs = [
              "wait",
              "--url",
              assertNonFlagArg("wait url pattern", opts.url),
              "--timeout",
              String(effectiveTimeout),
            ];
          } else if (
            opts.load === "domcontentloaded" ||
            opts.load === "load" ||
            opts.load === "networkidle"
          ) {
            cliArgs = ["wait", "--load", opts.load, "--timeout", String(effectiveTimeout)];
          } else {
            throw new Error("page.waitFor(opts) requires one of selector, text, url, or load");
          }
          return runInteractiveWithContainment(cliArgs, {
            timeoutMs: Math.max(DEFAULT_CLI_TIMEOUT_MS, effectiveTimeout + 5_000),
          });
        }
        case "exists": {
          const selector = typeof args[0] === "string" ? args[0].trim() : "";
          if (!selector) throw new Error("page.exists(selector, timeoutMs?) requires a selector");
          const safeSel = assertNonFlagArg("exists selector", selector);
          const requestedTimeout =
            typeof args[1] === "number" && Number.isFinite(args[1])
              ? Math.max(1, Math.min(10_000, Math.trunc(args[1])))
              : 400;
          const effectiveTimeout = Math.max(1, Math.min(requestedTimeout, ctx.remainingMs));
          try {
            await this.runForLease(
              lease,
              ["wait", safeSel, "--state", "visible", "--timeout", String(effectiveTimeout)],
              {
                signal: ctx.signal,
                timeoutMs: Math.max(5_000, effectiveTimeout + 3_000),
              },
            );
            return true;
          } catch (err) {
            if (
              err instanceof BrowserGuardError ||
              (err instanceof Error && err.name === "AbortError") ||
              this.pausedLeases.has(lease.leaseId) ||
              this.isDaemonOrTabGoneError(err)
            ) {
              throw err;
            }
            return false;
          }
        }
        case "frame": {
          const target = typeof args[0] === "string" && args[0].trim() ? args[0].trim() : "main";
          const cliArgs =
            target === "main" ? ["frame", "main"] : ["frame", assertNonFlagArg("frame target", target)];
          const out = await runInteractiveWithContainment(cliArgs);
          lease.inSubframe = target !== "main";
          return out;
        }
        case "dialog": {
          const dialogAction =
            args[0] === "accept" || args[0] === "dismiss" || args[0] === "status"
              ? args[0]
              : "status";
          if (dialogAction === "status") {
            const { stdout } = await this.runForLease(lease, ["dialog", "status", "--json"], runOpts);
            const parsed = tryParseJson(stdout);
            if (parsed && typeof parsed === "object") {
              const obj = parsed as {
                open?: unknown;
                hasDialog?: unknown;
                data?: { open?: unknown; hasDialog?: unknown };
              };
              const flag = obj.data?.open ?? obj.data?.hasDialog ?? obj.open ?? obj.hasDialog;
              if (typeof flag === "boolean") {
                ctx.onDialogOpen(flag);
              }
            }
            return redactBrowserText(stdout);
          }
          const cliArgs = ["dialog", dialogAction];
          if (dialogAction === "accept" && args[1] !== undefined && args[1] !== null) {
            cliArgs.push(assertNonFlagArg("dialog prompt value", String(args[1])));
          }
          return runInteractiveWithContainment(cliArgs);
        }
        case "snapshot": {
          const opts =
            args[0] && typeof args[0] === "object"
              ? (args[0] as { delta?: unknown; selector?: unknown })
              : undefined;
          const cliArgs = ["snapshot", "-i"];
          if (opts?.delta === true) cliArgs.push("--delta");
          if (typeof opts?.selector === "string" && opts.selector.trim()) {
            cliArgs.push("-s", assertNonFlagArg("snapshot selector", opts.selector));
          }
          const { stdout } = await this.runForLease(lease, cliArgs, runOpts);
          await this.cacheSnapshotRefsBestEffort(lease, stdout, { signal: ctx.signal });
          if (lease.allowedDomains.length > 0) {
            const info = await this.enforcePostActionDomainContainment(lease, null, runOpts);
            ctx.onContainment(info);
          }
          return redactBrowserText(stdout);
        }
        case "text": {
          const target = typeof args[0] === "string" ? args[0] : "";
          if (!target) throw new Error("page.text(target) requires target selector/ref");
          const { stdout } = await this.runForLease(
            lease,
            ["get", "text", assertNonFlagArg("get_text target", target)],
            runOpts,
          );
          if (lease.allowedDomains.length > 0) {
            const info = await this.enforcePostActionDomainContainment(lease, null, runOpts);
            ctx.onContainment(info);
          }
          return redactBrowserText(stdout);
        }
        case "extract": {
          const rawSpec = args[0];
          const spec = BrowserExtractSpecSchema.parse(rawSpec);
          const rows = await this.executeExtractOnLease(lease, spec, runOpts);
          if (lease.allowedDomains.length > 0) {
            const info = await this.enforcePostActionDomainContainment(lease, null, runOpts);
            ctx.onContainment(info);
          }
          return rows;
        }
      }
    });
  }

  private async tryExecuteScriptInteractiveOpViaCdp(
    lease: InternalLease,
    op: BrowserScriptOpName,
    args: unknown[],
    ctx: {
      signal: AbortSignal;
      timeoutMs: number;
      onContainment: (info: { newPopups: BrowserPopupDescriptor[]; tabCount?: number }) => void;
      onDialogOpen: (open: boolean) => void;
    },
  ): Promise<{ handled: true; value: unknown } | { handled: false }> {
    const cdpOpts = { signal: ctx.signal, timeoutMs: ctx.timeoutMs };

    const isEligible = (() => {
      switch (op) {
        case "open":
        case "back":
        case "forward":
        case "reload":
        case "insertText":
        case "press":
        case "dialog":
          return true;
        case "click":
        case "dblclick":
        case "hover":
        case "fill":
        case "select":
          return typeof args[0] === "string" && this.isHotEligibleTargetForLease(lease, args[0]);
        case "scroll": {
          const opts =
            args[0] && typeof args[0] === "object"
              ? (args[0] as { direction?: unknown; selector?: unknown; target?: unknown })
              : undefined;
          if (!opts) return false;
          if (opts.direction) {
            const sel =
              typeof opts.selector === "string"
                ? opts.selector
                : typeof opts.target === "string"
                  ? opts.target
                  : undefined;
            return sel ? this.isHotEligibleTargetForLease(lease, sel) : true;
          }
          const target =
            typeof opts.target === "string"
              ? opts.target
              : typeof opts.selector === "string"
                ? opts.selector
                : "";
          return this.isHotEligibleTargetForLease(lease, target);
        }
        default:
          return false;
      }
    })();

    if (!isEligible) {
      return { handled: false };
    }

    // Validate scheme & domain BEFORE touching CDP for `open`
    let safeOpenUrl: string | undefined;
    if (op === "open") {
      const url = typeof args[0] === "string" ? args[0] : "";
      if (!url) throw new Error("page.open(url) requires a non-empty URL string");
      safeOpenUrl = assertSafeBrowserUrl("page.open URL", url);
      assertAllowedDomain(safeOpenUrl, lease.allowedDomains);
    }

    const handle = await this.resolveHotTabHandle(lease, cdpOpts);
    const needsContainment = lease.allowedDomains.length > 0;
    const preTargetIds = needsContainment
      ? new Set((await this.cdpPool.getPageTargets(handle.conn, cdpOpts)).map((t) => t.targetId))
      : null;

    const finishWithContainment = async <T>(value: T): Promise<{ handled: true; value: T }> => {
      if (needsContainment) {
        const info = await this.enforceCdpPostActionDomainContainment(
          lease,
          handle.conn,
          handle.sessionId,
          handle.targetId,
          preTargetIds,
          cdpOpts,
        );
        ctx.onContainment(info);
      }
      return { handled: true, value };
    };

    switch (op) {
      case "open": {
        await this.cdpPool.navigate(handle.conn, handle.sessionId, safeOpenUrl!, cdpOpts);
        lease.url = safeOpenUrl!;
        lease.inSubframe = false;
        this.recordLeaseTrajectory(lease.leaseId, { op: "open", url: safeOpenUrl! });
        const result = await finishWithContainment(redactBrowserUrl(lease.url));
        return { handled: true, value: redactBrowserUrl(lease.url ?? result.value) };
      }
      case "back":
        await this.cdpPool.navigateHistory(handle.conn, handle.sessionId, -1, cdpOpts);
        lease.inSubframe = false;
        return finishWithContainment("OK");
      case "forward":
        await this.cdpPool.navigateHistory(handle.conn, handle.sessionId, 1, cdpOpts);
        lease.inSubframe = false;
        return finishWithContainment("OK");
      case "reload":
        await this.cdpPool.reload(handle.conn, handle.sessionId, cdpOpts);
        lease.inSubframe = false;
        return finishWithContainment("OK");
      case "click":
      case "dblclick":
      case "hover": {
        const target = String(args[0] ?? "");
        const safeTarget = assertNonFlagArg(`${op} target`, target);
        const res = isAgentBrowserRefTarget(safeTarget)
          ? await this.cdpPool.pointerActionByRef(
              handle.conn,
              handle.sessionId,
              safeTarget,
              op,
              { ...cdpOpts, inputMode: lease.inputMode },
            )
          : isHotEligibleCssSelector(safeTarget)
            ? await this.cdpPool.pointerAction(
                handle.conn,
                handle.sessionId,
                safeTarget,
                op,
                { ...cdpOpts, inputMode: lease.inputMode },
              )
            : await this.cdpPool.pointerActionLocators(
                handle.conn,
                handle.sessionId,
                [safeTarget],
                op,
                { ...cdpOpts, inputMode: lease.inputMode },
              );
        this.recordLeaseTrajectory(lease.leaseId, {
          op,
          locators: [...(res.stableLocators ?? []), ...(isAgentBrowserRefTarget(safeTarget) ? [] : [safeTarget])],
          rawTarget: safeTarget,
        });
        return finishWithContainment("OK");
      }
      case "fill": {
        const target = String(args[0] ?? "");
        const safeTarget = assertNonFlagArg("fill target", target);
        const value = args[1] === undefined || args[1] === null ? "" : String(args[1]);
        try {
          const res = isAgentBrowserRefTarget(safeTarget)
            ? await this.cdpPool.fillByRef(
                handle.conn,
                handle.sessionId,
                safeTarget,
                value,
                cdpOpts,
              )
            : isHotEligibleCssSelector(safeTarget)
              ? await this.cdpPool.fill(
                  handle.conn,
                  handle.sessionId,
                  safeTarget,
                  value,
                  cdpOpts,
                )
              : await this.cdpPool.fillLocators(
                  handle.conn,
                  handle.sessionId,
                  [safeTarget],
                  value,
                  cdpOpts,
                );
          this.recordLeaseTrajectory(lease.leaseId, {
            op: "fill",
            locators: [...(res.stableLocators ?? []), ...(isAgentBrowserRefTarget(safeTarget) ? [] : [safeTarget])],
            rawTarget: safeTarget,
            value,
            isPasswordInput: res.isPasswordInput,
            inputHint: res.inputNameHint,
          });
        } catch (err) {
          if (err instanceof CdpFallbackError || err instanceof BrowserGuardError) throw err;
          throw sanitizeInsertTextError(err, value);
        }
        return finishWithContainment(true);
      }
      case "insertText": {
        const value = args[0] === undefined || args[0] === null ? "" : String(args[0]);
        try {
          await this.cdpPool.insertText(handle.conn, handle.sessionId, value, cdpOpts);
          this.recordLeaseTrajectory(lease.leaseId, { op: "insert_text", value });
        } catch (err) {
          if (err instanceof CdpFallbackError || err instanceof BrowserGuardError) throw err;
          throw sanitizeInsertTextError(err, value);
        }
        return finishWithContainment(true);
      }
      case "press": {
        const key = typeof args[0] === "string" ? args[0] : "";
        if (!key) throw new Error("page.press(key) requires a key name");
        const safeKey = assertNonFlagArg("press key", key);
        await this.cdpPool.press(handle.conn, handle.sessionId, safeKey, cdpOpts);
        this.recordLeaseTrajectory(lease.leaseId, { op: "press", value: safeKey });
        return finishWithContainment("OK");
      }
      case "select": {
        const target = String(args[0] ?? "");
        const value = args[1] === undefined || args[1] === null ? undefined : String(args[1]);
        const opts =
          args[2] && typeof args[2] === "object" ? (args[2] as { by?: unknown }) : undefined;
        if (!target || value === undefined) {
          throw new Error("page.select(target, value, opts?) requires target and value");
        }
        const safeTarget = assertNonFlagArg("select target", target);
        const by = opts?.by === "label" ? "label" : "value";
        const res = isAgentBrowserRefTarget(safeTarget)
          ? await this.cdpPool.selectByRef(
              handle.conn,
              handle.sessionId,
              safeTarget,
              value,
              by,
              cdpOpts,
            )
          : isHotEligibleCssSelector(safeTarget)
            ? await this.cdpPool.select(
                handle.conn,
                handle.sessionId,
                safeTarget,
                value,
                by,
                cdpOpts,
              )
            : await this.cdpPool.selectLocators(
                handle.conn,
                handle.sessionId,
                [safeTarget],
                value,
                by,
                cdpOpts,
              );
        this.recordLeaseTrajectory(lease.leaseId, {
          op: "select",
          locators: [...(res.stableLocators ?? []), ...(isAgentBrowserRefTarget(safeTarget) ? [] : [safeTarget])],
          rawTarget: safeTarget,
          value,
          by,
        });
        return finishWithContainment("OK");
      }
      case "scroll": {
        const opts = args[0] as {
          direction?: unknown;
          amount?: unknown;
          selector?: unknown;
          target?: unknown;
        };
        const dir =
          opts.direction === "up" ||
          opts.direction === "down" ||
          opts.direction === "left" ||
          opts.direction === "right"
            ? opts.direction
            : undefined;
        if (dir) {
          const rawAmt = typeof opts.amount === "number" && Number.isFinite(opts.amount) ? opts.amount : 500;
          const amount = Math.max(1, Math.min(20_000, Math.trunc(rawAmt)));
          const sel =
            typeof opts.selector === "string"
              ? opts.selector
              : typeof opts.target === "string"
                ? opts.target
                : undefined;
          if (sel && isAgentBrowserRefTarget(sel)) {
            await this.cdpPool.scrollByRef(
              handle.conn,
              handle.sessionId,
              assertNonFlagArg("scroll selector", sel),
              { direction: dir, amount },
              cdpOpts,
            );
          } else if (sel && !isHotEligibleCssSelector(sel)) {
            await this.cdpPool.scrollLocators(
              handle.conn,
              handle.sessionId,
              {
                direction: dir,
                amount,
                locators: [assertNonFlagArg("scroll selector", sel)],
              },
              cdpOpts,
            );
          } else {
            await this.cdpPool.scroll(
              handle.conn,
              handle.sessionId,
              {
                direction: dir,
                amount,
                ...(sel ? { selector: assertNonFlagArg("scroll selector", sel) } : {}),
              },
              cdpOpts,
            );
          }
        } else {
          const target =
            typeof opts.target === "string"
              ? opts.target
              : typeof opts.selector === "string"
                ? opts.selector
                : "";
          const safeTarget = assertNonFlagArg("scroll target", target);
          if (isAgentBrowserRefTarget(safeTarget)) {
            await this.cdpPool.scrollByRef(handle.conn, handle.sessionId, safeTarget, undefined, cdpOpts);
          } else if (isHotEligibleCssSelector(safeTarget)) {
            await this.cdpPool.scroll(handle.conn, handle.sessionId, { target: safeTarget }, cdpOpts);
          } else {
            await this.cdpPool.scrollLocators(
              handle.conn,
              handle.sessionId,
              { locators: [safeTarget] },
              cdpOpts,
            );
          }
        }
        return finishWithContainment("OK");
      }
      case "dialog": {
        const dialogAction =
          args[0] === "accept" || args[0] === "dismiss" || args[0] === "status"
            ? args[0]
            : "status";
        const res = await this.cdpPool.dialog(
          handle.conn,
          handle.sessionId,
          dialogAction,
          dialogAction === "accept" && args[1] !== undefined && args[1] !== null
            ? assertNonFlagArg("dialog prompt value", String(args[1]))
            : undefined,
          cdpOpts,
        );
        if (dialogAction === "status") {
          ctx.onDialogOpen(res.open);
          return {
            handled: true,
            value: redactBrowserText(JSON.stringify({ open: res.open, dialog: res.dialog ?? null })),
          };
        }
        return finishWithContainment("OK");
      }
      default:
        return { handled: false };
    }
  }

  private async waitForInitialTabNavigation(
    getUrl: () => Promise<{ stdout: string; stderr: string }>,
    getReadyState: () => Promise<{ stdout: string; stderr: string }>,
    waitUrl: () => Promise<unknown>,
    waitDomReady: () => Promise<unknown>,
  ): Promise<string | null> {
    // `agent-browser tab new -- <url>` is fire-and-forget (CDP Target.createTarget) and can
    // return while the new tab is still on `about:blank` or mid-load (especially on busy
    // Windows CI runners or slower servers). Only invoke `wait` when the tab is still on
    // `about:blank` or `document.readyState === "loading"` so already-loaded pages and
    // mock executors incur zero extra `wait` calls.
    const urlRes = await getUrl().catch(() => null);
    const currentUrl = urlRes?.stdout.trim() ?? "";
    if (/^about:blank$/i.test(currentUrl)) {
      await waitUrl().catch(() => undefined);
      await waitDomReady().catch(() => undefined);
      const afterRes = await getUrl().catch(() => null);
      const afterUrl = afterRes?.stdout.trim() ?? "";
      return afterUrl && looksLikeBrowserUrl(afterUrl) ? afterUrl : null;
    }
    if (looksLikeBrowserUrl(currentUrl)) {
      const stateRes = await getReadyState().catch(() => null);
      if (/^\s*["']?loading["']?\s*$/im.test(stateRes?.stdout ?? "")) {
        await waitDomReady().catch(() => undefined);
      }
      return currentUrl;
    }
    return null;
  }

  private async ensureLeaseTabFocused(
    lease: InternalLease,
    runOpts?: BrowserCliRunOptions,
  ): Promise<boolean> {
    const prevActive = this.activeTabBySession.get(lease.sessionName);
    if (prevActive === lease.label) {
      return false;
    }
    this.activeTabBySession.delete(lease.sessionName);
    await this.runForLease(lease, ["tab", lease.label], runOpts);
    this.activeTabBySession.set(lease.sessionName, lease.label);
    return true;
  }

  private syncActiveTabFromRawTabs(profileKey: string, rawTabs: RawAgentBrowserTab[]): void {
    if (rawTabs.length === 0) return;
    const activeRaw = rawTabs.find((t) => Boolean(t.active));
    if (!activeRaw) return;
    const sessionName = this.getSessionName(profileKey);
    const matched = [...this.leases.values()].find(
      (l) =>
        !l.ephemeral &&
        l.profileId === profileKey &&
        ((activeRaw.label && l.label === activeRaw.label) ||
          (activeRaw.targetId && l.targetId && l.targetId === activeRaw.targetId)),
    );
    if (matched) {
      this.activeTabBySession.set(sessionName, matched.label);
    } else {
      this.activeTabBySession.delete(sessionName);
    }
  }

  private parseRawTabs(stdout: string): RawAgentBrowserTab[] | null {
    const parsed = tryParseJson(stdout);
    if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) return null;
    const obj = parsed as {
      success?: boolean;
      data?: { tabs?: unknown } | null;
      tabs?: unknown;
    };
    if (obj.success === false) return null;
    const tabs = obj.data?.tabs ?? obj.tabs;
    if (!Array.isArray(tabs)) return null;
    return tabs.filter((t): t is RawAgentBrowserTab => Boolean(t && typeof t === "object"));
  }

  private async tryListRawTabs(
    profileKey: string,
    profileDir: string,
    runOpts?: BrowserCliRunOptions,
  ): Promise<RawAgentBrowserTab[] | null> {
    try {
      const { stdout } = await this.runForProfile(
        profileKey,
        profileDir,
        ["tab", "list", "--json"],
        undefined,
        runOpts,
      );
      return this.parseRawTabs(stdout);
    } catch {
      return null;
    }
  }

  private async tryListRawTabsEphemeral(
    sessionName: string,
    allowedDomains: string[],
    runOpts?: BrowserCliRunOptions,
  ): Promise<RawAgentBrowserTab[] | null> {
    try {
      const { stdout } = await this.runForEphemeral(
        sessionName,
        allowedDomains,
        ["tab", "list", "--json"],
        runOpts,
      );
      return this.parseRawTabs(stdout);
    } catch {
      return null;
    }
  }

  private async tryListRawTabsForLease(
    lease: InternalLease,
    runOpts?: BrowserCliRunOptions,
  ): Promise<RawAgentBrowserTab[] | null> {
    if (lease.ephemeral) {
      return this.tryListRawTabsEphemeral(lease.sessionName, lease.allowedDomains, runOpts);
    }
    return this.tryListRawTabs(lease.profileId, join(this.profilesDir, lease.profileId), runOpts);
  }

  private async enforcePostActionDomainContainment(
    lease: InternalLease,
    preActionTabs: RawAgentBrowserTab[] | null,
    runOpts?: BrowserCliRunOptions,
  ): Promise<{ newPopups: BrowserPopupDescriptor[]; tabCount?: number }> {
    const newPopups: BrowserPopupDescriptor[] = [];
    let tabCount: number | undefined;

    // 1. Check the leased tab's current URL after navigation/interaction
    const urlRes = await this.runForLease(lease, ["get", "url"], runOpts).catch(() => null);
    const currentUrl = urlRes?.stdout.trim();
    if (currentUrl && looksLikeBrowserUrl(currentUrl)) {
      if (!isUrlAllowedByDomains(currentUrl, lease.allowedDomains)) {
        await this.runForLease(lease, ["open", "--", "about:blank"], runOpts).catch(() => undefined);
        lease.url = "about:blank";
        throw new BrowserGuardError(
          "BROWSER_DOMAIN_BLOCKED",
          `Navigation to "${redactBrowserUrl(currentUrl)}" blocked (outside allowedDomains [${lease.allowedDomains.join(", ")}])`,
        );
      }
      lease.url = currentUrl;
    }

    // 2. Detect & close any newly opened cross-origin popup tabs outside allowedDomains
    if (preActionTabs !== null) {
      const knownTabKeys = new Set<string>();
      for (const tab of preActionTabs) {
        if (tab.targetId) knownTabKeys.add(tab.targetId);
        if (tab.tabId) knownTabKeys.add(tab.tabId);
      }
      const knownLeaseLabels = new Set<string>(
        [...this.leases.values()]
          .filter((l) => l.sessionName === lease.sessionName)
          .map((l) => l.label),
      );

      const postActionTabs = (await this.tryListRawTabsForLease(lease, runOpts)) ?? [];
      tabCount = postActionTabs.length;
      for (const tab of postActionTabs) {
        const isKnown =
          (tab.targetId && knownTabKeys.has(tab.targetId)) ||
          (tab.tabId && knownTabKeys.has(tab.tabId)) ||
          (tab.label && knownLeaseLabels.has(tab.label));
        if (isKnown) continue;

        const tabUrl = (tab.url ?? "").trim();
        const isDisallowedOrOpaquePopup =
          !tabUrl ||
          tabUrl === "about:blank" ||
          !isUrlAllowedByDomains(tabUrl, lease.allowedDomains);
        if (isDisallowedOrOpaquePopup) {
          const handle = tab.targetId || tab.tabId || tab.label;
          this.activeTabBySession.delete(lease.sessionName);
          if (handle) {
            await this.runForLease(lease, ["tab", "close", handle], runOpts).catch(() => undefined);
          }
          await this.runForLease(lease, ["tab", lease.label], runOpts)
            .then(() => {
              this.activeTabBySession.set(lease.sessionName, lease.label);
            })
            .catch(() => undefined);
          throw new BrowserGuardError(
            "BROWSER_DOMAIN_BLOCKED",
            `Popup tab "${redactBrowserUrl(tabUrl || "about:blank")}" blocked (outside allowedDomains [${lease.allowedDomains.join(", ")}])`,
          );
        }

        newPopups.push({
          ...(tab.targetId ? { targetId: tab.targetId } : {}),
          ...(tab.label ? { label: tab.label } : {}),
          url: redactBrowserUrl(tabUrl),
        });
      }
    }

    return {
      newPopups,
      ...(tabCount !== undefined ? { tabCount } : {}),
    };
  }

  private projectNetworkRequests(
    stdout: string,
    limit: number,
  ): { projected: BrowserNetworkRequestSummary[]; cleared: boolean } {
    const parsed = tryParseJson(stdout);
    if (!parsed || typeof parsed !== "object") {
      return { projected: [], cleared: false };
    }
    const envelope = parsed as {
      data?: { requests?: unknown; cleared?: boolean };
      requests?: unknown;
      cleared?: boolean;
    };
    const data = envelope.data ?? envelope;
    const cleared = data.cleared === true;
    const rawList = Array.isArray(data.requests) ? (data.requests as RawNetworkRequest[]) : [];
    const sliced = rawList.slice(-limit);
    const projected: BrowserNetworkRequestSummary[] = [];

    for (let i = 0; i < sliced.length; i++) {
      const req = sliced[i];
      if (!req || typeof req !== "object") continue;
      const status =
        typeof req.status === "number" && Number.isFinite(req.status) && req.status >= 0
          ? Math.trunc(req.status)
          : null;
      const durationMs =
        typeof req.durationMs === "number" && Number.isFinite(req.durationMs) && req.durationMs >= 0
          ? req.durationMs
          : null;
      const candidate = {
        id: String(req.requestId ?? req.id ?? `req_${i}`),
        method: String(req.method || "GET"),
        url: redactBrowserUrl(String(req.url ?? "")),
        ...(status !== null ? { status } : {}),
        ...(typeof req.resourceType === "string" ? { resourceType: req.resourceType } : {}),
        ...(durationMs !== null ? { durationMs } : {}),
        ...(typeof req.failed === "boolean"
          ? { failed: req.failed }
          : status !== null && status >= 400
            ? { failed: true }
            : {}),
      };
      projected.push(BrowserNetworkRequestSummarySchema.parse(candidate));
    }

    return { projected, cleared };
  }

  private async getStreamStatus(
    profileKey: string,
    profileDir: string,
  ): Promise<{ enabled?: boolean; port?: number }> {
    const { stdout } = await this.runForProfile(profileKey, profileDir, [
      "stream",
      "status",
      "--json",
    ]);
    return unwrapAgentBrowserJson<{ enabled?: boolean; port?: number }>(stdout);
  }

  private async runForProfile(
    profileKey: string,
    profileDir: string,
    args: string[],
    env?: NodeJS.ProcessEnv,
    runOpts?: BrowserCliRunOptions,
  ): Promise<{ stdout: string; stderr: string }> {
    // STRICT: NEVER pass --allowed-domains or AGENT_BROWSER_ALLOWED_DOMAINS with --profile or attach!
    const sessionName = this.getSessionName(profileKey);
    const runtimeMode = this.profileModes.get(profileKey) ?? {
      launchMode: "headless" as BrowserLaunchMode,
      inputMode: "instant" as BrowserInputMode,
    };
    const isClose = args[0] === "close";
    const isReadOnlyProbe = args[0] === "get" && args[1] === "cdp-url";

    // Defense-in-depth invariant: NEVER execute `close` against an attached user Chrome process!
    if (isClose && runtimeMode.launchMode === "attach") {
      this.activeTabBySession.delete(sessionName);
      this.sessionCdpUrls.delete(sessionName);
      this.cdpPool.closeSession(sessionName, "attach_detached");
      return { stdout: "", stderr: "" };
    }

    if (isClose) {
      this.activeTabBySession.delete(sessionName);
      this.sessionCdpUrls.delete(sessionName);
      this.cdpPool.closeSession(sessionName, "profile_cli_close");
      this.touchedProfiles.delete(profileKey);
    } else if (!isReadOnlyProbe) {
      this.touchedProfiles.add(profileKey);
    }

    const prefix: string[] = ["--session", sessionName];
    let mergedEnv = env;
    if (runtimeMode.launchMode === "attach") {
      if (runtimeMode.cdpUrl) {
        prefix.push("--cdp", runtimeMode.cdpUrl);
      } else {
        prefix.push("--auto-connect");
      }
    } else {
      prefix.push("--profile", profileDir);
      if (runtimeMode.launchMode === "headed") {
        prefix.push("--headed", "--hide-scrollbars", "false");
        mergedEnv = {
          ...env,
          AGENT_BROWSER_NO_XVFB: "1",
        };
      }
    }
    if (runtimeMode.inputMode === "smooth" || runtimeMode.inputMode === "human") {
      prefix.push("--input-mode", runtimeMode.inputMode);
    }

    const fullArgs = [...prefix, ...args];
    this.onCliSpawn?.(fullArgs);
    try {
      return await this.executor.run(fullArgs, mergedEnv, runOpts);
    } catch (err) {
      if (isSessionResetError(err)) {
        this.activeTabBySession.delete(sessionName);
        this.sessionCdpUrls.delete(sessionName);
        this.cdpPool.closeSession(sessionName, "session_reset");
      }
      throw err;
    }
  }

  private async runForEphemeral(
    sessionName: string,
    allowedDomains: string[],
    args: string[],
    runOpts?: BrowserCliRunOptions,
    runtimeMode?: ProfileRuntimeMode,
  ): Promise<{ stdout: string; stderr: string }> {
    if (args[0] === "close") {
      this.activeTabBySession.delete(sessionName);
      this.sessionCdpUrls.delete(sessionName);
      this.cdpPool.closeSession(sessionName, "ephemeral_cli_close");
    }
    const prefix = ["--session", sessionName];
    let extraEnv: NodeJS.ProcessEnv | undefined;
    if (runtimeMode?.launchMode === "headed") {
      prefix.push("--headed", "--hide-scrollbars", "false");
      extraEnv = { AGENT_BROWSER_NO_XVFB: "1" };
    }
    if (runtimeMode?.inputMode === "smooth" || runtimeMode?.inputMode === "human") {
      prefix.push("--input-mode", runtimeMode.inputMode);
    }
    if (allowedDomains.length > 0) {
      prefix.push("--allowed-domains", allowedDomains.join(","));
    }
    const fullArgs = [...prefix, ...args];
    this.onCliSpawn?.(fullArgs);
    try {
      return await this.executor.run(fullArgs, extraEnv, runOpts);
    } catch (err) {
      if (isSessionResetError(err)) {
        this.activeTabBySession.delete(sessionName);
        this.sessionCdpUrls.delete(sessionName);
        this.cdpPool.closeSession(sessionName, "session_reset");
      }
      throw err;
    }
  }

  private async runForLease(
    lease: InternalLease,
    args: string[],
    runOpts?: BrowserCliRunOptions,
  ): Promise<{ stdout: string; stderr: string }> {
    if (lease.ephemeral) {
      return this.runForEphemeral(lease.sessionName, lease.allowedDomains, args, runOpts, {
        launchMode: lease.launchMode,
        inputMode: lease.inputMode,
      });
    }
    const profileDir = join(this.profilesDir, lease.profileId);
    return this.runForProfile(lease.profileId, profileDir, args, undefined, runOpts);
  }

  private async withProfileLock<T>(lockKey: string, fn: () => Promise<T>): Promise<T> {
    return this.profileGate.runExclusive(lockKey, fn);
  }

  private async withSharedProfileRead<T>(
    lockKey: string,
    leaseId: string,
    fn: () => Promise<T>,
  ): Promise<T> {
    return this.profileGate.runShared(lockKey, leaseId, fn);
  }
}
