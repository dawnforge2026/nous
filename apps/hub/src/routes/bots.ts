import { posix } from "node:path";
import type { Hono } from "hono";
import { z } from "zod";
import { CoreOrchestrator, GuardrailError } from "@nous/core-engine";
import {
  extractInvariantGuards,
  redactSecrets,
  validateInvariantGuardRegex,
} from "@nous/knowledge";
import {
  ApprovalRulesConfigSchema,
  DEFAULT_PROTECTED_BRANCH_PATTERNS,
  inspectApprovalRuleOverrides,
  isHardL2Rule,
  isOptInMcpToolGroup,
  McpServerConfigSchema,
  McpServerProbeRequestSchema,
  mergeApprovalRulesConfig,
  PermissionLevelSchema,
  type ApprovalGrantRecord,
  type ApprovalRiskTier,
  type ApprovalRuleOverride,
  type InvariantGuardRule,
  type McpToolGroup,
  type PermissionLevel,
} from "@nous/protocol";
import type { HubContext } from "../context.js";
import {
  hydrateMaskedMcpServer,
  hydrateMaskedMcpServers,
  probeMcpServer,
  sanitizeBotForApiResponse,
} from "../utils/mcp-servers.js";

const PolicySimulateRequestSchema = z.object({
  toolName: z.string().trim().min(1).max(200),
  input: z.record(z.string(), z.unknown()).optional(),
  command: z.string().max(16_384).optional(),
  filePath: z.string().max(4096).optional(),
  sessionId: z.string().trim().min(1).max(200).optional(),
  permissionLevel: PermissionLevelSchema.optional(),
});

interface PolicySimulationMatchedRule {
  layer:
    | "permission_policy"
    | "read_only_root"
    | "tool_group"
    | "invariant_guard"
    | "lifecycle_hook"
    | "approval_grant"
    | "approval_rules"
    | "acp_policy"
    | "hub_controlled_tool";
  ruleId: string;
  action: "allow" | "ask_l2" | "deny" | "observe";
  detail: string;
  riskTier?: ApprovalRiskTier;
}

const READ_ONLY_TOOL_RE =
  /^(?:read|view|list|find|search|grep|glob|inspect|get_file|read_file|list_dir|grep_search|find_by_name|view_file|view_code_item|ls|cat|stat|head|tail)\b/i;
const WRITE_OR_EXEC_TOOL_RE =
  /(?:^|[\s_./-])(write|edit|delete|remove|unlink|replace|exec|execute|run_command|run\s+shell|bash|powershell|cmd|push|patch|create|update|modify|save|rename|mkdir|rmdir|move|install|kill)(?:$|[\s_./-])/i;

const SIM_PATH_KEYS = [
  "path",
  "filePath",
  "file_path",
  "targetFile",
  "TargetFile",
  "absolutePath",
  "AbsolutePath",
  "destination",
  "dest",
  "target",
  "targetPath",
  "newPath",
  "oldPath",
  "file",
  "dir",
  "directory",
] as const;

const HARD_L2_COMMAND_RULES: ReadonlyArray<{ id: string; regex: RegExp; desc: string }> = [
  {
    id: "privilege_escalation",
    regex: /(?:^|[;&|]\s*)(?:(?:\/[a-z0-9._-]+)+\/)?(?:sudo|doas)\s+/i,
    desc: "Privilege escalation via sudo/doas",
  },
  {
    id: "git_reset_hard",
    regex: /\bgit(?:\s+-\S+(?:\s+\S+)?)*\s+reset(?:\s+-\S+)*\s+--hard\b/i,
    desc: "Destructive git reset --hard",
  },
  {
    id: "git_clean_force",
    regex: /\bgit(?:\s+-\S+(?:\s+\S+)?)*\s+clean(?:\s+-\S+)*\s+(?:-[a-zA-Z]*f|--force\b)/i,
    desc: "Destructive git clean -f/--force",
  },
  {
    id: "remote_script_pipe_shell",
    regex: /\b(?:curl|wget)\b[^;\r\n]*\|\s*(?:ba|z|da|k)?sh\b/i,
    desc: "Piping remote script directly into shell",
  },
  {
    id: "system_destructive_cmd",
    regex:
      /(?:^|[;&|]\s*)(?:mkfs(?:\.[a-z0-9]+)?(?=$|[\s;&|])|dd\b[^\r\n;&|]*\bif=|(?:shutdown|reboot|halt|poweroff)(?=$|[\s;&|]))/i,
    desc: "System-level destructive command",
  },
  {
    id: "chmod_recursive_777",
    regex: /(?:^|[;&|]\s*)chmod\s+-[a-zA-Z]*R[a-zA-Z]*\s+777\b/i,
    desc: "Recursive world-writable chmod -R 777",
  },
  {
    id: "sql_destructive_ddl",
    regex: /\b(?:drop\s+(?:table|database)|truncate\s+table)\b/i,
    desc: "Destructive SQL DDL (DROP/TRUNCATE)",
  },
];

function normalizeSimPath(raw: string): string {
  const replaced = raw.trim().replaceAll("\\", "/").replace(/\/{2,}/g, "/");
  const withoutDot = replaced.replace(/^(?:\.\/)+/, "");
  return withoutDot || replaced;
}

function matchesSimGuardPath(candidate: string, pattern: string): boolean {
  const normPat = normalizeSimPath(pattern);
  const cleanPat = normPat === "/" ? "/" : normPat.replace(/\/+$/, "");
  if (!cleanPat) return false;
  const normCand = normalizeSimPath(candidate);
  const cleanCand = normCand === "/" ? "/" : normCand.replace(/\/+$/, "");
  if (!cleanCand) return false;
  const hasDrive = /^[a-zA-Z]:(?:\/|$)/.test(cleanPat) || /^[a-zA-Z]:(?:\/|$)/.test(cleanCand);
  const cmpPat = hasDrive ? cleanPat.toLowerCase() : cleanPat;
  const cmpCand = hasDrive ? cleanCand.toLowerCase() : cleanCand;
  const anchored = cmpPat.startsWith("/") || /^[a-zA-Z]:(?:\/|$)/.test(cmpPat);
  if (cmpPat === "/") return cmpCand.startsWith("/");
  if (anchored) {
    return cmpCand === cmpPat || cmpCand.startsWith(`${cmpPat}/`);
  }
  return (
    cmpCand === cmpPat ||
    cmpCand.startsWith(`${cmpPat}/`) ||
    cmpCand.endsWith(`/${cmpPat}`) ||
    cmpCand.includes(`/${cmpPat}/`)
  );
}

function matchesBranchGlob(branch: string, pattern: string): boolean {
  const escaped = pattern
    .trim()
    .replace(/[.+?^${}()|[\]\\]/g, "\\$&")
    .replaceAll("*", ".*");
  if (!escaped) return false;
  return new RegExp(`^${escaped}$`, "i").test(branch.trim());
}

function isUnderSafeCleanRoot(targetPath: string, safeCleanRoots: readonly string[]): boolean {
  if (safeCleanRoots.length === 0) return false;
  const cleanTarget = posix.normalize(normalizeSimPath(targetPath)).replace(/\/+$/, "");
  if (!cleanTarget || cleanTarget === "/" || cleanTarget.includes("..")) return false;
  if (/[\s"'`$(){}[\]*?~!<>\0#]/.test(targetPath)) return false;
  for (const rawRoot of safeCleanRoots) {
    const cleanRoot = posix.normalize(normalizeSimPath(rawRoot)).replace(/\/+$/, "");
    if (!cleanRoot || cleanRoot === "/") continue;
    if (cleanTarget.startsWith(`${cleanRoot}/`) && cleanTarget !== cleanRoot) {
      return true;
    }
  }
  return false;
}

const SIM_READ_ONLY_SHELL_CMDS = new Set([
  "cat",
  "head",
  "tail",
  "less",
  "more",
  "ls",
  "ll",
  "dir",
  "stat",
  "file",
  "wc",
  "pwd",
  "rg",
  "grep",
  "egrep",
  "fgrep",
  "ag",
  "ack",
  "which",
  "where",
  "type",
  "findstr",
  "diff",
  "cmp",
  "readlink",
  "realpath",
  "basename",
  "dirname",
  "md5sum",
  "sha256sum",
  "shasum",
  "tree",
  "du",
  "df",
  "uname",
  "whoami",
  "id",
  "env",
  "printenv",
  "echo",
  "printf",
  "true",
  "false",
  "test",
  "[",
  "cd",
]);

const SIM_READ_ONLY_GIT_SUBCMDS = new Set([
  "status",
  "diff",
  "log",
  "show",
  "rev-parse",
  "ls-files",
  "ls-tree",
  "cat-file",
  "describe",
  "blame",
  "shortlog",
  "grep",
  "check-ignore",
  "reflog",
]);

function normalizeAbsoluteSimPath(raw: string, isWin: boolean): string {
  const replaced = raw.trim().replaceAll("\\", "/");
  const isUnc = replaced.startsWith("//");
  const collapsed = isUnc ? `//${replaced.slice(2).replace(/\/{2,}/g, "/")}` : replaced.replace(/\/{2,}/g, "/");
  const driveMatch = /^([a-zA-Z]:)(\/.*)?$/.exec(collapsed);
  if (driveMatch) {
    const drive = driveMatch[1]!.toLowerCase();
    const rest = posix.normalize(driveMatch[2] || "/");
    const cleanRest = rest === "/" ? "/" : rest.replace(/\/+$/, "");
    return `${drive}${cleanRest}`.toLowerCase();
  }
  const normalized = posix.normalize(collapsed);
  const clean = normalized === "/" ? "/" : normalized.replace(/\/+$/, "");
  return isWin ? clean.toLowerCase() : clean;
}

function isAbsoluteSimPath(raw: string): boolean {
  const t = raw.trim();
  return t.startsWith("/") || t.startsWith("\\") || /^[a-zA-Z]:[\\/]/.test(t);
}

function resolveSimPathForRootCheck(
  rawPath: string,
  simCwd: string | undefined,
  isWin: boolean,
): string | null {
  const trimmed = rawPath.trim();
  if (!trimmed) return null;
  if (isAbsoluteSimPath(trimmed)) {
    return normalizeAbsoluteSimPath(trimmed, isWin);
  }
  if (!simCwd || !simCwd.trim()) return null;
  const base = simCwd.trim().replaceAll("\\", "/").replace(/\/+$/, "");
  return normalizeAbsoluteSimPath(`${base}/${trimmed.replaceAll("\\", "/")}`, isWin);
}

function matchSimReadOnlyRoot(
  rawPath: string,
  readOnlyRoots: readonly string[],
  simCwd: string | undefined,
  isWin: boolean,
): { matchedRoot: string; resolvedPath: string } | null {
  const resolved = resolveSimPathForRootCheck(rawPath, simCwd, isWin);
  if (!resolved) return null;
  const hasWinDrive = /^[a-z]:\//.test(resolved);
  for (const rawRoot of readOnlyRoots) {
    const trimmedRoot = rawRoot.trim();
    if (!trimmedRoot) continue;
    const normRoot = normalizeAbsoluteSimPath(trimmedRoot, isWin || hasWinDrive);
    const cmpPath = isWin || hasWinDrive || /^[a-z]:\//.test(normRoot) ? resolved.toLowerCase() : resolved;
    const cmpRoot = isWin || hasWinDrive || /^[a-z]:\//.test(normRoot) ? normRoot.toLowerCase() : normRoot;
    if (
      cmpPath === cmpRoot ||
      (cmpRoot === "/" ? cmpPath.startsWith("/") : cmpPath.startsWith(`${cmpRoot}/`))
    ) {
      return { matchedRoot: trimmedRoot, resolvedPath: resolved };
    }
  }
  return null;
}

function isSimShellCommandReadOnly(commandText: string): boolean {
  const trimmed = commandText.trim();
  if (!trimmed) return true;
  // Redirections (>, >>, >|, &>, 1>, 2>) or command substitution mutating files -> fail-closed
  if (/(?:^|[^0-9])(?:[0-9]*>>?|&>>?|>\|)\s*\S/.test(trimmed)) return false;
  if (/\b(?:sed|perl|ruby)\b[^\r\n;|&]*\s-i(?:\S*)?(?:\s|$)/.test(trimmed)) return false;

  const segments = trimmed
    .split(/\s*(?:&&|\|\||;|\|)\s*/)
    .map((s) => s.trim())
    .filter(Boolean);
  if (segments.length === 0) return true;

  for (const seg of segments) {
    const tokens = seg.split(/\s+/).filter(Boolean);
    let idx = 0;
    // Skip leading env assignments (FOO=bar)
    while (idx < tokens.length && /^[A-Za-z_][A-Za-z0-9_]*=/.test(tokens[idx]!)) {
      idx += 1;
    }
    const rawCmd = tokens[idx];
    if (!rawCmd) continue;
    const baseCmd = rawCmd
      .replace(/^["']|["']$/g, "")
      .replaceAll("\\", "/")
      .split("/")
      .pop()!
      .toLowerCase()
      .replace(/\.exe$/, "");

    if (baseCmd === "find") {
      if (/\s-(?:delete|exec|execdir|ok|okdir|fprint|fprint0|fprintf|fls)\b/i.test(seg)) {
        return false;
      }
      continue;
    }

    if (baseCmd === "git") {
      let gIdx = idx + 1;
      while (gIdx < tokens.length && tokens[gIdx]!.startsWith("-")) {
        const flag = tokens[gIdx]!;
        if (flag === "-C" || flag === "-c" || flag === "--git-dir" || flag === "--work-tree") {
          gIdx += 2;
        } else {
          gIdx += 1;
        }
      }
      const sub = (tokens[gIdx] ?? "").toLowerCase();
      if (SIM_READ_ONLY_GIT_SUBCMDS.has(sub)) continue;
      if ((sub === "branch" || sub === "tag" || sub === "remote") && !/\s-(?:d|D|m|M|f|a|s|u)\b|--(?:delete|force|move|copy|set-url|add|remove)\b/.test(seg)) {
        const restArgs = tokens.slice(gIdx + 1).filter((t) => !t.startsWith("-"));
        if (restArgs.length === 0 || (sub === "remote" && restArgs[0] === "show")) {
          continue;
        }
      }
      return false;
    }

    if (!SIM_READ_ONLY_SHELL_CMDS.has(baseCmd)) {
      return false;
    }
  }
  return true;
}

function collectSimReadOnlyPaths(
  filePath: string | undefined,
  input: Record<string, unknown>,
  commandText: string | undefined,
): string[] {
  const out = new Set<string>(collectSimPaths(filePath, input, commandText));

  // Extract paths from apply_patch / patch headers and changes maps
  for (const key of ["apply_patch", "patch", "diff"] as const) {
    const val = input[key];
    if (typeof val === "string") {
      for (const m of val.matchAll(/^\*\*\*\s+(?:Update|Add|Delete|Move to)\s+File:\s*(.+)$/gm)) {
        if (m[1]?.trim()) out.add(m[1].trim());
      }
      for (const m of val.matchAll(/^\+\+\+\s+(?:b\/)?(.+)$/gm)) {
        const p = m[1]?.trim();
        if (p && p !== "/dev/null") out.add(p);
      }
    }
  }
  if (input.changes && typeof input.changes === "object" && !Array.isArray(input.changes)) {
    for (const key of Object.keys(input.changes as Record<string, unknown>)) {
      if (key.trim()) out.add(key.trim());
    }
  }

  // Extract redirection targets, `git -C <dir>`, and `cd <dir>` targets from shell commands
  if (commandText) {
    for (const m of commandText.matchAll(/(?:[0-9]*>>?|&>>?|>\|)\s*(?:"([^"]+)"|'([^']+)'|([^\s;|&]+))/g)) {
      const target = (m[1] ?? m[2] ?? m[3] ?? "").trim();
      if (target) out.add(target);
    }
    for (const m of commandText.matchAll(/\b(?:git\s+-C|cd)\s+(?:"([^"]+)"|'([^']+)'|([^\s;|&]+))/g)) {
      const target = (m[1] ?? m[2] ?? m[3] ?? "").trim();
      if (target) out.add(target);
    }
  }

  return [...out];
}

function evaluateSimReadOnlyRoots(params: {
  toolName: string;
  inputObj: Record<string, unknown>;
  commandText: string | undefined;
  filePath: string | undefined;
  readOnlyRoots: readonly string[];
  simCwd: string | undefined;
  platform: string | undefined;
}): { blocked: false } | { blocked: true; matchedRoot: string; targetPath: string; detail: string } {
  const cleanRoots = params.readOnlyRoots.map((r) => r.trim()).filter(Boolean);
  if (cleanRoots.length === 0) return { blocked: false };

  const isWin = params.platform === "win32";
  const paths = collectSimReadOnlyPaths(params.filePath, params.inputObj, params.commandText);

  if (params.commandText) {
    if (isSimShellCommandReadOnly(params.commandText)) {
      return { blocked: false };
    }
    for (const p of paths) {
      const hit = matchSimReadOnlyRoot(p, cleanRoots, params.simCwd, isWin);
      if (hit) {
        return {
          blocked: true,
          matchedRoot: hit.matchedRoot,
          targetPath: hit.resolvedPath,
          detail: `Mutating command targets readOnlyRoot "${hit.matchedRoot}" (${hit.resolvedPath})`,
        };
      }
    }
    if (params.simCwd) {
      const hit = matchSimReadOnlyRoot(params.simCwd, cleanRoots, undefined, isWin);
      if (hit) {
        const hasBareRelativeArg =
          paths.length === 0 ||
          params.commandText
            .split(/\s+/)
            .slice(1)
            .some(
              (tok) =>
                tok.length > 0 &&
                !tok.startsWith("-") &&
                !/^[|&;<>]+$/.test(tok) &&
                !isAbsoluteSimPath(tok.replace(/^["']|["']$/g, "")),
            );
        if (hasBareRelativeArg) {
          return {
            blocked: true,
            matchedRoot: hit.matchedRoot,
            targetPath: hit.resolvedPath,
            detail: `Mutating command executes inside readOnlyRoot "${hit.matchedRoot}" (${hit.resolvedPath})`,
          };
        }
      }
    }
    return { blocked: false };
  }

  const hasPatchOrChanges =
    typeof params.inputObj.apply_patch === "string" ||
    typeof params.inputObj.patch === "string" ||
    (Boolean(params.inputObj.changes) &&
      typeof params.inputObj.changes === "object" &&
      !Array.isArray(params.inputObj.changes));

  if (
    !hasPatchOrChanges &&
    READ_ONLY_TOOL_RE.test(params.toolName) &&
    !WRITE_OR_EXEC_TOOL_RE.test(params.toolName)
  ) {
    return { blocked: false };
  }

  const isMutatingTool =
    hasPatchOrChanges ||
    WRITE_OR_EXEC_TOOL_RE.test(params.toolName) ||
    params.toolName === "nous_worktree_remove";
  if (!isMutatingTool) {
    return { blocked: false };
  }

  for (const p of paths) {
    const hit = matchSimReadOnlyRoot(p, cleanRoots, params.simCwd, isWin);
    if (hit) {
      return {
        blocked: true,
        matchedRoot: hit.matchedRoot,
        targetPath: hit.resolvedPath,
        detail: `Mutating tool "${params.toolName}" targets readOnlyRoot "${hit.matchedRoot}" (${hit.resolvedPath})`,
      };
    }
  }
  if (paths.length === 0 && params.simCwd) {
    const hit = matchSimReadOnlyRoot(params.simCwd, cleanRoots, undefined, isWin);
    if (hit) {
      return {
        blocked: true,
        matchedRoot: hit.matchedRoot,
        targetPath: hit.resolvedPath,
        detail: `Mutating tool "${params.toolName}" operates inside readOnlyRoot "${hit.matchedRoot}" (${hit.resolvedPath})`,
      };
    }
  }
  return { blocked: false };
}

function collectSimPaths(
  filePath: string | undefined,
  input: Record<string, unknown>,
  commandText: string | undefined,
): string[] {
  const out: string[] = [];
  const push = (val: unknown) => {
    if (typeof val === "string" && val.trim()) out.push(val.trim());
  };
  push(filePath);
  for (const key of SIM_PATH_KEYS) {
    push(input[key]);
  }
  if (commandText) {
    for (const token of commandText.split(/\s+/)) {
      const stripped = token.replace(/^["']|["']$/g, "");
      if (stripped && !stripped.startsWith("-") && (stripped.includes("/") || stripped.includes("\\"))) {
        out.push(stripped);
      }
    }
  }
  return [...new Set(out)];
}

function evaluateSimCommandRisk(
  commandText: string,
  opts: {
    safeCleanRoots: readonly string[];
    protectedBranchPatterns: readonly string[];
  },
): {
  matchedRule: string;
  riskTier: ApprovalRiskTier;
  denyAllowSession: boolean;
  targetScope: string;
  detail: string;
} | null {
  for (const rule of HARD_L2_COMMAND_RULES) {
    if (rule.regex.test(commandText)) {
      return {
        matchedRule: rule.id,
        riskTier: "hard_l2",
        denyAllowSession: true,
        targetScope: "*",
        detail: rule.desc,
      };
    }
  }

  // Classify `git push` -> Hard L2 (`git_push_dangerous`) vs Soft L2 (`git_push_feature`)
  const gitPushMatch = /\bgit(?:\s+-\S+(?:\s+\S+)?)*\s+push\b([^\r\n;&|]*)/i.exec(commandText);
  if (gitPushMatch) {
    const rest = gitPushMatch[1] ?? "";
    const isForceOrDelete =
      /(?:^|\s)(?:-[a-zA-Z]*f[a-zA-Z]*|--force(?:-with-lease|-if-includes)?|--delete|--mirror|--all|--tags)\b/i.test(
        rest,
      );
    const positional = rest
      .trim()
      .split(/\s+/)
      .filter((t) => t && !t.startsWith("-"));
    const rawRefspec = positional.length >= 2 ? positional[1]! : positional[0] ?? "";
    const targetBranch = rawRefspec.includes(":")
      ? rawRefspec.split(":").pop()!.trim()
      : rawRefspec.trim();
    const isProtected =
      targetBranch.length > 0 &&
      opts.protectedBranchPatterns.some((pat) => matchesBranchGlob(targetBranch, pat));

    if (isForceOrDelete || isProtected) {
      return {
        matchedRule: "git_push_dangerous",
        riskTier: "hard_l2",
        denyAllowSession: true,
        targetScope: targetBranch || "*",
        detail: isForceOrDelete
          ? "Force/destructive git push requires Hard L2 approval"
          : `Pushing to protected branch "${targetBranch}" requires Hard L2 approval`,
      };
    }
    return {
      matchedRule: "git_push_feature",
      riskTier: "soft_l2",
      denyAllowSession: false,
      targetScope: targetBranch || "*",
      detail: `Feature branch git push${targetBranch ? ` (${targetBranch})` : ""} triggers Soft L2 approval`,
    };
  }

  // Classify `rm -rf` -> Auto L1 if every target lives strictly inside `safeCleanRoots`, else Soft L2
  const rmMatch =
    /\brm\s+(?:-[a-zA-Z]*r[a-zA-Z]*f|-[a-zA-Z]*f[a-zA-Z]*r|-r\s+-f|-f\s+-r|--recursive\s+--force|--force\s+--recursive)\b([^\r\n;&|]*)/i.exec(
      commandText,
    );
  if (rmMatch) {
    const rest = (rmMatch[1] ?? "").trim();
    const targets = rest
      .split(/\s+/)
      .filter((t) => t && !t.startsWith("-"));
    const allSafe =
      targets.length > 0 &&
      targets.every((t) => isUnderSafeCleanRoot(t, opts.safeCleanRoots));
    if (!allSafe) {
      return {
        matchedRule: "rm_recursive_force",
        riskTier: "soft_l2",
        denyAllowSession: false,
        targetScope: "*",
        detail: "Recursive forced deletion (rm -rf) outside safeCleanRoots triggers Soft L2 approval",
      };
    }
  }

  if (/\bRemove-Item\b[^\r\n;&|]*(?:-Recurse\b[^\r\n;&|]*-Force\b|-Force\b[^\r\n;&|]*-Recurse\b)/i.test(commandText)) {
    return {
      matchedRule: "powershell_remove_item_force",
      riskTier: "soft_l2",
      denyAllowSession: false,
      targetScope: "*",
      detail: "PowerShell Remove-Item -Recurse -Force triggers Soft L2 approval",
    };
  }

  if (/\b(?:rmdir|rd)\b[^\r\n;&|]*\/s\b/i.test(commandText)) {
    return {
      matchedRule: "windows_rmdir_s",
      riskTier: "soft_l2",
      denyAllowSession: false,
      targetScope: "*",
      detail: "Windows rmdir /s triggers Soft L2 approval",
    };
  }

  return null;
}

function findMatchingGrant(
  grants: readonly ApprovalGrantRecord[],
  candidateRules: readonly string[],
  targetScope: string,
): ApprovalGrantRecord | undefined {
  const normTarget = targetScope.trim() || "*";
  for (const grant of grants) {
    if (isHardL2Rule(grant.matchedRule)) continue;
    if (!candidateRules.includes(grant.matchedRule)) continue;
    if (grant.targetScope === "*" || grant.targetScope === normTarget) {
      return grant;
    }
  }
  return undefined;
}

function evaluateSimInvariantGuards(
  guards: readonly InvariantGuardRule[],
  commandText: string | undefined,
  candidatePaths: readonly string[],
): {
  winningGuard: InvariantGuardRule | null;
  matchedRules: PolicySimulationMatchedRule[];
} {
  const matchedRules: PolicySimulationMatchedRule[] = [];
  let firstDeny: InvariantGuardRule | null = null;
  let firstEscalate: InvariantGuardRule | null = null;

  for (const guard of guards) {
    let matched = false;
    if (guard.matchKind === "cmd" && commandText) {
      matched = commandText.toLowerCase().includes(guard.pattern.trim().toLowerCase());
    } else if (guard.matchKind === "cmd_regex" && commandText) {
      const compiled = validateInvariantGuardRegex(guard.pattern);
      if (compiled.ok) {
        matched = compiled.regex.test(commandText);
      }
    } else if (guard.matchKind === "path" && candidatePaths.length > 0) {
      matched = candidatePaths.some((p) => matchesSimGuardPath(p, guard.pattern));
    }
    if (!matched) continue;

    matchedRules.push({
      layer: "invariant_guard",
      ruleId: `invariant_guard:${guard.invariantId}`,
      action: guard.action === "deny" ? "deny" : "ask_l2",
      detail: `[${guard.invariantId}] ${guard.rule} (${guard.matchKind}=${guard.pattern})`,
      ...(guard.action === "escalate_l2" ? { riskTier: "hard_l2" as const } : {}),
    });
    if (guard.action === "deny" && !firstDeny) {
      firstDeny = guard;
    } else if (guard.action === "escalate_l2" && !firstEscalate) {
      firstEscalate = guard;
    }
  }

  return {
    winningGuard: firstDeny ?? firstEscalate,
    matchedRules,
  };
}

export function registerBotRoutes(app: Hono, ctx: HubContext): void {
  app.get("/api/v1/bots", (c) =>
    c.json({ bots: ctx.orchestrator.listBots().map((bot) => sanitizeBotForApiResponse(bot)) }),
  );

  app.post("/api/v1/bots", async (c) => {
    try {
      const body = (await c.req.json()) as Parameters<CoreOrchestrator["createBot"]>[0];
      const bot = ctx.orchestrator.createBot(body);
      return c.json({ bot: sanitizeBotForApiResponse(bot) }, 201);
    } catch (err) {
      if (err instanceof GuardrailError) {
        return c.json({ error: err.code, message: err.message }, 400);
      }
      if (err instanceof Error && err.name === "ZodError") {
        return c.json({ error: "VALIDATION_ERROR", message: err.message }, 400);
      }
      throw err;
    }
  });

  app.patch("/api/v1/bots/:id", async (c) => {
    try {
      const botRef = c.req.param("id");
      const rawBody = (await c.req.json()) as Parameters<CoreOrchestrator["updateBot"]>[1];
      const existing = ctx.orchestrator.getBotByNameOrId(botRef);
      if (!existing) {
        return c.json({ error: "BOT_NOT_FOUND", message: `Unknown bot: ${botRef}` }, 404);
      }
      let nextBody = rawBody;
      if (Array.isArray(rawBody?.mcpServers)) {
        const parsedIncoming = rawBody.mcpServers.map((srv) => McpServerConfigSchema.parse(srv));
        nextBody = {
          ...rawBody,
          mcpServers: hydrateMaskedMcpServers(parsedIncoming, existing.mcpServers),
        };
      }
      const bot = ctx.orchestrator.updateBot(existing.id, nextBody);
      if (!bot) {
        return c.json({ error: "BOT_NOT_FOUND", message: `Unknown bot: ${botRef}` }, 404);
      }
      return c.json({ bot: sanitizeBotForApiResponse(bot) });
    } catch (err) {
      if (err instanceof GuardrailError) {
        return c.json({ error: err.code, message: err.message }, 400);
      }
      if ((err instanceof Error && err.name === "ZodError") || err instanceof SyntaxError) {
        return c.json({ error: "VALIDATION_ERROR", message: err.message }, 400);
      }
      throw err;
    }
  });

  app.post("/api/v1/bots/:id/mcp-servers/probe", async (c) => {
    try {
      const botRef = c.req.param("id");
      const bot = ctx.orchestrator.getBotByNameOrId(botRef);
      if (!bot) {
        return c.json({ error: "BOT_NOT_FOUND", message: `Unknown bot: ${botRef}` }, 404);
      }
      const raw = (await c.req.json()) as unknown;
      const parsed = McpServerProbeRequestSchema.parse(raw);

      let targetServer;
      if ("serverName" in parsed) {
        const match = bot.mcpServers.find(
          (s) => s.name.trim().toLowerCase() === parsed.serverName.trim().toLowerCase(),
        );
        if (!match) {
          return c.json(
            {
              error: "MCP_SERVER_NOT_FOUND",
              message: `Unknown MCP server "${parsed.serverName}" on bot "${bot.name}"`,
            },
            404,
          );
        }
        targetServer = match;
      } else {
        targetServer = hydrateMaskedMcpServer(parsed.server, bot.mcpServers);
      }

      const result = await probeMcpServer(targetServer, {
        nodeOnline: ctx.nodeBridge.isNodeConnected(bot.defaultNodeId),
        targetNodeId: bot.defaultNodeId,
      });
      return c.json(result);
    } catch (err) {
      if (err instanceof GuardrailError) {
        return c.json({ ok: false, error: err.code, message: err.message }, 400);
      }
      if ((err instanceof Error && err.name === "ZodError") || err instanceof SyntaxError) {
        return c.json({ ok: false, error: "VALIDATION_ERROR", message: err.message }, 400);
      }
      throw err;
    }
  });

  app.get("/api/v1/bots/:id/approval-rules", (c) => {
    const botRef = c.req.param("id");
    const bot = ctx.orchestrator.getBotByNameOrId(botRef);
    if (!bot) {
      return c.json({ error: "BOT_NOT_FOUND", message: `Unknown bot: ${botRef}` }, 404);
    }
    return c.json({
      botId: bot.id,
      approvalRules: bot.approvalRules ?? ApprovalRulesConfigSchema.parse({}),
    });
  });

  app.post("/api/v1/bots/:id/approval-rules", async (c) => {
    try {
      const botRef = c.req.param("id");
      const raw = (await c.req.json()) as Record<string, unknown>;
      const rulesPayload =
        raw && typeof raw === "object" && "approvalRules" in raw
          ? raw.approvalRules
          : raw;
      const bot = ctx.orchestrator.updateBot(botRef, {
        approvalRules:
          rulesPayload === null
            ? null
            : ApprovalRulesConfigSchema.parse(rulesPayload ?? {}),
      });
      if (!bot) {
        return c.json({ error: "BOT_NOT_FOUND", message: `Unknown bot: ${botRef}` }, 404);
      }
      return c.json({
        ok: true,
        botId: bot.id,
        approvalRules: bot.approvalRules ?? ApprovalRulesConfigSchema.parse({}),
        bot: sanitizeBotForApiResponse(bot),
      });
    } catch (err) {
      if (err instanceof GuardrailError) {
        return c.json({ error: err.code, message: err.message }, 400);
      }
      if ((err instanceof Error && err.name === "ZodError") || err instanceof SyntaxError) {
        return c.json({ error: "VALIDATION_ERROR", message: err.message }, 400);
      }
      throw err;
    }
  });

  app.post("/api/v1/bots/:id/policy/simulate", async (c) => {
    try {
      const botRef = c.req.param("id");
      const bot = ctx.orchestrator.getBotByNameOrId(botRef);
      if (!bot) {
        return c.json({ error: "BOT_NOT_FOUND", message: `Unknown bot: ${botRef}` }, 404);
      }

      const raw = (await c.req.json()) as unknown;
      const parsed = PolicySimulateRequestSchema.parse(raw);

      const session = parsed.sessionId
        ? ctx.orchestrator.getSession(parsed.sessionId)
        : null;
      if (parsed.sessionId && !session) {
        return c.json(
          { error: "SESSION_NOT_FOUND", message: `Unknown session: ${parsed.sessionId}` },
          404,
        );
      }

      const simulatedLevel: PermissionLevel =
        parsed.permissionLevel ??
        (session
          ? ctx.orchestrator.getSessionEffectivePermission(session.id)
          : bot.permissionPolicy);

      const toolName = parsed.toolName;
      const inputObj: Record<string, unknown> = {
        ...(parsed.input ?? {}),
        ...(parsed.command !== undefined ? { command: parsed.command } : {}),
        ...(parsed.filePath !== undefined
          ? { filePath: parsed.filePath, path: parsed.filePath }
          : {}),
      };

      const commandText =
        parsed.command?.trim() ||
        (typeof inputObj.command === "string" && inputObj.command.trim()
          ? inputObj.command.trim()
          : typeof inputObj.cmd === "string" && inputObj.cmd.trim()
            ? inputObj.cmd.trim()
            : typeof inputObj.CommandLine === "string" && inputObj.CommandLine.trim()
              ? inputObj.CommandLine.trim()
              : undefined);
      const candidatePaths = collectSimPaths(parsed.filePath, inputObj, commandText);

      const matchedRules: PolicySimulationMatchedRule[] = [];

      // 1. Check whether toolName is a Hub-controlled MCP tool
      const hubToolSpec = ctx.tools.listTools().find((t) => t.name === toolName) ?? null;
      let hubToolEffectiveLevel: PermissionLevel | null = hubToolSpec ? hubToolSpec.level : null;
      let hubToolDenyAllowSession = false;
      let hubToolMatchedRule: string | null = null;
      let hubToolTargetScope = "*";

      if (hubToolSpec) {
        const toolGroup: McpToolGroup = hubToolSpec.group ?? "core";
        const effectiveGroups = session ? session.effectiveToolGroups : (bot.toolGroups ?? null);
        const groupBlocked = isOptInMcpToolGroup(toolGroup)
          ? effectiveGroups === null || !effectiveGroups.includes(toolGroup)
          : effectiveGroups !== null && !effectiveGroups.includes(toolGroup);

        if (groupBlocked) {
          matchedRules.push({
            layer: "tool_group",
            ruleId: `tool_group:${toolGroup}`,
            action: "deny",
            detail: `Tool "${toolName}" belongs to disabled group "${toolGroup}"`,
          });
          return c.json({
            ok: true,
            botId: bot.id,
            botName: bot.name,
            toolName,
            verdict: "deny" as const,
            effectiveLevel: simulatedLevel,
            winningLayer: "tool_group" as const,
            reason: redactSecrets(
              `Tool "${toolName}" (group "${toolGroup}") is not enabled for Bot "${bot.name}"`,
            ),
            matchedRules,
          });
        }

        // Dynamic L2 escalations on known Hub controlled tools (read-only simulation)
        if (toolName === "nous_browser_act" && inputObj.action === "upload") {
          hubToolEffectiveLevel = "L2";
          hubToolMatchedRule = "hub_tool:nous_browser_act:upload";
        } else if (
          toolName === "nous_lifecycle_manage" &&
          (inputObj.action === "restart" || inputObj.action === "upgrade")
        ) {
          hubToolEffectiveLevel = "L2";
          hubToolMatchedRule = "hub_tool:nous_lifecycle_manage";
        } else if (toolName === "nous_channel_send") {
          hubToolEffectiveLevel = "L2";
          hubToolMatchedRule = "hub_tool:nous_channel_send";
          hubToolDenyAllowSession = true;
        } else if (toolName === "nous_worktree_remove") {
          hubToolEffectiveLevel = "L2";
          hubToolMatchedRule = "hub_tool:nous_worktree_remove";
        } else if (toolName === "nous_computer_launch_app") {
          hubToolEffectiveLevel = "L2";
          hubToolMatchedRule = "hub_tool:nous_computer_launch_app";
          if (typeof inputObj.appId === "string" && inputObj.appId.trim()) {
            hubToolTargetScope = inputObj.appId.trim();
          }
        } else if (hubToolEffectiveLevel === "L2") {
          hubToolMatchedRule = `hub_tool:${toolName}`;
        }

        if (hubToolMatchedRule && isHardL2Rule(hubToolMatchedRule)) {
          hubToolDenyAllowSession = true;
        }
      }

      // 2. Hard L0 read-only ceiling (overrides bypass and grants)
      if (simulatedLevel === "L0") {
        const l0Blocked = hubToolSpec
          ? hubToolEffectiveLevel !== "L0"
          : Boolean(commandText) ||
            WRITE_OR_EXEC_TOOL_RE.test(toolName) ||
            !READ_ONLY_TOOL_RE.test(toolName);
        if (l0Blocked) {
          matchedRules.push({
            layer: "permission_policy",
            ruleId: "permission_policy:L0_readonly",
            action: "deny",
            detail: `L0 read-only ceiling blocks write/exec tool "${toolName}"`,
          });
          return c.json({
            ok: true,
            botId: bot.id,
            botName: bot.name,
            toolName,
            verdict: "deny" as const,
            effectiveLevel: "L0" as const,
            winningLayer: "permission_policy" as const,
            reason: redactSecrets(
              `Bot "${bot.name}" is constrained to L0 read-only policy; "${toolName}" is blocked.`,
            ),
            matchedRules,
          });
        }
      }

      const targetNodeId = session?.nodeId ?? bot.defaultNodeId;
      const targetNode = targetNodeId ? ctx.orchestrator.getNode(targetNodeId) : null;
      const nodeApprovalRules = targetNodeId
        ? ctx.nodeBridge.getNodeApprovalRules?.(targetNodeId)
        : undefined;
      const simCwd =
        (typeof inputObj.cwd === "string" && inputObj.cwd.trim() ? inputObj.cwd.trim() : undefined) ??
        session?.worktreePath?.trim() ??
        bot.homeDir?.trim() ??
        undefined;

      // 2b. Node-level `readOnlyRoots` hard deny (evaluated BEFORE bypass & grants, matching NodeAgent runtime)
      if (targetNode?.readOnlyRoots && targetNode.readOnlyRoots.length > 0) {
        const roVerdict = evaluateSimReadOnlyRoots({
          toolName,
          inputObj,
          commandText,
          filePath: parsed.filePath,
          readOnlyRoots: targetNode.readOnlyRoots,
          simCwd,
          platform: targetNode.platform,
        });
        if (roVerdict.blocked) {
          matchedRules.push({
            layer: "read_only_root",
            ruleId: "read_only_root",
            action: "deny",
            detail: redactSecrets(roVerdict.detail),
          });
          return c.json({
            ok: true,
            botId: bot.id,
            botName: bot.name,
            toolName,
            verdict: "deny" as const,
            effectiveLevel: simulatedLevel,
            winningLayer: "read_only_root" as const,
            reason: redactSecrets(
              `Blocked by Node "${targetNode.id}" readOnlyRoots ("${roVerdict.matchedRoot}"): ${roVerdict.detail}`,
            ),
            matchedRules,
          });
        }
      }

      // 3. Declarative L2 Invariant guardrails (`INVARIANTS.md` global + bot) — evaluated BEFORE bypass & grants!
      let invariantGuards: InvariantGuardRule[] = [];
      try {
        const botTarget = ctx.services.knowledge.botKnowledgeTarget(bot);
        const inv = ctx.knowledge.readInvariants(botTarget);
        invariantGuards = extractInvariantGuards(inv.entries, {
          scope: bot.slug ? `bot:${bot.slug}` : bot.id,
        }).guards;
      } catch {
        invariantGuards = [];
      }
      const invEval = evaluateSimInvariantGuards(invariantGuards, commandText, candidatePaths);
      matchedRules.push(...invEval.matchedRules);

      if (invEval.winningGuard?.action === "deny") {
        return c.json({
          ok: true,
          botId: bot.id,
          botName: bot.name,
          toolName,
          verdict: "deny" as const,
          effectiveLevel: simulatedLevel,
          winningLayer: "invariant_guard" as const,
          reason: redactSecrets(
            `Blocked by INVARIANTS.md guard [${invEval.winningGuard.invariantId}]: ${invEval.winningGuard.rule}`,
          ),
          matchedRules,
        });
      }

      // 4. Hub Lifecycle Hooks pure dry-run (`before_tool_call`) — zero side effects, zero network calls
      const hookDryRun = ctx.hooks.dryRun({
        event: "before_tool_call",
        botId: bot.id,
        toolName,
        args: inputObj,
        ...(commandText ? { userPrompt: commandText } : {}),
      });
      for (const h of hookDryRun.matchedHooks) {
        const mappedAction =
          h.action === "deny"
            ? ("deny" as const)
            : h.action === "require_l2"
              ? ("ask_l2" as const)
              : h.action === "allow"
                ? ("allow" as const)
                : ("observe" as const);
        matchedRules.push({
          layer: "lifecycle_hook",
          ruleId: `hub_hook:${h.id}`,
          action: mappedAction,
          detail: redactSecrets(h.reason ?? `Hook "${h.name}" (${h.action})`),
          ...(mappedAction === "ask_l2" ? { riskTier: "hard_l2" as const } : {}),
        });
      }

      if (hookDryRun.effectiveDecision === "deny") {
        const denyingHook = hookDryRun.matchedHooks.find((h) => h.action === "deny");
        return c.json({
          ok: true,
          botId: bot.id,
          botName: bot.name,
          toolName,
          verdict: "deny" as const,
          effectiveLevel: simulatedLevel,
          winningLayer: "lifecycle_hook" as const,
          reason: redactSecrets(
            denyingHook?.reason ??
              `Denied by guard hook "${denyingHook?.id ?? "unknown"}"`,
          ),
          matchedRules,
        });
      }

      // Hard L2 escalations from Invariant Guard or Lifecycle Hook cannot be bypassed by `bypass` or grants
      if (invEval.winningGuard?.action === "escalate_l2") {
        return c.json({
          ok: true,
          botId: bot.id,
          botName: bot.name,
          toolName,
          verdict: "ask_l2" as const,
          effectiveLevel: "L2" as const,
          winningLayer: "invariant_guard" as const,
          reason: redactSecrets(
            `Escalated to Hard L2 by INVARIANTS.md guard [${invEval.winningGuard.invariantId}]: ${invEval.winningGuard.rule}`,
          ),
          matchedRules,
        });
      }

      if (hookDryRun.effectiveDecision === "require_l2") {
        const escHook = hookDryRun.matchedHooks.find((h) => h.action === "require_l2");
        return c.json({
          ok: true,
          botId: bot.id,
          botName: bot.name,
          toolName,
          verdict: "ask_l2" as const,
          effectiveLevel: "L2" as const,
          winningLayer: "lifecycle_hook" as const,
          reason: redactSecrets(
            escHook?.reason ??
              `Escalated to Hard L2 by guard hook "${escHook?.id ?? "unknown"}"`,
          ),
          matchedRules,
        });
      }

      // Active standing grants (session lane/tree/bot if sessionId given, else bot-scoped grants)
      const activeGrants = session
        ? ctx.orchestrator.listApprovalGrants({ sessionId: session.id })
        : ctx.orchestrator.listApprovalGrants({ botId: bot.id, scopeKind: "bot" });
      const mergedRules = mergeApprovalRulesConfig(nodeApprovalRules, bot.approvalRules);
      const { sanitized: ruleOverrides } = inspectApprovalRuleOverrides(mergedRules.ruleOverrides);

      // 5a. Hub-controlled MCP tool evaluation
      if (hubToolSpec) {
        if (hubToolEffectiveLevel === "L2") {
          const ruleId = hubToolMatchedRule ?? `hub_tool:${toolName}`;
          const baseToolRule = `hub_tool:${toolName}`;
          let effectiveDenyAllowSession =
            hubToolDenyAllowSession || isHardL2Rule(ruleId) || isHardL2Rule(baseToolRule);
          let overrideAllowsL1 = false;
          let riskTier: ApprovalRiskTier = effectiveDenyAllowSession ? "hard_l2" : "soft_l2";

          if (!effectiveDenyAllowSession) {
            for (const key of [ruleId, baseToolRule, toolName]) {
              if (Object.prototype.hasOwnProperty.call(ruleOverrides, key)) {
                const mode: ApprovalRuleOverride | undefined = ruleOverrides[key];
                if (mode === "allow_l1") {
                  overrideAllowsL1 = true;
                  matchedRules.push({
                    layer: "approval_rules",
                    ruleId: `override:${key}=allow_l1`,
                    action: "allow",
                    detail: `Bot approvalRules override downgrades Soft L2 "${key}" to L1`,
                  });
                } else if (mode === "hard_l2" || mode === "ask_once") {
                  effectiveDenyAllowSession = true;
                  riskTier = mode === "hard_l2" ? "hard_l2" : "soft_l2";
                }
                break;
              }
            }
          }

          if (overrideAllowsL1) {
            return c.json({
              ok: true,
              botId: bot.id,
              botName: bot.name,
              toolName,
              verdict: "allow" as const,
              effectiveLevel: "L1" as const,
              winningLayer: "approval_rules" as const,
              reason: redactSecrets(
                `Hub tool "${toolName}" allowed as L1 via Bot approvalRules override.`,
              ),
              matchedRules,
            });
          }

          if (!effectiveDenyAllowSession) {
            const matchedGrant = findMatchingGrant(
              activeGrants,
              [ruleId, baseToolRule, toolName],
              hubToolTargetScope,
            );
            if (matchedGrant) {
              matchedRules.push({
                layer: "approval_grant",
                ruleId: matchedGrant.id,
                action: "allow",
                detail: `Covered by standing ${matchedGrant.scopeKind} grant (${matchedGrant.matchedRule}, scope=${matchedGrant.targetScope})`,
              });
              return c.json({
                ok: true,
                botId: bot.id,
                botName: bot.name,
                toolName,
                verdict: "allow" as const,
                effectiveLevel: "L1" as const,
                winningLayer: "approval_grant" as const,
                reason: redactSecrets(
                  `Allowed by standing ${matchedGrant.scopeKind} approval grant "${matchedGrant.id}" for "${matchedGrant.matchedRule}".`,
                ),
                matchedGrant,
                matchedRules,
              });
            }
          }

          matchedRules.push({
            layer: "hub_controlled_tool",
            ruleId,
            action: "ask_l2",
            detail: effectiveDenyAllowSession
              ? `Hub tool "${toolName}" requires per-call Hard L2 Owner approval`
              : `Hub tool "${toolName}" requires Soft L2 Owner approval`,
            riskTier,
          });
          return c.json({
            ok: true,
            botId: bot.id,
            botName: bot.name,
            toolName,
            verdict: "ask_l2" as const,
            effectiveLevel: "L2" as const,
            winningLayer: "hub_controlled_tool" as const,
            reason: redactSecrets(
              effectiveDenyAllowSession
                ? `Hub tool "${toolName}" (${ruleId}) is Hard L2 and requires explicit Owner approval every time.`
                : `Hub tool "${toolName}" (${ruleId}) requires Soft L2 Owner approval (no matching active grant).`,
            ),
            matchedRules,
          });
        }

        return c.json({
          ok: true,
          botId: bot.id,
          botName: bot.name,
          toolName,
          verdict: "allow" as const,
          effectiveLevel: hubToolEffectiveLevel ?? simulatedLevel,
          winningLayer: "hub_controlled_tool" as const,
          reason: redactSecrets(
            `Hub tool "${toolName}" (${hubToolEffectiveLevel ?? "L1"}) is permitted under ${simulatedLevel}.`,
          ),
          matchedRules,
        });
      }

      // 5b. Local ACP tool / shell command evaluation
      const acpPolicy = bot.acpPermissionPolicy ?? "auto_l1";
      if (acpPolicy === "bypass") {
        matchedRules.push({
          layer: "acp_policy",
          ruleId: "acp_policy:bypass",
          action: "allow",
          detail: "Bot local ACP policy is set to bypass (subject to L0, INVARIANTS & Hub Hooks)",
        });
        return c.json({
          ok: true,
          botId: bot.id,
          botName: bot.name,
          toolName,
          verdict: "allow" as const,
          effectiveLevel: simulatedLevel,
          winningLayer: "acp_policy" as const,
          reason: redactSecrets(
            `Allowed by Bot local ACP policy "bypass" (passed L0, INVARIANTS guards, and Lifecycle Hooks).`,
          ),
          matchedRules,
        });
      }

      const cmdRisk = commandText
        ? evaluateSimCommandRisk(commandText, {
            safeCleanRoots: mergedRules.safeCleanRoots,
            protectedBranchPatterns:
              mergedRules.protectedBranchPatterns.length > 0
                ? mergedRules.protectedBranchPatterns
                : DEFAULT_PROTECTED_BRANCH_PATTERNS,
          })
        : null;

      if (cmdRisk) {
        let effectiveDenyAllowSession =
          cmdRisk.denyAllowSession || isHardL2Rule(cmdRisk.matchedRule);
        let riskTier: ApprovalRiskTier = effectiveDenyAllowSession ? "hard_l2" : cmdRisk.riskTier;
        let overrideAllowsL1 = false;

        if (!effectiveDenyAllowSession && Object.prototype.hasOwnProperty.call(ruleOverrides, cmdRisk.matchedRule)) {
          const mode = ruleOverrides[cmdRisk.matchedRule];
          if (mode === "allow_l1") {
            overrideAllowsL1 = true;
            matchedRules.push({
              layer: "approval_rules",
              ruleId: `override:${cmdRisk.matchedRule}=allow_l1`,
              action: "allow",
              detail: `Bot approvalRules override downgrades "${cmdRisk.matchedRule}" to L1`,
            });
          } else if (mode === "hard_l2" || mode === "ask_once") {
            effectiveDenyAllowSession = true;
            riskTier = mode === "hard_l2" ? "hard_l2" : "soft_l2";
          }
        }

        if (overrideAllowsL1 && acpPolicy !== "strict_ask") {
          return c.json({
            ok: true,
            botId: bot.id,
            botName: bot.name,
            toolName,
            verdict: "allow" as const,
            effectiveLevel: "L1" as const,
            winningLayer: "approval_rules" as const,
            reason: redactSecrets(
              `Command matched "${cmdRisk.matchedRule}", downgraded to L1 by Bot approvalRules.`,
            ),
            matchedRules,
          });
        }

        if (!effectiveDenyAllowSession) {
          const matchedGrant = findMatchingGrant(
            activeGrants,
            [cmdRisk.matchedRule],
            cmdRisk.targetScope,
          );
          if (matchedGrant) {
            matchedRules.push({
              layer: "approval_grant",
              ruleId: matchedGrant.id,
              action: "allow",
              detail: `Covered by standing ${matchedGrant.scopeKind} grant (${matchedGrant.matchedRule}, scope=${matchedGrant.targetScope})`,
            });
            return c.json({
              ok: true,
              botId: bot.id,
              botName: bot.name,
              toolName,
              verdict: "allow" as const,
              effectiveLevel: "L1" as const,
              winningLayer: "approval_grant" as const,
              reason: redactSecrets(
                `Soft L2 rule "${cmdRisk.matchedRule}" is covered by active ${matchedGrant.scopeKind} grant "${matchedGrant.id}".`,
              ),
              matchedGrant,
              matchedRules,
            });
          }
        }

        matchedRules.push({
          layer: "approval_rules",
          ruleId: cmdRisk.matchedRule,
          action: "ask_l2",
          detail: cmdRisk.detail,
          riskTier,
        });
        return c.json({
          ok: true,
          botId: bot.id,
          botName: bot.name,
          toolName,
          verdict: "ask_l2" as const,
          effectiveLevel: "L2" as const,
          winningLayer: "approval_rules" as const,
          reason: redactSecrets(
            `${cmdRisk.detail} (rule=${cmdRisk.matchedRule}, tier=${riskTier}).`,
          ),
          matchedRules,
        });
      }

      if (acpPolicy === "strict_ask") {
        const matchedGrant = findMatchingGrant(activeGrants, ["policy_strict_ask"], "*");
        if (matchedGrant) {
          matchedRules.push({
            layer: "approval_grant",
            ruleId: matchedGrant.id,
            action: "allow",
            detail: `Covered by standing ${matchedGrant.scopeKind} grant for policy_strict_ask`,
          });
          return c.json({
            ok: true,
            botId: bot.id,
            botName: bot.name,
            toolName,
            verdict: "allow" as const,
            effectiveLevel: "L1" as const,
            winningLayer: "approval_grant" as const,
            reason: redactSecrets(
              `Strict-ask escalation covered by standing ${matchedGrant.scopeKind} grant "${matchedGrant.id}".`,
            ),
            matchedGrant,
            matchedRules,
          });
        }
        matchedRules.push({
          layer: "acp_policy",
          ruleId: "policy_strict_ask",
          action: "ask_l2",
          detail: 'Bot ACP policy "strict_ask" requires approval for non-exempt tool calls',
          riskTier: "soft_l2",
        });
        return c.json({
          ok: true,
          botId: bot.id,
          botName: bot.name,
          toolName,
          verdict: "ask_l2" as const,
          effectiveLevel: "L2" as const,
          winningLayer: "acp_policy" as const,
          reason: redactSecrets(
            `Bot "${bot.name}" uses ACP policy "strict_ask"; "${toolName}" requires Owner approval.`,
          ),
          matchedRules,
        });
      }

      matchedRules.push({
        layer: "acp_policy",
        ruleId: "acp_policy:auto_l1",
        action: "allow",
        detail: `Permitted automatically under ${simulatedLevel} / auto_l1`,
      });
      return c.json({
        ok: true,
        botId: bot.id,
        botName: bot.name,
        toolName,
        verdict: "allow" as const,
        effectiveLevel: simulatedLevel,
        winningLayer: "acp_policy" as const,
        reason: redactSecrets(
          `Tool "${toolName}" is permitted automatically under ${simulatedLevel} (${acpPolicy}).`,
        ),
        matchedRules,
      });
    } catch (err) {
      if (err instanceof GuardrailError) {
        return c.json({ error: err.code, message: err.message }, 400);
      }
      if ((err instanceof Error && err.name === "ZodError") || err instanceof SyntaxError) {
        return c.json({ error: "VALIDATION_ERROR", message: err.message }, 400);
      }
      throw err;
    }
  });

  app.delete("/api/v1/bots/:id", (c) => {
    const botRef = c.req.param("id");
    const existing = ctx.orchestrator.getBotByNameOrId(botRef);
    if (!existing) {
      return c.json({ error: "BOT_NOT_FOUND", message: `Unknown bot: ${botRef}` }, 404);
    }
    // Best-effort cancel any active runs & purge node fencedGenerations before removing bot sessions
    const botSessions = ctx.orchestrator.listSessions().filter((s) => s.botId === existing.id);
    for (const s of botSessions) {
      const active = ctx.orchestrator.getActiveRun(s.id);
      const targetNodeId = active?.nodeId ?? s.nodeId;
      if (ctx.nodeBridge.isNodeConnected(targetNodeId)) {
        ctx.nodeBridge.sendNodeNotification(
          targetNodeId,
          "session.cancel",
          {
            sessionId: s.id,
            ...(active ? { runId: active.runId } : {}),
            newGeneration: (active?.generation ?? s.generation) + 1,
            reason: "bot_deleted",
          },
          "control",
        );
      }
    }
    const res = ctx.orchestrator.deleteBot(existing.id);
    for (const deletedId of res.deletedSessionIds) {
      ctx.services.turnLifecycle.cleanupDeletedSessionMemory(deletedId);
    }
    ctx.services.delegation.wakeAffectedBatchParents(res.affectedBatchParents);
    return c.json({ deleted: res.deleted, botId: res.botId });
  });
}
