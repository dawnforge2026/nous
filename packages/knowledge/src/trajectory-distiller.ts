import {
  classifyToolCategory,
  FrictionEntrySchema,
  type FrictionEntry,
  type PermissionLevel,
  type SkillDraft,
  type SkillIndexEntry,
  type TrajectoryDistillSkippedItem,
} from "@nous/protocol";
import { findSimilarSkillOrDraft } from "./distiller.js";
import { assertNoSecrets, redactSecrets, redactUnknownPayload } from "./secret-guard.js";

export class TrajectoryDistillError extends Error {
  constructor(
    public readonly code: "FORBIDDEN_L0_DISTILL" | "INVALID_TRAJECTORY",
    message: string,
  ) {
    super(message);
    this.name = "TrajectoryDistillError";
  }
}

export interface TrajectoryEventInput {
  seq?: number;
  turnIndex: number;
  kind: string;
  payload: unknown;
  durationMs?: number | null;
  createdAt: number;
}

export interface TrajectoryToolStep {
  seq: number;
  turnIndex: number;
  callId: string;
  toolName: string;
  toolCategory: string;
  inputPreview: string;
  outputPreview: string;
  isError: boolean;
  durationMs: number;
  createdAt: number;
}

export interface TrajectoryRecoveryArc {
  turnIndex: number;
  recoveryTurnIndex: number;
  failedSteps: TrajectoryToolStep[];
  investigationSteps: TrajectoryToolStep[];
  remediationSteps: TrajectoryToolStep[];
  recoveryStep: TrajectoryToolStep;
  symptom: string;
  rootCause: string;
  recoverySteps: string[];
}

export type TrajectoryProposalKind = "skill_new" | "skill_update";

export interface TrajectoryDistilledProposal {
  /** High-level distillation proposal classification (`"skill_new"` or `"skill_update"`). */
  kind: TrajectoryProposalKind;
  proposalKind: TrajectoryProposalKind;
  /** Durable `skill_drafts.kind` column value (`"skill"`), always pending Owner approval. */
  draftKind: "skill";
  sourceKind: "trajectory_distill";
  anomalyId: string | null;
  sourceSession: string;
  title: string;
  contentMd: string;
  updateTargetSkill?: string;
  dedupSimilarity?: number;
  arc: TrajectoryRecoveryArc;
}

export interface DistillTrajectoryOptions {
  sessionId: string;
  events: readonly TrajectoryEventInput[];
  /** Effective permission level of the session / bot. `L0` is ALWAYS hard-blocked. */
  permissionLevel?: PermissionLevel;
  /** Additional read-only / non-owner guard. When true, distillation is hard-blocked. */
  isReadOnlyOrNonOwner?: boolean;
  /** Throw `TrajectoryDistillError("FORBIDDEN_L0_DISTILL")` on L0 (default true). */
  throwOnL0?: boolean;
  existingSkills?: SkillIndexEntry[];
  pendingDrafts?: SkillDraft[];
  /** Jaccard similarity threshold for dedup / update matching (default 0.45). */
  dedupThreshold?: number;
  /** Optional linked anomaly ID when triggered from AgentOps anomaly triage. */
  anomalyId?: string | null;
  /** Optional concise summary of the linked anomaly to enrich root-cause context. */
  anomalySummary?: string | null;
  /** Require a successful turn completion (`assistant_final` / `done`) at or after recovery (default true). */
  requireTurnCompletion?: boolean;
  /** Maximum draft proposals emitted per session (default 3). */
  maxDrafts?: number;
  /** Optional YYYY-MM-DD override for deterministic testing. */
  verifiedDate?: string;
}

export interface DistillTrajectoryResult {
  sessionId: string;
  anomalyId: string | null;
  blocked?: boolean;
  blockedReason?: "FORBIDDEN_L0_DISTILL";
  arcsDetected: number;
  proposals: TrajectoryDistilledProposal[];
  skipped: TrajectoryDistillSkippedItem[];
}

const MAX_INPUT_PREVIEW_CHARS = 180;
const MAX_OUTPUT_PREVIEW_CHARS = 240;
const RAW_COMMAND_TOOL_NAME_RE = /[\r\n\s=/\\]/;
const CANCEL_SIGNAL_RE = /terminated by signal|canceled|cancelled|SIGTERM|SIGKILL/i;
const EXIT_CODE_MINUS_ONE_RE = /(?:"?exit_code"?|"?exitCode"?)\s*[:=]\s*-1\b/i;
const TEMP_PATH_RE =
  /(?:\/(?:private\/)?tmp|\/var\/(?:tmp|folders)|\/home\/[^/\s]+|\/Users\/[^/\s]+|[A-Za-z]:\\(?:Users|Temp|Windows\\Temp))[^\s"'`)]*/gi;

const GENERIC_SLUG_STOPWORDS = new Set([
  "the",
  "and",
  "for",
  "with",
  "from",
  "that",
  "this",
  "into",
  "failed",
  "error",
  "tool",
  "call",
  "command",
  "run",
  "bash",
  "shell",
  "exit",
  "code",
  "status",
  "turn",
  "session",
]);

const CORRELATION_STOPWORDS = new Set([
  ...GENERIC_SLUG_STOPWORDS,
  "cmd",
  "path",
  "file",
  "true",
  "false",
  "null",
  "args",
  "action",
  "query",
  "input",
  "output",
  "stdout",
  "stderr",
  "tmp",
  "var",
  "usr",
  "bin",
  "etc",
  "home",
  "users",
  "dev",
  "echo",
  "cat",
  "ls",
  "cd",
  "pwd",
  "env",
  "set",
  "export",
  "redacted",
  "secret",
  "redacted_secret",
  "none",
  "default",
  "in",
  "on",
  "at",
  "to",
  "by",
  "of",
  "or",
  "as",
  "is",
  "it",
  "if",
  "do",
  "no",
  "ok",
  "sh",
  "cp",
  "mv",
  "rm",
]);

/**
 * Returns true when a tool error output/payload indicates an intentional cancellation or
 * signal termination (`exit_code: -1` / `exitCode: -1` paired with signal/cancel text).
 */
export function isIntentionalCancellationError(
  rawOutput: string,
  payload?: Record<string, unknown>,
): boolean {
  const hasExitMinusOne =
    payload?.exitCode === -1 ||
    payload?.exit_code === -1 ||
    EXIT_CODE_MINUS_ONE_RE.test(rawOutput);
  if (!hasExitMinusOne) return false;
  return CANCEL_SIGNAL_RE.test(rawOutput);
}

/**
 * Returns true when a tool invocation is an explicit task-kill or task-cancel action
 * (e.g. `manage_task` with `Action: "kill"` / `"cancel"`).
 */
export function isTaskKillOrCancelToolCall(rawName: string, rawInput: unknown): boolean {
  const lowerName = rawName.trim().toLowerCase();
  if (!lowerName) return false;
  if (/^(?:kill|cancel|abort)_(?:task|job|process|command)$/i.test(lowerName)) {
    return true;
  }
  const rec = asRecord(rawInput);
  const rawAction =
    typeof rec.Action === "string"
      ? rec.Action
      : typeof rec.action === "string"
        ? rec.action
        : "";
  const lowerAction = rawAction.trim().toLowerCase();
  if (
    (lowerName === "manage_task" || lowerName.endsWith("_manage_task") || lowerName.includes("task")) &&
    (lowerAction === "kill" || lowerAction === "cancel" || lowerAction === "stop" || lowerAction === "abort")
  ) {
    return true;
  }
  return false;
}

function classifyTrajectoryToolCategory(rawName: string, explicitCategory?: string): string {
  if (explicitCategory && explicitCategory.trim()) {
    return explicitCategory.trim();
  }
  const classified = classifyToolCategory(rawName);
  if (classified === "other" && /^[A-Za-z_][A-Za-z0-9_]*=\S+\s+\S+/.test(rawName.trim())) {
    return "shell";
  }
  return classified;
}

function sanitizeTempPaths(text: string): string {
  return text.replace(TEMP_PATH_RE, "<temp-path>");
}

function normalizeTrajectoryToolName(
  rawName: string,
  toolCategory: string,
): { toolName: string; wasRawCommand: boolean } {
  const redacted = redactSecrets(rawName).trim();
  if (!redacted) {
    return { toolName: toolCategory || "tool", wasRawCommand: false };
  }
  if (RAW_COMMAND_TOOL_NAME_RE.test(redacted)) {
    const safeCat = (toolCategory || "tool").trim().toLowerCase() || "tool";
    return { toolName: safeCat, wasRawCommand: true };
  }
  return { toolName: redacted.slice(0, 80), wasRawCommand: false };
}

function extractCorrelationTokens(text: string): Set<string> {
  const cleaned = sanitizeTempPaths(redactSecrets(text)).toLowerCase();
  const tokens = new Set<string>();
  for (const m of cleaned.matchAll(/[a-z][a-z0-9]{1,24}/g)) {
    const tok = m[0]!;
    if (CORRELATION_STOPWORDS.has(tok)) continue;
    tokens.add(tok);
  }
  return tokens;
}

function hasSharedMeaningfulToken(a: ReadonlySet<string>, b: ReadonlySet<string>): boolean {
  for (const tok of b) {
    if (a.has(tok)) return true;
  }
  return false;
}

function asRecord(value: unknown): Record<string, unknown> {
  if (value && typeof value === "object" && !Array.isArray(value)) {
    return value as Record<string, unknown>;
  }
  return {};
}

function summarizeRedactedInput(toolName: string, rawInput: unknown): string {
  const safeInput = redactUnknownPayload(rawInput);
  if (typeof safeInput === "string") {
    return redactSecrets(safeInput).replace(/\s+/g, " ").trim().slice(0, MAX_INPUT_PREVIEW_CHARS);
  }
  if (safeInput && typeof safeInput === "object" && !Array.isArray(safeInput)) {
    const rec = safeInput as Record<string, unknown>;
    const preferredKeys = [
      "command",
      "cmd",
      "CommandLine",
      "path",
      "Path",
      "filePath",
      "file_path",
      "target",
      "url",
      "query",
      "pattern",
      "action",
      "branch",
      "worktreePath",
      "args",
    ];
    const parts: string[] = [];
    for (const key of preferredKeys) {
      const val = rec[key];
      if (typeof val === "string" && val.trim().length > 0) {
        parts.push(`${key}=${val.trim()}`);
      } else if (Array.isArray(val) && val.length > 0 && val.every((x) => typeof x === "string")) {
        parts.push(`${key}=${val.join(" ")}`);
      }
      if (parts.length >= 2) break;
    }
    if (parts.length > 0) {
      return redactSecrets(parts.join(" "))
        .replace(/\s+/g, " ")
        .trim()
        .slice(0, MAX_INPUT_PREVIEW_CHARS);
    }
    try {
      const serialized = JSON.stringify(rec);
      if (serialized && serialized !== "{}") {
        return redactSecrets(serialized)
          .replace(/\s+/g, " ")
          .trim()
          .slice(0, MAX_INPUT_PREVIEW_CHARS);
      }
    } catch {
      // fall through
    }
  }
  return redactSecrets(toolName).replace(/\s+/g, " ").trim().slice(0, MAX_INPUT_PREVIEW_CHARS);
}

function extractRepresentativeErrorLine(rawOutput: string): string {
  const redacted = redactSecrets(rawOutput).replace(/\r\n/g, "\n");
  const lines = redacted
    .split("\n")
    .map((l) => l.trim())
    .filter((l) => l.length > 0);
  if (lines.length === 0) return "Tool returned an error without diagnostic output";

  const errorLine =
    lines.find((l) =>
      /(?:error|fatal|exception|failed|enoent|eacces|eperm|eaddrinuse|cannot|unable|invalid|denied|not found|exit code|typeerror|syntaxerror|referenceerror)/i.test(
        l,
      ),
    ) ?? lines[0]!;
  return errorLine.replace(/\s+/g, " ").slice(0, MAX_OUTPUT_PREVIEW_CHARS);
}

function summarizeSuccessOutput(rawOutput: string): string {
  const redacted = redactSecrets(rawOutput).replace(/\r\n/g, "\n");
  const firstLine = redacted
    .split("\n")
    .map((l) => l.trim())
    .find((l) => l.length > 0);
  if (!firstLine) return "succeeded";
  return firstLine.replace(/\s+/g, " ").slice(0, 140);
}

function normalizeComparisonSignature(step: TrajectoryToolStep): string {
  return `${step.toolName.trim().toLowerCase()}::${step.inputPreview.trim().toLowerCase()}`;
}

function isPureInvestigationCategory(category: string): boolean {
  return category === "file_read";
}

function slugifyAscii(raw: string): string {
  const ascii = raw
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, "-")
    .replace(/^-+|-+$/g, "")
    .slice(0, 56);
  return ascii.length >= 2 ? ascii : `trajectory-fix-${Date.now().toString(36)}`;
}

function deriveSuggestedSkillName(arc: TrajectoryRecoveryArc): string {
  const firstFail = arc.failedSteps[0]!;
  const toolSlug = firstFail.toolName
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, "-")
    .replace(/^-+|-+$/g, "")
    .slice(0, 20);

  const keywordSource = sanitizeTempPaths(
    `${arc.symptom} ${arc.recoveryStep.inputPreview}`,
  ).toLowerCase();
  const words: string[] = [];
  for (const m of keywordSource.matchAll(/[a-z][a-z0-9]{2,16}/g)) {
    const w = m[0]!;
    if (GENERIC_SLUG_STOPWORDS.has(w) || w === toolSlug || w === "temp") continue;
    if (!words.includes(w)) words.push(w);
    if (words.length >= 3) break;
  }

  const parts = ["recover", toolSlug || firstFail.toolCategory || "tool", ...words].filter(Boolean);
  return slugifyAscii(parts.join("-"));
}

/**
 * Extracts verified **Error -> Retry/Investigation -> Recovery** arcs from a session's
 * persisted `session_events` stream, strictly from observed tool-call evidence (no explicit
 * `## Friction` heading required).
 */
export function extractTrajectoryRecoveryArcs(
  events: readonly TrajectoryEventInput[],
  opts: { requireTurnCompletion?: boolean } = {},
): TrajectoryRecoveryArc[] {
  const requireTurnCompletion = opts.requireTurnCompletion ?? true;

  // 1. Pair tool_call / tool_result events and track turn completion status
  interface InternalStep extends TrajectoryToolStep {
    isKillOrCancelCall: boolean;
    isCancelledError: boolean;
  }
  const callByKey = new Map<
    string,
    {
      toolName: string;
      toolCategory: string;
      inputPreview: string;
      turnIndex: number;
      seq: number;
      isKillOrCancelCall: boolean;
    }
  >();
  const steps: InternalStep[] = [];
  const killCallSeqs: Array<{ seq: number; turnIndex: number }> = [];
  const turnTerminal = new Map<number, { kind: "done" | "error"; seq: number }>();

  let syntheticSeq = 0;
  for (const ev of events) {
    syntheticSeq += 1;
    const seq = typeof ev.seq === "number" ? ev.seq : syntheticSeq;
    const payload = asRecord(ev.payload);

    if (ev.kind === "tool_call" || ev.kind === "tool_start") {
      const callId =
        typeof payload.callId === "string" && payload.callId.trim().length > 0
          ? payload.callId.trim()
          : `seq_${seq}`;
      const rawName =
        typeof payload.name === "string" && payload.name.trim().length > 0
          ? payload.name.trim()
          : "tool";
      const explicitCategory =
        typeof payload.toolCategory === "string" && payload.toolCategory.trim()
          ? payload.toolCategory.trim()
          : undefined;
      const toolCategory = classifyTrajectoryToolCategory(rawName, explicitCategory);
      const normalized = normalizeTrajectoryToolName(rawName, toolCategory);
      const isKillOrCancelCall = isTaskKillOrCancelToolCall(rawName, payload.input);
      if (isKillOrCancelCall) {
        killCallSeqs.push({ seq, turnIndex: ev.turnIndex });
      }
      const hasNonEmptyInput =
        payload.input !== undefined &&
        payload.input !== null &&
        !(
          typeof payload.input === "object" &&
          !Array.isArray(payload.input) &&
          Object.keys(payload.input as Record<string, unknown>).length === 0
        ) &&
        !(typeof payload.input === "string" && payload.input.trim().length === 0);
      const inputPreview = hasNonEmptyInput
        ? summarizeRedactedInput(normalized.toolName, payload.input)
        : normalized.wasRawCommand
          ? sanitizeTempPaths(redactSecrets(rawName))
              .replace(/\s+/g, " ")
              .trim()
              .slice(0, MAX_INPUT_PREVIEW_CHARS)
          : normalized.toolName;
      callByKey.set(callId, {
        toolName: normalized.toolName,
        toolCategory,
        inputPreview,
        turnIndex: ev.turnIndex,
        seq,
        isKillOrCancelCall,
      });
    } else if (ev.kind === "tool_result" || ev.kind === "tool_end") {
      const callId =
        typeof payload.callId === "string" && payload.callId.trim().length > 0
          ? payload.callId.trim()
          : `seq_${seq}`;
      const call = callByKey.get(callId);
      const rawFallbackName =
        typeof payload.name === "string" && payload.name.trim() ? payload.name.trim() : "tool";
      const explicitCategory =
        typeof payload.toolCategory === "string" && payload.toolCategory.trim()
          ? payload.toolCategory.trim()
          : undefined;
      const toolCategory =
        call?.toolCategory ?? classifyTrajectoryToolCategory(rawFallbackName, explicitCategory);
      const fallbackNorm = call ? null : normalizeTrajectoryToolName(rawFallbackName, toolCategory);
      const toolName = call?.toolName ?? fallbackNorm!.toolName;
      const inputPreview =
        call?.inputPreview ??
        (fallbackNorm?.wasRawCommand
          ? sanitizeTempPaths(redactSecrets(rawFallbackName))
              .replace(/\s+/g, " ")
              .trim()
              .slice(0, MAX_INPUT_PREVIEW_CHARS)
          : toolName);
      const rawOutput = typeof payload.output === "string" ? payload.output : "";
      const isError = Boolean(payload.isError);
      const rawDur =
        ev.durationMs ?? (typeof payload.durationMs === "number" ? payload.durationMs : 0);
      const durationMs = Math.max(0, Math.round(Number.isFinite(rawDur) ? rawDur : 0));

      let isCancelledError = false;
      if (isError) {
        if (isIntentionalCancellationError(rawOutput, payload)) {
          isCancelledError = true;
        } else {
          // Check if a task-kill/cancel tool call preceded this result within 2 steps
          const recentSteps = steps.slice(Math.max(0, steps.length - 2));
          if (
            recentSteps.some(
              (s) => s.isKillOrCancelCall && Math.abs(ev.turnIndex - s.turnIndex) <= 1,
            )
          ) {
            isCancelledError = true;
          } else {
            const windowStartSeq = steps.length >= 2 ? steps[steps.length - 2]!.seq : 0;
            if (
              killCallSeqs.some(
                (k) =>
                  k.seq > windowStartSeq &&
                  k.seq < seq &&
                  Math.abs(ev.turnIndex - k.turnIndex) <= 1,
              )
            ) {
              isCancelledError = true;
            }
          }
        }
      }

      steps.push({
        seq,
        turnIndex: ev.turnIndex,
        callId,
        toolName,
        toolCategory,
        inputPreview,
        outputPreview: isError
          ? extractRepresentativeErrorLine(rawOutput)
          : summarizeSuccessOutput(rawOutput),
        isError,
        durationMs,
        createdAt: ev.createdAt,
        isKillOrCancelCall: call?.isKillOrCancelCall ?? false,
        isCancelledError,
      });
    } else if (ev.kind === "assistant_final" || ev.kind === "done") {
      turnTerminal.set(ev.turnIndex, { kind: "done", seq });
    } else if (ev.kind === "error" || ev.kind === "turn_error") {
      turnTerminal.set(ev.turnIndex, { kind: "error", seq });
    }
  }

  const toPublicStep = (s: InternalStep): TrajectoryToolStep => ({
    seq: s.seq,
    turnIndex: s.turnIndex,
    callId: s.callId,
    toolName: s.toolName,
    toolCategory: s.toolCategory,
    inputPreview: s.inputPreview,
    outputPreview: s.outputPreview,
    isError: s.isError,
    durationMs: s.durationMs,
    createdAt: s.createdAt,
  });

  const hasSuccessfulCompletionAtOrAfter = (turnIndex: number, minSeq: number): boolean => {
    if (!requireTurnCompletion) return true;
    const sameTurn = turnTerminal.get(turnIndex);
    if (sameTurn?.kind === "done" && sameTurn.seq >= minSeq) return true;
    // Also accept a subsequent turn that completed cleanly if recovery happened in a prior turn
    for (const [tIdx, term] of turnTerminal) {
      if (tIdx > turnIndex && term.kind === "done") return true;
    }
    return false;
  };

  // 2. Scan ordered tool steps for Error -> (Retry / Investigation / Remediation) -> Recovery arcs
  const arcs: TrajectoryRecoveryArc[] = [];
  let idx = 0;

  while (idx < steps.length) {
    const cur = steps[idx]!;
    if (!cur.isError || cur.isCancelledError) {
      idx += 1;
      continue;
    }

    const failedSteps: InternalStep[] = [cur];
    const failedSigs = new Set<string>([normalizeComparisonSignature(cur)]);
    const failedTools = new Set<string>([cur.toolName.toLowerCase()]);
    const failedCategories = new Set<string>([cur.toolCategory.toLowerCase()]);
    const failedTokens = extractCorrelationTokens(`${cur.inputPreview} ${cur.outputPreview}`);
    const investigationSteps: InternalStep[] = [];
    const remediationSteps: InternalStep[] = [];
    let recoveryStep: InternalStep | null = null;
    let firstDistinctReadSuccess: InternalStep | null = null;
    let unrelatedStepsSeen = 0;

    let j = idx + 1;
    while (j < steps.length) {
      const next = steps[j]!;
      // Do not bridge across unrelated far-apart turns (> 2 turns later)
      if (next.turnIndex - failedSteps[failedSteps.length - 1]!.turnIndex > 2) {
        break;
      }

      if (next.isCancelledError || next.isKillOrCancelCall) {
        j += 1;
        continue;
      }

      if (next.isError) {
        failedSteps.push(next);
        failedSigs.add(normalizeComparisonSignature(next));
        failedTools.add(next.toolName.toLowerCase());
        failedCategories.add(next.toolCategory.toLowerCase());
        for (const tok of extractCorrelationTokens(`${next.inputPreview} ${next.outputPreview}`)) {
          failedTokens.add(tok);
        }
        j += 1;
        continue;
      }

      const nextSig = normalizeComparisonSignature(next);
      const isDistinctFromFailures = !failedSigs.has(nextSig);
      const isReadOnlyStep = isPureInvestigationCategory(next.toolCategory);

      if (isReadOnlyStep) {
        investigationSteps.push(next);
        if (
          !firstDistinctReadSuccess &&
          isDistinctFromFailures &&
          failedSteps.every((f) => isPureInvestigationCategory(f.toolCategory)) &&
          hasSharedMeaningfulToken(failedTokens, extractCorrelationTokens(next.inputPreview))
        ) {
          firstDistinctReadSuccess = next;
        }
        j += 1;
        continue;
      }

      const nextToolLower = next.toolName.toLowerCase();
      const nextCatLower = next.toolCategory.toLowerCase();
      const sharesSemanticCategory =
        failedTools.has(nextToolLower) || failedCategories.has(nextCatLower);
      const nextTokens = extractCorrelationTokens(next.inputPreview);
      const hasTokenOverlap = hasSharedMeaningfulToken(failedTokens, nextTokens);

      // Case A: Explicit remediation step (`file_edit`, or a `shell` config fix) followed by re-running the same tool category cleanly
      if (nextCatLower === "file_edit" && !sharesSemanticCategory) {
        if (remediationSteps.length < 5) {
          remediationSteps.push(next);
        }
        j += 1;
        continue;
      }

      if (nextCatLower === "shell" && !hasTokenOverlap && j + 1 < steps.length) {
        const lookahead = steps[j + 1]!;
        if (
          !lookahead.isError &&
          !lookahead.isCancelledError &&
          !lookahead.isKillOrCancelCall &&
          lookahead.turnIndex - next.turnIndex <= 1 &&
          (failedTools.has(lookahead.toolName.toLowerCase()) ||
            failedCategories.has(lookahead.toolCategory.toLowerCase())) &&
          hasSharedMeaningfulToken(failedTokens, extractCorrelationTokens(lookahead.inputPreview))
        ) {
          remediationSteps.push(next);
          recoveryStep = lookahead;
          j += 2;
          break;
        }
      }

      // Case B: Direct recovery requires sharing the same semantic tool/category AND either
      // meaningful token correlation with the failure OR a prior file_edit remediation step.
      const hadFileEditRemediation = remediationSteps.some(
        (s) => s.toolCategory.toLowerCase() === "file_edit",
      );
      if (sharesSemanticCategory && (hasTokenOverlap || hadFileEditRemediation)) {
        // Identical command re-run ONLY counts as verified recovery if investigation/remediation happened in between
        if (
          !isDistinctFromFailures &&
          investigationSteps.length === 0 &&
          remediationSteps.length === 0
        ) {
          // Pure identical retry without any change -> skip as transient flake, stop this error segment
          j += 1;
          break;
        }
        recoveryStep = next;
        j += 1;
        break;
      }

      // Unrelated step: do NOT falsely classify as recovery. Allow a short lookahead window
      // in case a real correlated retry follows shortly after.
      unrelatedStepsSeen += 1;
      j += 1;
      if (unrelatedStepsSeen >= 4) {
        break;
      }
    }

    if (!recoveryStep && firstDistinctReadSuccess) {
      recoveryStep = firstDistinctReadSuccess;
      const rmIdx = investigationSteps.indexOf(firstDistinctReadSuccess);
      if (rmIdx >= 0) investigationSteps.splice(rmIdx, 1);
    }

    if (
      recoveryStep &&
      hasSuccessfulCompletionAtOrAfter(recoveryStep.turnIndex, recoveryStep.seq)
    ) {
      const repFail = failedSteps[0]!;
      const lastFail = failedSteps[failedSteps.length - 1]!;
      const symptom = redactSecrets(
        `${repFail.toolName} (${repFail.inputPreview}) failed${
          failedSteps.length > 1 ? ` (${failedSteps.length} attempts)` : ""
        }: ${lastFail.outputPreview}`,
      );

      const rootCauseParts: string[] = [
        `Observed failure in \`${repFail.toolName}\` with error: "${lastFail.outputPreview}".`,
      ];
      if (remediationSteps.length > 0) {
        rootCauseParts.push(
          `Resolved after applying ${remediationSteps.map((s) => `\`${s.toolName}\` (${s.inputPreview})`).join(", ")} and re-verifying with \`${recoveryStep.toolName}\`.`,
        );
      } else if (recoveryStep.toolName !== repFail.toolName) {
        rootCauseParts.push(
          `Switching from \`${repFail.toolName}\` to \`${recoveryStep.toolName}\` (${recoveryStep.inputPreview}) resolved the failure.`,
        );
      } else {
        rootCauseParts.push(
          `Adjusting \`${recoveryStep.toolName}\` invocation to \`${recoveryStep.inputPreview}\` resolved the failure.`,
        );
      }
      const rootCause = redactSecrets(rootCauseParts.join(" "));

      const recoverySteps: string[] = [];
      for (const inv of investigationSteps.slice(0, 3)) {
        recoverySteps.push(
          redactSecrets(`Inspect via \`${inv.toolName}\`: \`${inv.inputPreview}\``),
        );
      }
      for (const rem of remediationSteps.slice(0, 3)) {
        recoverySteps.push(
          redactSecrets(`Apply fix via \`${rem.toolName}\`: \`${rem.inputPreview}\``),
        );
      }
      recoverySteps.push(
        redactSecrets(
          `Verify with \`${recoveryStep.toolName}\`: \`${recoveryStep.inputPreview}\` (observed: ${recoveryStep.outputPreview})`,
        ),
      );

      arcs.push({
        turnIndex: repFail.turnIndex,
        recoveryTurnIndex: recoveryStep.turnIndex,
        failedSteps: failedSteps.map(toPublicStep),
        investigationSteps: investigationSteps.slice(0, 5).map(toPublicStep),
        remediationSteps: remediationSteps.slice(0, 5).map(toPublicStep),
        recoveryStep: toPublicStep(recoveryStep),
        symptom,
        rootCause,
        recoverySteps,
      });
    }

    idx = Math.max(j, idx + 1);
  }

  return arcs;
}

/**
 * Distills observed **Error -> Retry/Investigation -> Recovery** trajectories from a session's
 * `session_events` into structured `agentskills.io` draft proposals for mandatory Owner approval.
 *
 * Enforces all security & anti-entropy invariants:
 * - Hard-blocks `L0` read-only / non-owner sessions (`FORBIDDEN_L0_DISTILL`)
 * - Redacts and asserts zero secrets (`redactSecrets` + `assertNoSecrets`)
 * - Enforces Jaccard >= 0.45 deduplication via `findSimilarSkillOrDraft` (drops pending-draft
 *   duplicates; converts installed-skill overlaps into targeted `skill_update` proposals)
 * - Pure in-memory synthesis: NEVER auto-commits to the knowledge Git repository
 */
export function distillTrajectoryFriction(opts: DistillTrajectoryOptions): DistillTrajectoryResult {
  const anomalyId = opts.anomalyId?.trim() || null;

  // 1. CRITICAL SECURITY INVARIANT: Hard-block L0 read-only / non-owner sessions
  if (opts.permissionLevel === "L0" || opts.isReadOnlyOrNonOwner === true) {
    if (opts.throwOnL0 !== false) {
      throw new TrajectoryDistillError(
        "FORBIDDEN_L0_DISTILL",
        `Refused to distill skill drafts from L0 / read-only session "${opts.sessionId}".`,
      );
    }
    return {
      sessionId: opts.sessionId,
      anomalyId,
      blocked: true,
      blockedReason: "FORBIDDEN_L0_DISTILL",
      arcsDetected: 0,
      proposals: [],
      skipped: [
        {
          reason: "forbidden_l0",
          detail: `Session "${opts.sessionId}" is restricted to L0 / read-only permission.`,
        },
      ],
    };
  }

  const arcs = extractTrajectoryRecoveryArcs(opts.events, {
    requireTurnCompletion: opts.requireTurnCompletion ?? true,
  });
  if (arcs.length === 0) {
    return {
      sessionId: opts.sessionId,
      anomalyId,
      arcsDetected: 0,
      proposals: [],
      skipped: [
        {
          reason: "no_recovery_arc",
          detail: "No verified Error -> Retry/Investigation -> Recovery arc detected in session events.",
        },
      ],
    };
  }

  const dedupThreshold = opts.dedupThreshold ?? 0.45;
  const maxDrafts = Math.max(1, Math.min(10, Math.trunc(opts.maxDrafts ?? 3)));
  const today = opts.verifiedDate ?? new Date().toISOString().slice(0, 10);
  const existingSkills = opts.existingSkills ?? [];
  const workingPendingDrafts: SkillDraft[] = [...(opts.pendingDrafts ?? [])];

  const proposals: TrajectoryDistilledProposal[] = [];
  const skipped: TrajectoryDistillSkippedItem[] = [];

  for (const arc of arcs) {
    if (proposals.length >= maxDrafts) break;

    const suggestedSkillName = deriveSuggestedSkillName(arc);
    const anomalyContext = opts.anomalySummary?.trim()
      ? redactSecrets(opts.anomalySummary.trim()).slice(0, 200)
      : null;

    const rootCauseFull = anomalyContext
      ? `${arc.rootCause} Triggering AgentOps anomaly: ${anomalyContext}.`
      : arc.rootCause;

    // Build a concise, boilerplate-free FrictionEntry for accurate Jaccard >= 0.45 matching
    // against existing installed skill descriptions and pending drafts.
    const repFail = arc.failedSteps[0]!;
    const lastFail = arc.failedSteps[arc.failedSteps.length - 1]!;
    const dedupEntry: FrictionEntry = FrictionEntrySchema.parse({
      symptom: redactSecrets(`${repFail.toolName} ${repFail.inputPreview} ${lastFail.outputPreview}`),
      rootCause: redactSecrets(lastFail.outputPreview),
      fix: redactSecrets(
        [
          ...arc.remediationSteps.map((s) => `${s.toolName} ${s.inputPreview}`),
          `${arc.recoveryStep.toolName} ${arc.recoveryStep.inputPreview} ${arc.recoveryStep.outputPreview}`,
        ].join(" "),
      ),
      sourceSessionId: opts.sessionId,
      suggestedSkillName,
    });

    // 2. ANTI-ENTROPY INVARIANT: Jaccard >= 0.45 deduplication via shared distiller helper
    const match = findSimilarSkillOrDraft(
      dedupEntry,
      existingSkills,
      workingPendingDrafts,
      dedupThreshold,
    );

    if (match?.kind === "pending_draft") {
      const statusLabel = match.draftStatus ?? "pending";
      skipped.push({
        reason: "duplicate_pending_draft",
        matchedName: match.name,
        similarity: Number(match.similarity.toFixed(3)),
        detail: `Skipped duplicate trajectory draft matching ${statusLabel} draft "${match.name}" (Jaccard ${match.similarity.toFixed(2)} >= ${dedupThreshold}).`,
      });
      continue;
    }

    const isUpdate = match?.kind === "existing_skill";
    const proposalKind: TrajectoryProposalKind = isUpdate ? "skill_update" : "skill_new";
    const skillName = isUpdate ? slugifyAscii(match.name) : suggestedSkillName;

    const description = redactSecrets(
      `Trajectory recovery for ${repFail.toolName}: ${arc.symptom.slice(0, 110)}`,
    ).replaceAll('"', "'");

    const headingNote = isUpdate
      ? `_Proposed update to existing skill \`${skillName}\` via trajectory distillation from session \`${opts.sessionId}\`${anomalyId ? ` (anomaly \`${anomalyId}\`)` : ""} on ${today}._`
      : `_Distilled automatically from verified error-recovery trajectory in session \`${opts.sessionId}\`${anomalyId ? ` (anomaly \`${anomalyId}\`)` : ""} on ${today}._`;

    const evidenceBullets = [
      `- Source session: \`${opts.sessionId}\``,
      `- Turn range: turn ${arc.turnIndex}${arc.recoveryTurnIndex !== arc.turnIndex ? ` -> turn ${arc.recoveryTurnIndex}` : ""}`,
      `- Failed attempts observed: ${arc.failedSteps.length}`,
      ...(anomalyId ? [`- Linked AgentOps anomaly: \`${anomalyId}\``] : []),
    ];

    const contentMd = redactSecrets(
      [
        "---",
        `name: ${skillName}`,
        `description: "${description}"`,
        "---",
        "",
        `# ${skillName}`,
        "",
        "## Symptom",
        redactSecrets(arc.symptom),
        "",
        "## Root Cause",
        redactSecrets(rootCauseFull),
        "",
        "## Verified Recovery Steps",
        ...arc.recoverySteps.map((s, i) => `${i + 1}. ${s}`),
        "",
        "## Trajectory Evidence",
        ...evidenceBullets,
        "",
        headingNote,
        "",
      ].join("\n"),
    );

    // 3. SECRET GUARD INVARIANT: Double-check zero leaked credentials before returning
    assertNoSecrets(skillName);
    assertNoSecrets(contentMd);

    proposals.push({
      kind: proposalKind,
      proposalKind,
      draftKind: "skill",
      sourceKind: "trajectory_distill",
      anomalyId,
      sourceSession: opts.sessionId,
      title: skillName,
      contentMd,
      ...(isUpdate ? { updateTargetSkill: skillName, dedupSimilarity: Number(match.similarity.toFixed(3)) } : {}),
      arc,
    });

    // Dedup subsequent arcs within the same session against already-accepted proposals
    workingPendingDrafts.push({
      id: `pending_local_${proposals.length}`,
      kind: "skill",
      sourceSession: opts.sessionId,
      title: skillName,
      contentMd,
      status: "proposed",
      sourceKind: "trajectory_distill",
      anomalyId,
      createdAt: Date.now(),
    });
  }

  return {
    sessionId: opts.sessionId,
    anomalyId,
    arcsDetected: arcs.length,
    proposals,
    skipped,
  };
}
