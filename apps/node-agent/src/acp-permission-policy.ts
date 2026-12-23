import type { AcpPermissionPolicy, ApprovalDecision, PermissionLevel } from "@nous/protocol";

export interface AcpPermissionPromptInput {
  title: string;
  kind?: string;
  rawInput?: unknown;
}

export interface AcpPermissionEvaluationInput {
  permissionLevel: PermissionLevel;
  policy: AcpPermissionPolicy;
  req: AcpPermissionPromptInput;
  customL2Patterns?: string[];
}

export type AcpPermissionVerdict =
  | { action: "allow"; decision: ApprovalDecision; reason: string }
  | { action: "reject"; decision: "reject"; reason: string }
  | { action: "ask_l2"; commandPreview?: string; reason: string };

const SHELL_INPUT_KEYS = ["command", "cmd", "CommandLine", "script"] as const;

const READ_ONLY_KINDS = new Set(["read", "search", "fetch", "think"]);
const WRITE_OR_EXEC_TITLE_RE =
  /\b(write|edit|delete|remove|exec|execute|run\s+shell|bash|powershell|cmd|push|patch|create|update|modify|install|kill)\b/i;
const READ_ONLY_TITLE_RE =
  /^(?:read|view|list|find|search|grep|glob|inspect|get_file|read_file|list_dir|grep_search|find_by_name|view_file|view_code_item)\b/i;

/**
 * Default high-risk command patterns that require synchronous Owner L2 approval under `auto_l1`.
 */
const DEFAULT_HIGH_RISK_L2_PATTERNS: RegExp[] = [
  /\bgit\s+push\b/i,
  /\bgit\s+reset\s+--hard\b/i,
  /\bgit\s+clean\s+-[a-z]*f/i,
  /\brm\s+(?:-[a-z]*r[a-z]*f|-[a-z]*f[a-z]*r|-r\s+-f|-f\s+-r|--recursive\s+--force|--force\s+--recursive)\b/i,
  /\b(?:remove-item|ri)\b.*(?:-recurse|-force)/i,
  /\brmdir\s+\/s\b/i,
  /(?:^|[;&|]\s*)(?:sudo|doas)\s+/i,
  /\b(?:mkfs(?:\.[a-z0-9]+)?|dd\s+if=|shutdown\b|reboot\b|halt\b|poweroff\b)/i,
  /\bchmod\s+-R\s+777\b/i,
  /\b(?:curl|wget)\b[^|]*\|\s*(?:ba|z|da|k)?sh\b/i,
  /\b(?:drop\s+(?:table|database)|truncate\s+table)\b/i,
];

function asRecord(val: unknown): Record<string, unknown> | null {
  return val && typeof val === "object" && !Array.isArray(val)
    ? (val as Record<string, unknown>)
    : null;
}

function hasShellCommandInput(rawInput: unknown): boolean {
  const obj = asRecord(rawInput);
  if (!obj) return false;
  for (const k of SHELL_INPUT_KEYS) {
    if (typeof obj[k] === "string" && obj[k].trim().length > 0) {
      return true;
    }
  }
  return false;
}

export function extractAcpCommandPreview(req: AcpPermissionPromptInput): string | undefined {
  const obj = asRecord(req.rawInput);
  if (obj) {
    for (const k of SHELL_INPUT_KEYS) {
      const v = obj[k];
      if (typeof v === "string" && v.trim()) {
        return v.trim().slice(0, 400);
      }
    }
    if (Array.isArray(obj.argv) && obj.argv.every((x) => typeof x === "string")) {
      const joined = obj.argv.join(" ").trim();
      if (joined) return joined.slice(0, 400);
    }
  }
  const titleMatch = /^(?:run\s+shell|execute|command)\s*:\s*(.+)$/i.exec(req.title.trim());
  if (titleMatch?.[1]?.trim()) {
    return titleMatch[1].trim().slice(0, 400);
  }
  return undefined;
}

/**
 * Returns `true` ONLY when an ACP permission prompt genuinely targets a tool served by Nous Hub's
 * own `nous-hub` MCP server (`nous_bot_delegate`, `nous_session_status`, `nous_knowledge_load_skill`, etc.).
 * Hub's `ControlledToolGateway` already enforces authoritative L0/L1/L2 policy and credential isolation,
 * so Node-side ACP MUST exempt these calls to avoid double-blocking and delegation deadlocks.
 *
 * Security: Never matches shell execution commands (`rawInput.command`, etc.) that merely contain
 * a `nous_*` substring in their shell arguments.
 */
export function isNousHubMcpToolCall(req: AcpPermissionPromptInput): boolean {
  if (hasShellCommandInput(req.rawInput)) {
    return false;
  }

  const obj = asRecord(req.rawInput);
  if (obj) {
    for (const serverKey of ["server", "serverName", "mcpServer", "mcp_server"]) {
      const raw = obj[serverKey];
      if (typeof raw === "string") {
        const norm = raw.trim().toLowerCase();
        if (norm === "nous-hub" || norm === "nous_hub") {
          return true;
        }
      }
    }
    for (const toolKey of ["tool", "toolName", "tool_name", "name"]) {
      const raw = obj[toolKey];
      if (typeof raw === "string") {
        const norm = raw.trim();
        if (/^(?:mcp__nous[-_]hub__)?nous_[a-z0-9_]+$/i.test(norm)) {
          return true;
        }
      }
    }
  }

  const title = req.title.trim();
  if (/^(?:mcp(?:\s+tool)?\s*[:\s-]+)?(?:nous[-_]hub\s*[:/._-]+\s*)?nous_[a-z0-9_]+(?:\s*\(.*\))?$/i.test(title)) {
    return true;
  }
  if (/^mcp__nous[-_]hub__[a-z0-9_]+$/i.test(title)) {
    return true;
  }
  if (/^nous[-_]hub\s*[:/]\s*[a-z0-9_-]+$/i.test(title)) {
    return true;
  }
  return false;
}

function isReadOnlyAcpTool(req: AcpPermissionPromptInput): boolean {
  if (hasShellCommandInput(req.rawInput)) {
    return false;
  }
  const kind = req.kind?.trim().toLowerCase();
  const title = req.title.trim();
  if (kind && READ_ONLY_KINDS.has(kind)) {
    return !WRITE_OR_EXEC_TITLE_RE.test(title);
  }
  if (!kind || kind === "other") {
    return READ_ONLY_TITLE_RE.test(title) && !WRITE_OR_EXEC_TITLE_RE.test(title);
  }
  return false;
}

function matchesCustomPattern(text: string, rawPattern: string): boolean {
  const clean = rawPattern.trim();
  if (!clean) return false;
  if (text.toLowerCase().includes(clean.toLowerCase())) {
    return true;
  }
  if (clean.length <= 256) {
    try {
      const slashMatch = /^\/(.+)\/([gimsuy]*)$/.exec(clean);
      const flags = slashMatch ? slashMatch[2]! : "i";
      const normalizedFlags = flags.includes("i") ? flags : `${flags}i`;
      const re = new RegExp(slashMatch ? slashMatch[1]! : clean, normalizedFlags);
      return re.test(text);
    } catch {
      return false;
    }
  }
  return false;
}

function matchesHighRiskL2Pattern(
  commandPreview: string | undefined,
  title: string,
  customPatterns: string[] | undefined,
): boolean {
  const candidates = [commandPreview, title].filter((s): s is string => Boolean(s && s.trim()));
  for (const text of candidates) {
    for (const re of DEFAULT_HIGH_RISK_L2_PATTERNS) {
      if (re.test(text)) return true;
    }
    for (const pat of customPatterns ?? []) {
      if (matchesCustomPattern(text, pat)) {
        return true;
      }
    }
  }
  return false;
}

/**
 * Evaluates an incoming ACP `session/request_permission` prompt according to:
 * 1. Unconditional exemption for Hub's own `nous-hub` MCP tools (authoritatively governed by Hub `ControlledToolGateway`).
 * 2. Hard `L0` read-only ceiling (allows only read/search tools; rejects all writes/executions regardless of policy).
 * 3. `bypass` -> auto-allows L1/L2 requests.
 * 4. `strict_ask` -> escalates all non-exempt L1/L2 requests to Owner L2 approval.
 * 5. `auto_l1` (default) -> auto-allows standard local dev/read/edit commands and escalates only high-risk L2 patterns.
 */
export function evaluateAcpPermissionRequest(
  input: AcpPermissionEvaluationInput,
): AcpPermissionVerdict {
  const { permissionLevel, policy, req, customL2Patterns } = input;
  const commandPreview = extractAcpCommandPreview(req);

  // 1. Hub-hosted MCP tools (`nous_bot_delegate`, `nous_session_status`, `nous_knowledge_*`, etc.)
  // are always allowed at Node ACP layer because Hub's ControlledToolGateway enforces L0/L1/L2 + secrets.
  if (isNousHubMcpToolCall(req)) {
    return { action: "allow", decision: "allow_once", reason: "hub_mcp_exempt" };
  }

  // 2. Hard L0 read-only ceiling (non-owner IM / L0 bots) can NEVER execute shell commands or write files.
  if (permissionLevel === "L0") {
    if (isReadOnlyAcpTool(req)) {
      return { action: "allow", decision: "allow_once", reason: "l0_readonly_allowed" };
    }
    return { action: "reject", decision: "reject", reason: "l0_write_or_exec_denied" };
  }

  // 3. Explicit bypass mode
  if (policy === "bypass") {
    return { action: "allow", decision: "allow_once", reason: "policy_bypass" };
  }

  // 4. Explicit strict_ask mode -> escalate everything non-exempt to Owner L2 approval
  if (policy === "strict_ask") {
    return { action: "ask_l2", commandPreview, reason: "policy_strict_ask" };
  }

  // 5. Default `auto_l1`: escalate high-risk L2 patterns; auto-allow standard local dev & read/edit tools
  if (matchesHighRiskL2Pattern(commandPreview, req.title, customL2Patterns)) {
    return { action: "ask_l2", commandPreview, reason: "high_risk_l2_pattern" };
  }

  return { action: "allow", decision: "allow_once", reason: "auto_l1_allowed" };
}
