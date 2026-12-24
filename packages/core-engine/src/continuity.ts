import type { SessionPlanSnapshot } from "@nous/protocol";

export interface HandoffTurnSummary {
  turnIndex: number;
  role: "user" | "assistant";
  text: string;
}

export interface CoreHandoffOptions {
  continuityBrief?: string | null;
  recentTurns: HandoffTurnSummary[];
  gitDiffSummary?: string;
  nextUserPrompt: string;
}

export interface ContinuityBriefEvent {
  turnIndex: number;
  kind: string;
  payload: unknown;
}

export interface ContinuityBriefContext {
  sessionId?: string;
  title?: string | null;
  existingBrief?: string | null;
  rolloverReason?: string | null;
  workstreamTitle?: string | null;
  workstreamBriefMd?: string | null;
  latestPlan?: SessionPlanSnapshot | null;
  events: ContinuityBriefEvent[];
  maxChars?: number;
}

export type ContinuityBriefGenerator = (ctx: ContinuityBriefContext) => Promise<string | null>;

/**
 * Resolves the provider/model-aware default context window size in tokens when no explicit
 * `contextWindowTokens` override is supplied.
 * - `gemini*` / `agy*` -> 1,000,000
 * - `claude*` -> 200,000
 * - `codex*` / `gpt-5*` / `o3*` / `o4*` -> 272,000
 * - fallback -> 200,000
 */
export function resolveDefaultContextWindowTokens(providerId?: string, model?: string): number {
  const m = (model ?? "").trim().toLowerCase();
  const p = (providerId ?? "").trim().toLowerCase();

  // Model-first resolution (providers like agy-acp / opencode-acp can host multiple model families)
  if (m) {
    if (/(?:^|[/:_-])gemini\b|gemini[-_.]/i.test(m)) return 1_000_000;
    if (/claude/i.test(m)) return 200_000;
    if (/(?:^|[/:_-])(?:gpt-5|codex|o3|o4)(?:\b|[-_.])|codex/i.test(m)) return 272_000;
  }

  // Provider-level fallback when model is omitted or a custom alias
  if (p) {
    if (/gemini|agy/i.test(p)) return 1_000_000;
    if (/claude/i.test(p)) return 200_000;
    if (/codex|openai/i.test(p)) return 272_000;
  }

  return 200_000;
}

/**
 * Silent sentinel filter: returns true when an assistant reply is purely the `NO_REPLY`
 * control sentinel (trimmed, optionally backtick-wrapped).
 * Filtered consistently on BOTH child->parent async wakeup and outbound IM channel delivery.
 */
export function isSilentNoReply(text: string): boolean {
  const cleaned = text.trim().replace(/^`+/, "").replace(/`+$/, "").trim();
  return cleaned === "NO_REPLY";
}

function normalizeWhitespace(text: string): string {
  return text.replace(/\r\n/g, "\n").replace(/[ \t]+/g, " ").replace(/\n{3,}/g, "\n\n").trim();
}

/**
 * Clips text gracefully near line/sentence/word boundaries without cutting mid-token when avoidable.
 */
function clipClean(text: string, maxLen: number): string {
  const clean = text.trim();
  if (maxLen <= 0) return "";
  if (clean.length <= maxLen) return clean;
  if (maxLen <= 3) return clean.slice(0, maxLen);

  const budget = maxLen - 1; // reserve 1 char for '…'
  const candidate = clean.slice(0, budget);

  // Prefer breaking on newline or sentence boundary in the trailing 30% of the window
  const minBreak = Math.floor(budget * 0.65);
  const lastNewline = candidate.lastIndexOf("\n");
  if (lastNewline >= minBreak) {
    return `${candidate.slice(0, lastNewline).trimEnd()}…`;
  }
  const lastSpace = candidate.lastIndexOf(" ");
  if (lastSpace >= minBreak) {
    return `${candidate.slice(0, lastSpace).trimEnd()}…`;
  }
  return `${candidate.trimEnd()}…`;
}

const FILE_PATH_REGEX =
  /(?:^|[\s(`"'[({,:])((?:\/[a-zA-Z0-9._-]+(?:\/[a-zA-Z0-9._-]+)+)|(?:[a-zA-Z0-9._-]+(?:\/[a-zA-Z0-9._-]+)+\.[a-zA-Z0-9]{1,10}))(?=$|[\s)`"'\]},:;?#])/g;

const IDENTIFIER_REGEX =
  /\b(?:PR\s*#\d+|#\d{1,7}|[A-Z]{2,10}-\d{1,7}|v\d+\.\d+\.\d+(?:-[a-zA-Z0-9.-]+)?)\b/g;

function extractFilePathsFromText(text: string, into: Set<string>): void {
  if (!text) return;
  FILE_PATH_REGEX.lastIndex = 0;
  let m: RegExpExecArray | null;
  while ((m = FILE_PATH_REGEX.exec(text)) !== null) {
    const p = m[1]?.trim();
    if (!p || p.length > 160) continue;
    if (/^https?:\/\//i.test(p)) continue;
    into.add(p);
    if (into.size >= 24) break;
  }
}

function extractIdentifiersFromText(text: string, into: Set<string>): void {
  if (!text) return;
  IDENTIFIER_REGEX.lastIndex = 0;
  let m: RegExpExecArray | null;
  while ((m = IDENTIFIER_REGEX.exec(text)) !== null) {
    const id = m[0]?.replace(/\s+/g, " ").trim();
    if (id) into.add(id);
    if (into.size >= 16) break;
  }
}

function extractPathsFromToolInput(input: unknown, into: Set<string>): void {
  if (!input || typeof input !== "object") return;
  const obj = input as Record<string, unknown>;
  const pathKeys = [
    "path",
    "file_path",
    "filePath",
    "TargetFile",
    "AbsolutePath",
    "targetFile",
    "filename",
    "worktreePath",
  ];
  for (const key of pathKeys) {
    const val = obj[key];
    if (typeof val === "string" && val.trim().length > 0 && val.trim().length <= 160) {
      into.add(val.trim());
    }
  }
}

function extractSectionFromBrief(brief: string, heading: string): string {
  const escaped = heading.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
  const re = new RegExp(`^##\\s*${escaped}\\s*\\n([\\s\\S]*?)(?=^##\\s|$)`, "m");
  const match = re.exec(brief);
  return match?.[1]?.trim() ?? "";
}

/**
 * Deterministically builds a structured, high-signal Continuity Brief (<= 1,500 chars by default)
 * with 4 explicit sections (`## 当前目标`, `## 已完成改动与产物`, `## 阻塞与未决风险`, `## 下一步动作`).
 * Preserves full file paths, issue/PR identifiers, error traces, unfinished `latestPlan` steps,
 * and — when bound to a Workstream — incorporates Workstream `briefMd` and the last 2 full turn
 * conclusions without destructive mid-sentence truncation.
 */
export function buildDeterministicContinuityBrief(params: ContinuityBriefContext): string {
  const maxChars = Math.max(200, params.maxChars ?? 1500);
  const events = params.events.slice(-60);

  const userMessages: Array<{ turnIndex: number; text: string }> = [];
  const assistantConclusions: Array<{ turnIndex: number; text: string }> = [];
  const filePaths = new Set<string>();
  const identifiers = new Set<string>();
  const checkpoints: string[] = [];
  const blockers: string[] = [];
  const toolNames = new Set<string>();

  for (const evt of events) {
    const p = (evt.payload && typeof evt.payload === "object"
      ? evt.payload
      : {}) as Record<string, unknown>;

    if ((evt.kind === "user_msg" || evt.kind === "child_report") && typeof p.text === "string") {
      const cleaned = normalizeWhitespace(p.text);
      if (cleaned) {
        userMessages.push({ turnIndex: evt.turnIndex, text: cleaned });
        extractFilePathsFromText(cleaned, filePaths);
        extractIdentifiersFromText(cleaned, identifiers);
      }
    } else if (evt.kind === "assistant_final" && typeof p.finalText === "string") {
      const cleaned = normalizeWhitespace(p.finalText);
      if (cleaned && !isSilentNoReply(cleaned)) {
        assistantConclusions.push({ turnIndex: evt.turnIndex, text: cleaned });
        extractFilePathsFromText(cleaned, filePaths);
        extractIdentifiersFromText(cleaned, identifiers);
      }
    } else if (evt.kind === "tool_call" || evt.kind === "tool_start") {
      if (typeof p.name === "string" && p.name.trim()) {
        const shortTool = p.name.split(/\r?\n/)[0]!.trim().slice(0, 64);
        if (shortTool) toolNames.add(shortTool);
      }
      extractPathsFromToolInput(p.input, filePaths);
    } else if (evt.kind === "tool_result" || evt.kind === "tool_end") {
      if (p.isError === true) {
        const rawOut = typeof p.output === "string" ? normalizeWhitespace(p.output) : "tool_error";
        extractFilePathsFromText(rawOut, filePaths);
        extractIdentifiersFromText(rawOut, identifiers);
        const firstErrLines = rawOut
          .split("\n")
          .filter((l) => l.trim().length > 0)
          .slice(0, 3)
          .join(" | ");
        blockers.push(`T${evt.turnIndex} ToolError: ${clipClean(firstErrLines || "tool execution failed", 220)}`);
      }
    } else if (evt.kind === "error") {
      const code = typeof p.code === "string" ? p.code : "ERROR";
      const message = typeof p.message === "string" ? normalizeWhitespace(p.message) : "unknown error";
      extractFilePathsFromText(message, filePaths);
      blockers.push(`T${evt.turnIndex} [${code}]: ${clipClean(message, 220)}`);
    } else if (evt.kind === "approval_res" && p.decision === "reject") {
      const reason = typeof p.reason === "string" && p.reason.trim() ? `: ${p.reason.trim()}` : "";
      blockers.push(`T${evt.turnIndex} L2 approval rejected${reason}`);
    } else if (evt.kind === "checkpoint" && typeof p.commitOid === "string") {
      const shortOid = p.commitOid.slice(0, 8);
      const changed = typeof p.filesChanged === "number" ? ` (${p.filesChanged} files)` : "";
      checkpoints.push(`T${evt.turnIndex}@${shortOid}${changed}`);
    }
  }

  if (params.workstreamBriefMd) {
    extractFilePathsFromText(params.workstreamBriefMd, filePaths);
    extractIdentifiersFromText(params.workstreamBriefMd, identifiers);
  }
  if (params.title) {
    extractIdentifiersFromText(params.title, identifiers);
  }

  // --- Section 1: ## 当前目标 ---
  const goalLines: string[] = [];
  if (params.workstreamTitle?.trim() || params.workstreamBriefMd?.trim()) {
    const wsLabel = params.workstreamTitle?.trim() ? `Workstream「${params.workstreamTitle.trim()}」` : "Workstream";
    if (params.workstreamBriefMd?.trim()) {
      goalLines.push(`- ${wsLabel}: ${normalizeWhitespace(params.workstreamBriefMd)}`);
    } else {
      goalLines.push(`- ${wsLabel}`);
    }
  }
  if (params.title?.trim()) {
    goalLines.push(`- 会话主题: ${params.title.trim()}`);
  }
  const latestUser = userMessages[userMessages.length - 1];
  const firstUser = userMessages[0];
  if (latestUser) {
    goalLines.push(`- 最新需求 (T${latestUser.turnIndex}): ${latestUser.text}`);
  } else if (params.existingBrief?.trim()) {
    const priorGoal = extractSectionFromBrief(params.existingBrief, "当前目标");
    goalLines.push(`- 承接目标: ${priorGoal || normalizeWhitespace(params.existingBrief)}`);
  }
  if (firstUser && latestUser && firstUser.turnIndex !== latestUser.turnIndex && !params.workstreamBriefMd?.trim()) {
    goalLines.push(`- 初始目标 (T${firstUser.turnIndex}): ${clipClean(firstUser.text, 160)}`);
  }
  if (goalLines.length === 0) {
    goalLines.push("- 延续上一代会话上下文，继续当前任务。");
  }

  // --- Section 2: ## 已完成改动与产物 ---
  const progressLines: string[] = [];
  const lastTwoConclusions = assistantConclusions.slice(-2);
  for (const item of lastTwoConclusions) {
    progressLines.push(`- T${item.turnIndex} 结论: ${item.text}`);
  }
  if (filePaths.size > 0) {
    progressLines.push(`- 关键文件: ${[...filePaths].slice(0, 10).join(", ")}`);
  }
  if (identifiers.size > 0) {
    progressLines.push(`- 关联标识: ${[...identifiers].slice(0, 10).join(", ")}`);
  }
  if (checkpoints.length > 0) {
    progressLines.push(`- Checkpoints: ${checkpoints.slice(-4).join(", ")}`);
  }
  if (progressLines.length === 0 && toolNames.size > 0) {
    progressLines.push(`- 已执行工具: ${[...toolNames].slice(0, 8).join(", ")}`);
  }
  if (progressLines.length === 0 && params.existingBrief?.trim()) {
    const priorProgress = extractSectionFromBrief(params.existingBrief, "已完成改动与产物");
    if (priorProgress) progressLines.push(priorProgress);
  }
  if (progressLines.length === 0) {
    progressLines.push("- 尚无已落盘的代码改动或阶段结论。");
  }

  // --- Section 3: ## 阻塞与未决风险 ---
  const blockerLines: string[] = [];
  if (blockers.length > 0) {
    for (const b of blockers.slice(-4)) {
      blockerLines.push(`- ${b}`);
    }
  } else {
    blockerLines.push("- 无显式报错或阻塞。");
  }
  if (params.rolloverReason?.trim()) {
    blockerLines.push(`- 滚新触发: ${params.rolloverReason.trim()}`);
  }

  // --- Section 4: ## 下一步动作 ---
  const nextLines: string[] = [];
  const unfinishedPlanEntries =
    params.latestPlan?.entries.filter((entry) => entry.status !== "completed") ?? [];
  if (unfinishedPlanEntries.length > 0) {
    nextLines.push("Unfinished Plan Steps:");
    for (const entry of unfinishedPlanEntries.slice(0, 10)) {
      nextLines.push(`- [${entry.status === "in_progress" ? "~" : " "}] ${entry.content.trim()}`);
    }
    if (unfinishedPlanEntries.length > 10) {
      nextLines.push(`- ... (+${unfinishedPlanEntries.length - 10} more)`);
    }
  } else if (latestUser) {
    nextLines.push(`- 响应最新请求并验证关键改动与测试状态。`);
  } else {
    nextLines.push("- 基于上述上下文继续执行后续步骤。");
  }

  const rawSections: Array<{ heading: string; body: string; minWeight: number }> = [
    { heading: "## 当前目标", body: goalLines.join("\n"), minWeight: 0.24 },
    { heading: "## 已完成改动与产物", body: progressLines.join("\n"), minWeight: 0.42 },
    { heading: "## 阻塞与未决风险", body: blockerLines.join("\n"), minWeight: 0.16 },
    { heading: "## 下一步动作", body: nextLines.join("\n"), minWeight: 0.18 },
  ];

  const renderAll = (bodies: string[]): string =>
    rawSections.map((sec, idx) => `${sec.heading}\n${bodies[idx]}`).join("\n\n");

  const fullBodies = rawSections.map((s) => s.body);
  const fullText = renderAll(fullBodies);
  if (fullText.length <= maxChars) {
    return fullText;
  }

  // Smart section-aware budget allocation so ALL 4 headings, key paths/identifiers,
  // error traces, latest conclusion, and unfinished plan steps survive within `maxChars`.
  const headingsOverhead =
    rawSections.reduce((sum, s) => sum + s.heading.length + 1, 0) + (rawSections.length - 1) * 2;
  const availableBodyBudget = Math.max(40, maxChars - headingsOverhead);

  // Give shorter sections what they actually need first, then distribute remaining budget proportionally
  const allocations = rawSections.map((s) => Math.floor(availableBodyBudget * s.minWeight));
  let spare = availableBodyBudget - allocations.reduce((a, b) => a + b, 0);

  // Reclaim unused budget from sections shorter than their initial allocation
  const needsMore: number[] = [];
  for (let i = 0; i < rawSections.length; i++) {
    const actualLen = fullBodies[i]!.length;
    if (actualLen < allocations[i]!) {
      spare += allocations[i]! - actualLen;
      allocations[i] = actualLen;
    } else if (actualLen > allocations[i]!) {
      needsMore.push(i);
    }
  }

  // Distribute spare budget to sections that exceeded their initial allocation
  let safety = 0;
  while (spare > 0 && needsMore.length > 0 && safety < 8) {
    safety += 1;
    const share = Math.max(1, Math.floor(spare / needsMore.length));
    for (let k = needsMore.length - 1; k >= 0 && spare > 0; k--) {
      const idx = needsMore[k]!;
      const deficit = fullBodies[idx]!.length - allocations[idx]!;
      const add = Math.min(deficit, share, spare);
      allocations[idx]! += add;
      spare -= add;
      if (allocations[idx]! >= fullBodies[idx]!.length) {
        needsMore.splice(k, 1);
      }
    }
  }

  // For Section 2 (progress), preserve trailing metadata lines (paths / identifiers) + latest turn conclusion
  const trimmedBodies = rawSections.map((_, idx) => {
    const budget = allocations[idx]!;
    const rawBody = fullBodies[idx]!;
    if (rawBody.length <= budget) return rawBody;

    if (idx === 1 && progressLines.length > 1) {
      // Keep key metadata lines (关键文件 / 关联标识 / Checkpoints) plus latest conclusion first
      const metaLines = progressLines.filter(
        (l) => l.startsWith("- 关键文件:") || l.startsWith("- 关联标识:") || l.startsWith("- Checkpoints:"),
      );
      const conclusionLines = progressLines.filter((l) => !metaLines.includes(l));
      const metaText = metaLines.join("\n");
      if (metaText.length > 0 && metaText.length + 40 < budget) {
        const conclusionBudget = budget - metaText.length - 1;
        // Prefer latest conclusion (last element) so newest turn conclusion is never evicted
        const latestConcl = conclusionLines[conclusionLines.length - 1] ?? "";
        const prevConcl = conclusionLines.length > 1 ? conclusionLines[conclusionLines.length - 2]! : "";
        let keptConclusions: string;
        if (prevConcl && latestConcl.length + prevConcl.length + 1 <= conclusionBudget) {
          keptConclusions = `${prevConcl}\n${latestConcl}`;
        } else if (prevConcl && conclusionBudget > latestConcl.length + 60) {
          const prevAllowance = conclusionBudget - latestConcl.length - 1;
          keptConclusions = `${clipClean(prevConcl, prevAllowance)}\n${latestConcl}`;
        } else {
          keptConclusions = clipClean(latestConcl, conclusionBudget);
        }
        return `${keptConclusions}\n${metaText}`;
      }
    }

    return clipClean(rawBody, budget);
  });

  const result = renderAll(trimmedBodies);
  return result.length <= maxChars ? result : clipClean(result, maxChars);
}

/**
 * Resolves a Continuity Brief by invoking the optional async Fast-Tier `generator` hook first,
 * falling back cleanly to `buildDeterministicContinuityBrief` if the hook is unset, throws, or
 * returns an empty/null string.
 */
export async function resolveContinuityBrief(
  ctx: ContinuityBriefContext,
  generator?: ContinuityBriefGenerator,
): Promise<string> {
  const maxChars = Math.max(200, ctx.maxChars ?? 1500);
  if (generator) {
    try {
      const generated = await generator(ctx);
      if (typeof generated === "string" && generated.trim().length > 0) {
        return clipClean(generated.trim(), maxChars);
      }
    } catch {
      // Fall through cleanly to deterministic structured handoff brief
    }
  }
  return buildDeterministicContinuityBrief(ctx);
}

/**
 * Formats a compact, provider-neutral handoff prompt whenever a session continues without
 * a native provider session reference (e.g. after cross-provider model switch or non-native rollback).
 */
export function buildCoreHandoffPrompt(opts: CoreHandoffOptions): string {
  const parts: string[] = [];
  parts.push(
    "[Nous Cross-Provider Handoff Context — continue seamlessly without repeating already completed work]",
  );

  if (opts.continuityBrief?.trim()) {
    parts.push(`### Continuity Brief\n${opts.continuityBrief.trim()}`);
  }

  if (opts.recentTurns.length > 0) {
    const lines = opts.recentTurns.slice(-8).map((t) => {
      const clipped = t.text.length > 500 ? `${t.text.slice(0, 500)}...` : t.text;
      return `- [T${t.turnIndex} ${t.role.toUpperCase()}]: ${clipped}`;
    });
    parts.push(`### Recent Canonical Turns\n${lines.join("\n")}`);
  }

  if (opts.gitDiffSummary?.trim()) {
    parts.push(`### Active Workspace Diff Summary\n\`\`\`diff\n${opts.gitDiffSummary.slice(0, 2000)}\n\`\`\``);
  }

  parts.push(`### Current User Request\n${opts.nextUserPrompt}`);
  return parts.join("\n\n");
}
