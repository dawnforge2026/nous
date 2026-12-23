import type { DurableEventRecord, SessionSummary, UploadedArtifactRef } from "./api.js";

/**
 * Stabilizes incomplete Markdown during live token streaming by closing an unbalanced
 * triple-backtick code fence so code blocks render smoothly without raw-backtick flicker.
 */
export function stabilizeStreamingMarkdown(md: string): string {
  if (!md) return "";
  const fenceMatches = md.match(/```/g);
  if (fenceMatches && fenceMatches.length % 2 === 1) {
    return `${md}\n\`\`\``;
  }
  return md;
}

/**
 * 60fps requestAnimationFrame coalescer for high-frequency WebSocket text/thinking deltas.
 */
export function createRafDeltaBatcher<T>(
  onFlush: (items: T[]) => void,
): { push: (item: T) => void; flushNow: () => void; cancel: () => void } {
  let queue: T[] = [];
  let frameId: number | null = null;

  const flush = () => {
    frameId = null;
    if (queue.length === 0) return;
    const batch = queue;
    queue = [];
    onFlush(batch);
  };

  return {
    push(item: T) {
      queue.push(item);
      if (frameId === null) {
        if (typeof window !== "undefined" && typeof window.requestAnimationFrame === "function") {
          frameId = window.requestAnimationFrame(flush);
        } else {
          frameId = setTimeout(flush, 16) as unknown as number;
        }
      }
    },
    flushNow() {
      if (frameId !== null) {
        if (typeof window !== "undefined" && typeof window.cancelAnimationFrame === "function") {
          window.cancelAnimationFrame(frameId);
        } else {
          clearTimeout(frameId as unknown as ReturnType<typeof setTimeout>);
        }
        frameId = null;
      }
      flush();
    },
    cancel() {
      if (frameId !== null) {
        if (typeof window !== "undefined" && typeof window.cancelAnimationFrame === "function") {
          window.cancelAnimationFrame(frameId);
        } else {
          clearTimeout(frameId as unknown as ReturnType<typeof setTimeout>);
        }
        frameId = null;
      }
      queue = [];
    },
  };
}

export interface ToolExecutionStep {
  id: string;
  callId: string;
  name: string;
  label: string;
  detail: string;
  category: "read" | "edit" | "exec" | "delegate" | "browser" | "knowledge" | "other";
  input: unknown;
  output?: string;
  isError?: boolean;
  durationMs?: number;
  status: "running" | "done" | "error";
  delegatedSessionId?: string;
}

export interface CheckpointSummary {
  turnIndex: number;
  refName: string;
  commitOid: string;
  prevRefName?: string;
  filesChanged?: number;
  additions?: number;
  deletions?: number;
  skippedUnchanged?: boolean;
}

export interface TurnUsageSummary {
  inputTokens: number;
  cachedTokens: number;
  outputTokens: number;
}

export interface ConversationTurn {
  turnIndex: number;
  userEvent?: {
    eventId: string;
    text: string;
    permissionLevel: string;
    artifacts: UploadedArtifactRef[];
    createdAt: number;
  };
  steers: Array<{ eventId: string; text: string; createdAt: number }>;
  tools: ToolExecutionStep[];
  approvals: Array<{
    approvalId: string;
    toolName: string;
    summary: string;
    commandPreview?: string;
    level: string;
    resolvedDecision?: string;
    createdAt: number;
  }>;
  delegations: SessionSummary[];
  thinkingText?: string;
  thinkingDurationMs?: number;
  assistantFinal?: {
    eventId: string;
    seq: number;
    finalText: string;
    createdAt: number;
  };
  error?: {
    eventId: string;
    code: string;
    message: string;
  };
  checkpoint?: CheckpointSummary;
  usage?: TurnUsageSummary;
}

export function describeToolCall(
  name: string,
  input: unknown,
): { label: string; detail: string; category: ToolExecutionStep["category"] } {
  const lower = name.toLowerCase();
  const obj = input && typeof input === "object" && !Array.isArray(input) ? (input as Record<string, unknown>) : {};
  const pick = (...keys: string[]) => {
    for (const k of keys) {
      const v = obj[k];
      if (typeof v === "string" && v.trim()) return v.trim();
    }
    return "";
  };

  if (lower.includes("delegate") || lower === "nous_bot_delegate") {
    const targetBot = pick("targetBot", "botId", "bot", "target");
    const task = pick("task", "prompt", "instruction");
    return {
      label: targetBot ? `跨机委派 · ${targetBot}` : "跨机委派子任务",
      detail: task.slice(0, 90),
      category: "delegate",
    };
  }
  if (lower.includes("browser")) {
    const url = pick("url", "action", "selector");
    return { label: `浏览器 · ${name}`, detail: url.slice(0, 80), category: "browser" };
  }
  if (lower.includes("knowledge") || lower.includes("skill")) {
    const target = pick("name", "query", "reference");
    return { label: "检索知识与技能", detail: target || name, category: "knowledge" };
  }
  if (lower.includes("read") || lower.includes("view") || lower.includes("grep") || lower.includes("search") || lower.includes("list")) {
    const target = pick("path", "filePath", "file", "query", "pattern", "dir");
    return { label: "读取与检索", detail: target ? `${name} · ${target}` : name, category: "read" };
  }
  if (lower.includes("write") || lower.includes("edit") || lower.includes("replace") || lower.includes("patch") || lower.includes("worktree")) {
    const target = pick("path", "filePath", "targetFile", "branch");
    return { label: "修改工作区", detail: target ? `${name} · ${target}` : name, category: "edit" };
  }
  if (lower.includes("exec") || lower.includes("command") || lower.includes("bash") || lower.includes("shell") || lower.includes("pty") || lower.includes("run")) {
    const cmd = pick("command", "commandLine", "cmd", "script");
    return { label: "执行命令", detail: cmd ? cmd.slice(0, 96) : name, category: "exec" };
  }
  const fallbackDetail = pick("path", "query", "url", "command", "name", "id");
  return { label: name, detail: fallbackDetail.slice(0, 90), category: "other" };
}

/**
 * Transforms raw durable `session_events` + child delegation sessions into a structured
 * turn-by-turn conversation timeline (paired tools, inline approvals, delegations, checkpoints).
 */
export function buildConversationTimeline(
  events: DurableEventRecord[],
  childSessions: SessionSummary[] = [],
): ConversationTurn[] {
  const turns = new Map<number, ConversationTurn>();
  const getTurn = (turnIndex: number): ConversationTurn => {
    let t = turns.get(turnIndex);
    if (!t) {
      t = {
        turnIndex,
        steers: [],
        tools: [],
        approvals: [],
        delegations: [],
      };
      turns.set(turnIndex, t);
    }
    return t;
  };

  const resolvedApprovals = new Map<string, string>();
  for (const evt of events) {
    if (evt.kind === "approval_res") {
      const id = String(evt.payload.approvalId ?? "");
      if (id) resolvedApprovals.set(id, String(evt.payload.decision ?? "resolved"));
    }
  }

  const toolsByCallId = new Map<string, ToolExecutionStep>();

  for (const evt of events) {
    const turn = getTurn(evt.turnIndex);
    const p = evt.payload ?? {};

    switch (evt.kind) {
      case "user_msg": {
        const rawArtifacts = Array.isArray(p.artifacts) ? (p.artifacts as UploadedArtifactRef[]) : [];
        turn.userEvent = {
          eventId: evt.eventId,
          text: String(p.text ?? ""),
          permissionLevel: String(p.permissionLevel ?? "L1"),
          artifacts: rawArtifacts,
          createdAt: evt.createdAt,
        };
        break;
      }
      case "steer": {
        turn.steers.push({
          eventId: evt.eventId,
          text: String(p.text ?? ""),
          createdAt: evt.createdAt,
        });
        break;
      }
      case "tool_call": {
        const callId = String(p.callId ?? evt.eventId);
        const name = String(p.name ?? "tool");
        const desc = describeToolCall(name, p.input);
        const step: ToolExecutionStep = {
          id: evt.eventId,
          callId,
          name,
          label: desc.label,
          detail: desc.detail,
          category: desc.category,
          input: p.input,
          status: "running",
        };
        turn.tools.push(step);
        toolsByCallId.set(callId, step);
        break;
      }
      case "tool_result": {
        const callId = String(p.callId ?? "");
        const existing = callId ? toolsByCallId.get(callId) : undefined;
        const output = typeof p.output === "string" ? p.output : JSON.stringify(p.output ?? "");
        const isError = Boolean(p.isError);
        const durationMs = typeof p.durationMs === "number" ? p.durationMs : undefined;
        if (existing) {
          existing.output = output;
          existing.isError = isError;
          existing.durationMs = durationMs;
          existing.status = isError ? "error" : "done";
          // Extract child sessionId if present in delegation result
          const m = /\b(sess_[a-zA-Z0-9]+)\b/.exec(output);
          if (existing.category === "delegate" && m) {
            existing.delegatedSessionId = m[1];
          }
        } else {
          turn.tools.push({
            id: evt.eventId,
            callId: callId || evt.eventId,
            name: "tool_result",
            label: "工具返回",
            detail: output.slice(0, 80),
            category: "other",
            input: undefined,
            output,
            isError,
            durationMs,
            status: isError ? "error" : "done",
          });
        }
        break;
      }
      case "approval_req": {
        const approvalId = String(p.approvalId ?? "");
        if (!approvalId) break;
        turn.approvals.push({
          approvalId,
          toolName: String(p.toolName ?? "execute"),
          summary: String(p.summary ?? ""),
          ...(typeof p.commandPreview === "string" ? { commandPreview: p.commandPreview } : {}),
          level: String(p.level ?? "L2"),
          resolvedDecision: resolvedApprovals.get(approvalId),
          createdAt: evt.createdAt,
        });
        break;
      }
      case "assistant_final": {
        turn.assistantFinal = {
          eventId: evt.eventId,
          seq: evt.seq,
          finalText: String(p.finalText ?? ""),
          createdAt: evt.createdAt,
        };
        if (typeof p.thinkingText === "string" && p.thinkingText.trim()) {
          turn.thinkingText = p.thinkingText;
        }
        if (typeof p.thinkingDurationMs === "number") {
          turn.thinkingDurationMs = p.thinkingDurationMs;
        }
        // Any still-running tool steps in a completed turn should settle cleanly
        for (const step of turn.tools) {
          if (step.status === "running") step.status = "done";
        }
        break;
      }
      case "checkpoint": {
        turn.checkpoint = {
          turnIndex: typeof p.turnIndex === "number" ? p.turnIndex : evt.turnIndex,
          refName: String(p.refName ?? ""),
          commitOid: String(p.commitOid ?? ""),
          ...(typeof p.prevRefName === "string" ? { prevRefName: p.prevRefName } : {}),
          ...(typeof p.filesChanged === "number" ? { filesChanged: p.filesChanged } : {}),
          ...(typeof p.additions === "number" ? { additions: p.additions } : {}),
          ...(typeof p.deletions === "number" ? { deletions: p.deletions } : {}),
          ...(typeof p.skippedUnchanged === "boolean" ? { skippedUnchanged: p.skippedUnchanged } : {}),
        };
        break;
      }
      case "usage": {
        turn.usage = {
          inputTokens: Number(p.inputTokens ?? 0),
          cachedTokens: Number(p.cachedTokens ?? 0),
          outputTokens: Number(p.outputTokens ?? 0),
        };
        break;
      }
      case "error": {
        turn.error = {
          eventId: evt.eventId,
          code: String(p.code ?? "ERROR"),
          message: String(p.message ?? "执行失败"),
        };
        for (const step of turn.tools) {
          if (step.status === "running") step.status = "error";
        }
        break;
      }
      default:
        break;
    }
  }

  const ordered = [...turns.values()].sort((a, b) => a.turnIndex - b.turnIndex);

  // Attach child delegation sessions to matching turns (either by tool output sessionId or creation timestamp)
  if (childSessions.length > 0 && ordered.length > 0) {
    const attached = new Set<string>();
    for (const turn of ordered) {
      for (const tool of turn.tools) {
        if (tool.delegatedSessionId) {
          const child = childSessions.find((c) => c.id === tool.delegatedSessionId);
          if (child && !attached.has(child.id)) {
            turn.delegations.push(child);
            attached.add(child.id);
          }
        }
      }
    }
    // Any remaining child sessions attach to the closest preceding turn or latest turn
    for (const child of childSessions) {
      if (attached.has(child.id)) continue;
      const hostTurn =
        [...ordered]
          .reverse()
          .find((t) => (t.userEvent?.createdAt ?? 0) <= child.createdAt) ?? ordered[ordered.length - 1]!;
      hostTurn.delegations.push(child);
      attached.add(child.id);
    }
  }

  return ordered;
}

export interface UnifiedDiffFile {
  fileName: string;
  fileLang: string;
  additions: number;
  deletions: number;
  hunks: string[];
}

const EXT_TO_LANG: Record<string, string> = {
  ts: "typescript",
  tsx: "tsx",
  js: "javascript",
  jsx: "jsx",
  mjs: "javascript",
  cjs: "javascript",
  rs: "rust",
  py: "python",
  go: "go",
  java: "java",
  kt: "kotlin",
  swift: "swift",
  c: "c",
  cpp: "cpp",
  h: "c",
  css: "css",
  scss: "scss",
  html: "xml",
  xml: "xml",
  json: "json",
  yaml: "yaml",
  yml: "yaml",
  toml: "ini",
  md: "markdown",
  sh: "bash",
  bash: "bash",
  sql: "sql",
};

export function inferDiffLanguage(fileName: string): string {
  const dot = fileName.lastIndexOf(".");
  if (dot === -1) return "plaintext";
  const ext = fileName.slice(dot + 1).toLowerCase();
  return EXT_TO_LANG[ext] ?? "plaintext";
}

/**
 * Splits a multi-file `git diff` string into per-file patches compatible with `@git-diff-view/react`.
 */
export function splitUnifiedDiffByFile(rawDiff: string): UnifiedDiffFile[] {
  if (!rawDiff.trim()) return [];
  const chunks = rawDiff.split(/(?=^diff --git )/m).filter((c) => c.trim().length > 0);
  const files: UnifiedDiffFile[] = [];

  for (const chunk of chunks) {
    const lines = chunk.split(/\r?\n/);
    let fileName = "unknown";
    const headerMatch = /^diff --git a\/(.+?) b\/(.+)$/.exec(lines[0] ?? "");
    if (headerMatch) {
      fileName = headerMatch[2] || headerMatch[1] || "unknown";
    }
    let additions = 0;
    let deletions = 0;
    const hunkStartIdx = lines.findIndex((l) => l.startsWith("@@"));
    const bodyLines = hunkStartIdx >= 0 ? lines.slice(hunkStartIdx) : [];
    for (const line of bodyLines) {
      if (line.startsWith("+") && !line.startsWith("+++")) additions += 1;
      else if (line.startsWith("-") && !line.startsWith("---")) deletions += 1;
    }

    // `@git-diff-view/core` DiffParser requires the `---` / `+++` file headers preceding `@@` hunks.
    const fullPatch = hunkStartIdx >= 0 ? chunk.trimEnd() : "";
    files.push({
      fileName,
      fileLang: inferDiffLanguage(fileName),
      additions,
      deletions,
      hunks: fullPatch ? [fullPatch] : [],
    });
  }

  return files;
}
