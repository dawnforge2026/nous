import { findBlockedSensitivePath } from "@nous/git-workspace";
import {
  isNousHubMcpServerName,
  resolveLegacyPermissionMode,
  type AcpPermissionPolicy,
  type ApprovalDecision,
  type PermissionLevel,
  type SessionPermissionMode,
} from "@nous/protocol";

export interface AcpPermissionPromptInput {
  title: string;
  kind?: string;
  rawInput?: unknown;
  locations?: ReadonlyArray<{ path: string; line?: number | null }>;
}

export interface AcpPermissionEvaluationInput {
  permissionLevel: PermissionLevel;
  /** Canonical harness-aligned session permission mode (`full_access` | `auto_edit` | `ask` | `read_only`). */
  permissionMode?: SessionPermissionMode;
  /** @deprecated Legacy ACP policy used only to derive `permissionMode` when omitted. */
  policy?: AcpPermissionPolicy;
  req: AcpPermissionPromptInput;
  /** Optional node profile root directory for protected-path detection under `full_access`. */
  profileRootDir?: string;
  /** Optional per-session in-memory check for `allow_session` approvals in `ask` / `auto_edit` modes. */
  isSessionAllowed?: (matchedRule: string) => boolean;
}

export type AcpPermissionVerdict =
  | { action: "allow"; decision: ApprovalDecision; reason: string }
  | {
      action: "reject";
      decision: "reject";
      reason: string;
      commandPreview?: string;
      matchedPath?: string;
      detail?: string;
    }
  | {
      action: "ask_l2";
      commandPreview?: string;
      reason: string;
      matchedRule?: string;
      matchedSnippet?: string;
      denyAllowSession?: boolean;
    };

const SHELL_INPUT_KEYS = ["command", "cmd", "CommandLine", "script"] as const;
const MAX_MATCHED_SNIPPET_CHARS = 240;

const READ_ONLY_KINDS = new Set(["read", "search", "fetch", "think"]);
const WRITE_OR_EXEC_TITLE_RE =
  /(?:^|[\s_./:-])(write|edit|delete|remove|exec|execute|run\s+shell|bash|powershell|cmd|push|patch|create|update|modify|install|kill)(?:$|[\s_./:-])/i;
const READ_ONLY_TITLE_RE =
  /^(?:read|view|list|find|search|grep|glob|inspect|get_file|read_file|list_dir|grep_search|find_by_name|view_file|view_code_item)\b/i;
const TITLE_SHELL_PREFIX_RE = /^(?:run\s+shell|execute|command|bash|shell)\s*:\s*/i;

const FILE_EDIT_KINDS = new Set(["edit", "delete", "move"]);
const FILE_EDIT_TITLE_RE =
  /^(?:edit|write|patch|create|modify|update|delete|remove|rename|move|apply_patch|write_file|edit_file|replace_file_content|multi_replace_file_content|write_to_file|notebook_edit|str_replace)/i;
const PROTECTED_PROMPT_TITLE_RE =
  /\b(?:protected|sensitive|internal\s+log|outside\s+workspace|system\s+file|read[- ]only\s+system|credential|keychain)\b/i;

const POLICY_SECRET_PATTERNS: ReadonlyArray<{
  regex: RegExp;
  replacement: string;
}> = [
  {
    regex: /-----BEGIN [A-Z0-9 ]*PRIVATE KEY-----[\s\S]*?-----END [A-Z0-9 ]*PRIVATE KEY-----/g,
    replacement: "[REDACTED_SECRET]",
  },
  {
    regex: /-----BEGIN [A-Z0-9 ]*PRIVATE KEY-----[A-Za-z0-9+/=\s\\-]*/g,
    replacement: "[REDACTED_SECRET]",
  },
  { regex: /\bgh[pousr]_[A-Za-z0-9_]{12,}\b/g, replacement: "[REDACTED_SECRET]" },
  { regex: /\bgithub_pat_[A-Za-z0-9_]{12,}\b/g, replacement: "[REDACTED_SECRET]" },
  { regex: /(?<![A-Za-z0-9_])(bot)?\d{8,12}:[A-Za-z0-9_-]{30,}\b/g, replacement: "$1[REDACTED_SECRET]" },
  { regex: /\bsk-[A-Za-z0-9_-]{16,}\b/g, replacement: "[REDACTED_SECRET]" },
  { regex: /\bxox[baprs]-[A-Za-z0-9-]{10,}\b/g, replacement: "[REDACTED_SECRET]" },
  { regex: /\bAKIA[0-9A-Z]{16}\b/g, replacement: "[REDACTED_SECRET]" },
  { regex: /\bnous_[a-f0-9]{16,}\b/g, replacement: "[REDACTED_SECRET]" },
  { regex: /(https?:\/\/[^/\s:@]+:)(?!\[REDACTED)([^@\s]+)(@)/gi, replacement: "$1[REDACTED_SECRET]$3" },
  { regex: /\b(Bearer\s+)(?!\$|\[REDACTED)[A-Za-z0-9._~+/-]{8,}=*/gi, replacement: "$1[REDACTED_SECRET]" },
  {
    regex: /\b(Authorization\s*:\s*Token\s+)(?!\$|\[REDACTED)[A-Za-z0-9._~+/-]{8,}=*/gi,
    replacement: "$1[REDACTED_SECRET]",
  },
  {
    regex:
      /((?:[A-Z0-9_-]*[_-])?(?:api[_-]?key|app[_-]?secret|bot[_-]?token|auth[_-]?token|access[_-]?token|private[_-]?key|secret|token|password|passwd|credential)\s*[:=]\s*["']?)(?!\$|\[REDACTED)([^\s"'`;&|]{6,})(["']?)/gi,
    replacement: "$1[REDACTED_SECRET]$3",
  },
];

/** Redacts credentials and private key material before surfacing snippets in approval previews/logs. */
export function redactPolicySnippet(text: string): string {
  let out = text;
  for (const { regex, replacement } of POLICY_SECRET_PATTERNS) {
    out = out.replace(regex, replacement);
  }
  return out;
}

function asRecord(val: unknown): Record<string, unknown> | null {
  return val && typeof val === "object" && !Array.isArray(val)
    ? (val as Record<string, unknown>)
    : null;
}

function quoteArgvToken(arg: string): string {
  if (arg.length === 0) return "''";
  if (!/[\s"'\\;&|<>`$(){}[\]*?~!\r\n#]/.test(arg)) return arg;
  return `'${arg.replace(/'/g, "'\"'\"'")}'`;
}

function extractShellStringOrArgv(val: unknown): string | undefined {
  if (typeof val === "string" && val.trim().length > 0) return val.trim();
  if (Array.isArray(val) && val.length > 0 && val.every((x) => typeof x === "string")) {
    const joined = val.map(quoteArgvToken).join(" ").trim();
    if (joined) return joined;
  }
  return undefined;
}

function hasShellCommandInput(rawInput: unknown): boolean {
  const obj = asRecord(rawInput);
  if (!obj) return false;
  for (const k of SHELL_INPUT_KEYS) {
    if (extractShellStringOrArgv(obj[k]) !== undefined) return true;
  }
  return extractShellStringOrArgv(obj.argv) !== undefined;
}

function hasApplyPatchOrChangesInput(rawInput: unknown): boolean {
  const obj = asRecord(rawInput);
  if (!obj) return false;
  if (typeof obj.patch === "string" && obj.patch.trim().length > 0) return true;
  if (typeof obj.diff === "string" && obj.diff.trim().length > 0) return true;
  if (Array.isArray(obj.changes) && obj.changes.length > 0) return true;
  return Boolean(obj.changes && typeof obj.changes === "object" && Object.keys(obj.changes).length > 0);
}

function extractFullAcpCommand(req: AcpPermissionPromptInput): string | undefined {
  const obj = asRecord(req.rawInput);
  if (obj) {
    for (const k of SHELL_INPUT_KEYS) {
      const extracted = extractShellStringOrArgv(obj[k]);
      if (extracted) return extracted;
    }
    const fromArgv = extractShellStringOrArgv(obj.argv);
    if (fromArgv) return fromArgv;
  }
  const trimmedTitle = req.title.trim();
  if (TITLE_SHELL_PREFIX_RE.test(trimmedTitle)) {
    const stripped = trimmedTitle.replace(TITLE_SHELL_PREFIX_RE, "").trim();
    if (stripped) return stripped;
  }
  return undefined;
}

export function extractAcpCommandPreview(req: AcpPermissionPromptInput): string | undefined {
  const full = extractFullAcpCommand(req);
  return full ? redactPolicySnippet(full).slice(0, 400) : undefined;
}

function collectAcpCandidateFilePaths(
  rawInput: unknown,
  locations?: ReadonlyArray<{ path: string; line?: number | null }>,
): string[] {
  const out: string[] = [];
  const seen = new Set<string>();
  const push = (val: unknown) => {
    if (typeof val !== "string") return;
    const trimmed = val.trim();
    if (!trimmed || seen.has(trimmed)) return;
    seen.add(trimmed);
    out.push(trimmed);
  };
  for (const loc of locations ?? []) push(loc?.path);
  const obj = asRecord(rawInput);
  if (obj) {
    for (const key of [
      "path",
      "filePath",
      "file_path",
      "targetPath",
      "target_path",
      "destination",
      "dest",
      "target",
      "filename",
      "file",
      "TargetFile",
    ]) {
      push(obj[key]);
    }
    if (Array.isArray(obj.paths)) for (const p of obj.paths) push(p);
    if (Array.isArray(obj.files)) for (const f of obj.files) push(f);
    if (obj.changes && typeof obj.changes === "object" && !Array.isArray(obj.changes)) {
      for (const k of Object.keys(obj.changes as Record<string, unknown>)) push(k);
    }
  }
  return out;
}

const MCP_SERVER_METADATA_KEYS = [
  "server",
  "serverName",
  "mcpServer",
  "mcp_server",
  "server_name",
  "mcp_server_name",
] as const;

const MCP_TOOL_NAME_KEYS = ["tool", "toolName", "tool_name", "name"] as const;

/**
 * Canonical allowlist of built-in Nous Hub `ControlledToolGateway` MCP tool names
 * (matching `apps/hub/src/mcp/*.ts`). Used only when an ACP permission request omits
 * explicit server metadata/prefix so unknown bare `nous_*` tools fail closed.
 */
export const KNOWN_NOUS_HUB_MCP_TOOLS: ReadonlySet<string> = new Set([
  // browser-cua.ts
  "nous_browser_open",
  "nous_browser_act",
  "nous_browser_inspect",
  "nous_browser_sso_probe",
  "nous_browser_close",
  "nous_browser_request_takeover",
  "nous_browser_flow",
  // channel-schedule-decision.ts
  "nous_channel_send",
  "nous_schedule_wakeup",
  "nous_schedule_list",
  "nous_schedule_cancel",
  "nous_ask_decision",
  // delegation.ts
  "nous_bot_delegate",
  "nous_bot_delegate_batch",
  "nous_session_send",
  "nous_external_delegation_track",
  "nous_federation_list_peers",
  "nous_federation_delegate",
  "nous_federation_delegate_batch",
  // desktop-cua.ts
  "nous_computer_capabilities",
  "nous_computer_apps",
  "nous_computer_windows",
  "nous_computer_snapshot",
  "nous_computer_screenshot",
  "nous_computer_click",
  "nous_computer_type_text",
  "nous_computer_press_key",
  "nous_computer_scroll",
  "nous_computer_focus",
  "nous_computer_move_resize",
  "nous_computer_launch_app",
  "nous_computer_script",
  "nous_computer_flow",
  // knowledge-core.ts
  "nous_knowledge_search",
  "nous_knowledge_load_skill",
  "nous_session_status",
  "nous_bot_list",
  "nous_knowledge_propose_draft",
  // lifecycle.ts
  "nous_lifecycle_manage",
  // memory.ts
  "nous_memory_read",
  "nous_memory_upsert",
  "nous_memory_delete",
  "nous_memory_promote",
  "nous_state_board_read",
  "nous_state_board_upsert",
  "nous_state_board_delete",
  // mobile-cua.ts
  "nous_mobile_capabilities",
  "nous_mobile_devices",
  "nous_mobile_snapshot",
  "nous_mobile_screenshot",
  "nous_mobile_act",
  "nous_mobile_script",
  "nous_mobile_flow",
  // race.ts
  "nous_race_create",
  "nous_race_status",
  "nous_race_followup",
  "nous_race_winner",
  // recipes.ts
  "nous_recipe_list",
  "nous_recipe_run",
  "nous_recipe_status",
  "nous_recipe_cancel",
  // visual-grounding.ts
  "nous_cua_ground_visual",
  // workstream.ts
  "nous_workstream_get",
  "nous_workstream_read_doc",
  "nous_workstream_search",
  "nous_workstream_create",
  "nous_workstream_bind_session",
  "nous_workstream_update_brief",
  "nous_workstream_write_doc",
  "nous_workstream_archive",
  // worktree.ts
  "nous_worktree_list",
  "nous_worktree_create",
  "nous_worktree_remove",
]);

const MCP_TITLE_LABEL_RE = /^mcp(?:\s+tool)?(?:\s*[:\-]\s*|\s+)/i;

interface ParsedMcpToolCandidate {
  serverPrefix?: string;
  bareTool?: string;
}

function parseMcpToolCandidate(
  raw: string,
  opts: { allowTitleDecorations: boolean; permissiveParamField?: boolean },
): ParsedMcpToolCandidate {
  let norm = raw.trim();
  if (!norm) return {};

  if (opts.allowTitleDecorations) {
    norm = norm.replace(/\s*\(.*\)\s*$/, "").trim();
    norm = norm.replace(MCP_TITLE_LABEL_RE, "").trim();
  }
  if (!norm) return {};

  // 1. Canonical MCP double-underscore prefix: `mcp__<server>__<tool>`
  const doubleUnderscore = /^mcp__([a-z0-9_.-]+)__([a-z0-9_-]+)$/i.exec(norm);
  if (doubleUnderscore?.[1]) {
    return { serverPrefix: doubleUnderscore[1] };
  }

  // 2. Colon / slash server prefix: `<server>:<tool>` or `<server>/<tool>`
  const sepQualified = /^([a-z0-9_.-]+)\s*[:/]\s*([a-z0-9_-]+)$/i.exec(norm);
  if (sepQualified?.[1] && sepQualified[2]) {
    // For generic `rawInput.name` (which may hold business args like a skill slug `team/my-skill`),
    // only treat `<left>/<right>` or `<left>:<right>` as an MCP server prefix when `<left>` is
    // `nous-hub*` or `<right>` targets a `nous_*` tool name.
    if (
      !opts.permissiveParamField ||
      isNousHubMcpServerName(sepQualified[1]) ||
      /^nous_[a-z0-9_]+$/i.test(sepQualified[2])
    ) {
      return { serverPrefix: sepQualified[1] };
    }
    return {};
  }

  // 3. Dot-qualified MCP tool prefix targeting `nous_*`: `<server>.nous_<tool>`
  const dotQualified = /^([a-z0-9_-]+)\s*\.\s*(nous_[a-z0-9_]+)$/i.exec(norm);
  if (dotQualified?.[1]) {
    return { serverPrefix: dotQualified[1] };
  }

  // 4. Bare tool name (no server prefix)
  const bare = /^([a-z0-9_-]+)$/i.exec(norm);
  if (bare?.[1]) {
    return { bareTool: bare[1].toLowerCase() };
  }

  return {};
}

/**
 * Unconditionally exempts tools served by Nous Hub's own `nous-hub` MCP server (governed by Hub
 * `ControlledToolGateway`) using a fail-closed provenance model:
 * 1. Never matches shell commands (`command` / `cmd` / `argv` / `script`).
 * 2. Fails closed immediately if any explicit server metadata field or server prefix names a non-Hub server.
 * 3. Bare tool names/titles without server provenance are exempt ONLY if in `KNOWN_NOUS_HUB_MCP_TOOLS`.
 */
export function isNousHubMcpToolCall(req: AcpPermissionPromptInput): boolean {
  if (hasShellCommandInput(req.rawInput)) return false;

  const obj = asRecord(req.rawInput);

  // Step 1: Explicit server metadata check — fail closed immediately on any non-Hub server.
  let hasVerifiedHubServer = false;
  if (obj) {
    for (const serverKey of MCP_SERVER_METADATA_KEYS) {
      const raw = obj[serverKey];
      if (typeof raw === "string") {
        const trimmed = raw.trim();
        if (trimmed.length > 0) {
          if (!isNousHubMcpServerName(trimmed)) {
            return false;
          }
          hasVerifiedHubServer = true;
        }
      }
    }
  }

  // Step 2: Explicit server prefix in rawInput tool keys or req.title — fail closed on non-Hub prefix.
  let hasVerifiedHubPrefix = false;
  const bareTools: string[] = [];

  const inspectCandidate = (
    raw: string,
    opts: { allowTitleDecorations: boolean; permissiveParamField?: boolean },
  ): boolean => {
    const parsed = parseMcpToolCandidate(raw, opts);
    if (parsed.serverPrefix !== undefined) {
      if (!isNousHubMcpServerName(parsed.serverPrefix)) {
        return false;
      }
      hasVerifiedHubPrefix = true;
    } else if (parsed.bareTool !== undefined) {
      bareTools.push(parsed.bareTool);
    }
    return true;
  };

  if (obj) {
    for (const toolKey of MCP_TOOL_NAME_KEYS) {
      const raw = obj[toolKey];
      if (typeof raw === "string" && raw.trim().length > 0) {
        if (
          !inspectCandidate(raw, {
            allowTitleDecorations: false,
            permissiveParamField: toolKey === "name",
          })
        ) {
          return false;
        }
      }
    }
  }

  if (req.title.trim().length > 0) {
    if (!inspectCandidate(req.title, { allowTitleDecorations: true })) {
      return false;
    }
  }

  // Step 3: Allow if Hub server provenance is verified, or if a bare tool name is in the canonical allowlist.
  if (hasVerifiedHubServer || hasVerifiedHubPrefix) {
    return true;
  }

  return bareTools.some((tool) => KNOWN_NOUS_HUB_MCP_TOOLS.has(tool));
}

/** Fail-closed read-only classifier used for `read_only` (L0) and read exemptions in `ask`/`auto_edit`. */
export function isReadOnlyAcpTool(req: AcpPermissionPromptInput): boolean {
  if (hasShellCommandInput(req.rawInput) || hasApplyPatchOrChangesInput(req.rawInput)) {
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

function isFileEditAcpTool(req: AcpPermissionPromptInput, fullCommand: string | undefined): boolean {
  if (fullCommand) return false;
  const kind = req.kind?.trim().toLowerCase();
  if (kind === "execute") return false;
  if (kind && FILE_EDIT_KINDS.has(kind)) return true;
  if (hasApplyPatchOrChangesInput(req.rawInput)) return true;
  const title = req.title.trim();
  return (
    Boolean(title) &&
    FILE_EDIT_TITLE_RE.test(title) &&
    !/\b(?:bash|shell|exec|execute|run\s+command|powershell|cmd)\b/i.test(title)
  );
}

function isExplicitProtectedHarnessPrompt(
  req: AcpPermissionPromptInput,
  profileRootDir?: string,
): string | null {
  for (const p of collectAcpCandidateFilePaths(req.rawInput, req.locations)) {
    const blocked = findBlockedSensitivePath(p, { profileRootDir });
    if (blocked) return blocked;
  }
  return PROTECTED_PROMPT_TITLE_RE.test(req.title) ? "protected_harness_prompt" : null;
}

function formatSnippet(raw: string): string | undefined {
  const line = raw.split(/\r?\n/).find((l) => l.trim().length > 0);
  if (!line) return undefined;
  const clean = redactPolicySnippet(line.trim());
  return clean.length <= MAX_MATCHED_SNIPPET_CHARS
    ? clean
    : `${clean.slice(0, MAX_MATCHED_SNIPPET_CHARS - 1)}…`;
}

/**
 * Slim 4-mode ACP permission policy evaluator:
 * 1. `isNousHubMcpToolCall`: unconditional exemption (Hub `ControlledToolGateway` governs Hub MCP).
 * 2. `read_only` (or legacy `L0`): allow read-only tools, hard-reject all writes/exec.
 * 3. `full_access`: allow (forwarding rare built-in harness protected-path prompts to Owner confirmation, never silently rejecting).
 * 4. `auto_edit`: allow read/edit/write tools, ask Owner for shell/execute tools.
 * 5. `ask`: allow read tools, ask Owner for edit/write/shell tools.
 */
export function evaluateAcpPermissionRequest(
  input: AcpPermissionEvaluationInput,
): AcpPermissionVerdict {
  const { permissionLevel, permissionMode, policy, req, profileRootDir, isSessionAllowed } = input;
  const fullCommand = extractFullAcpCommand(req);
  const commandPreview = fullCommand ? redactPolicySnippet(fullCommand).slice(0, 400) : undefined;

  if (isNousHubMcpToolCall(req)) {
    return { action: "allow", decision: "allow_once", reason: "hub_mcp_exempt" };
  }

  const mode: SessionPermissionMode = resolveLegacyPermissionMode({
    permissionMode,
    permissionLevel,
    acpPermissionPolicy: policy,
  });

  if (mode === "read_only") {
    if (isReadOnlyAcpTool(req)) {
      return { action: "allow", decision: "allow_once", reason: "l0_readonly_allowed" };
    }
    return {
      action: "reject",
      decision: "reject",
      reason: "l0_write_or_exec_denied",
      ...(commandPreview ? { commandPreview } : {}),
    };
  }

  if (mode === "full_access") {
    const protectedHit = isExplicitProtectedHarnessPrompt(req, profileRootDir);
    if (protectedHit) {
      return {
        action: "ask_l2",
        ...(commandPreview ? { commandPreview } : {}),
        reason: "harness_protected_prompt",
        matchedRule: `protected_prompt:${protectedHit}`,
        denyAllowSession: false,
      };
    }
    return { action: "allow", decision: "allow_once", reason: "mode_full_access" };
  }

  if (mode === "auto_edit") {
    if (isReadOnlyAcpTool(req) || isFileEditAcpTool(req, fullCommand)) {
      return { action: "allow", decision: "allow_once", reason: "mode_auto_edit_allowed" };
    }
    if (isSessionAllowed?.("mode_auto_edit_shell")) {
      return { action: "allow", decision: "allow_once", reason: "mode_auto_edit_shell_granted" };
    }
    const matchedSnippet = formatSnippet(fullCommand ?? req.title);
    return {
      action: "ask_l2",
      ...(commandPreview ? { commandPreview } : {}),
      reason: "mode_auto_edit_shell_ask",
      matchedRule: "mode_auto_edit_shell",
      ...(matchedSnippet ? { matchedSnippet } : {}),
      denyAllowSession: false,
    };
  }

  // `ask` mode: allow read tools, ask Owner for edit/write/shell tools
  if (isReadOnlyAcpTool(req)) {
    return { action: "allow", decision: "allow_once", reason: "mode_ask_readonly_allowed" };
  }
  if (isSessionAllowed?.("mode_ask")) {
    return { action: "allow", decision: "allow_once", reason: "mode_ask_granted" };
  }
  const matchedSnippet = formatSnippet(fullCommand ?? req.title);
  return {
    action: "ask_l2",
    ...(commandPreview ? { commandPreview } : {}),
    reason: "mode_ask",
    matchedRule: "mode_ask",
    ...(matchedSnippet ? { matchedSnippet } : {}),
    denyAllowSession: false,
  };
}
