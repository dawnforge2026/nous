import { closeSync, openSync, readSync, statSync } from "node:fs";
import { join } from "node:path";
import { resolveSubagentTranscriptPath } from "./subagent-transcript.js";

const MAX_SWARM_JSON_BYTES = 2 * 1024 * 1024;
const MAX_BOARD_BYTES_PER_POLL = 2 * 1024 * 1024;
const MAX_BOARD_TOTAL_BYTES = 16 * 1024 * 1024;
const MAX_BOARD_LINES_PER_POLL = 1_000;

const SAFE_CONVERSATION_ID_RE = /^[a-zA-Z0-9_-]{1,128}$/;
const STANDALONE_SWARM_OPEN_BOARD_LINE_RE =
  /^[ \t]*Run\s+\/swarm\s+board\b[^\n]*open the live board\.?[ \t]*$/i;

export interface AgySwarmMemberRecord {
  name: string;
  conversationId: string;
  role?: string;
  model?: string;
  appliedModel?: string;
  phase?: string;
  wakeMode?: string;
  killed: boolean;
  createdAtMs?: number;
  updatedAtMs?: number;
}

export interface AgySwarmMembersSnapshot {
  title?: string;
  members: AgySwarmMemberRecord[];
}

export interface AgySwarmPlanSnapshot {
  goal?: string;
  tasksByMember: Map<string, string>;
}

export interface AgySwarmBoardEntry {
  seq?: number;
  agent?: string;
  text: string;
  timeMs?: number;
  kind?: string;
  authorConversationId?: string;
  isDonePost: boolean;
}

export interface SwarmFileSignature {
  size: number;
  mtimeMs: number;
}

function readBoundedUtf8File(filePath: string, maxBytes: number): string | null {
  let fd: number | null = null;
  try {
    const st = statSync(filePath);
    if (!st.isFile() || st.size <= 0 || st.size > maxBytes) {
      return null;
    }
    fd = openSync(filePath, "r");
    const buf = Buffer.allocUnsafe(st.size);
    const bytesRead = readSync(fd, buf, 0, st.size, 0);
    if (bytesRead <= 0) return null;
    return buf.toString("utf8", 0, bytesRead);
  } catch {
    return null;
  } finally {
    if (fd !== null) {
      try {
        closeSync(fd);
      } catch {
        // ignore close error
      }
    }
  }
}

function parseOptionalTimestampMs(val: unknown): number | undefined {
  if (typeof val === "number" && Number.isFinite(val) && val > 0) {
    return val < 10_000_000_000 ? Math.trunc(val * 1000) : Math.trunc(val);
  }
  if (typeof val === "string" && val.trim()) {
    const trimmed = val.trim();
    if (/^\d+$/.test(trimmed)) {
      const n = Number(trimmed);
      if (Number.isFinite(n) && n > 0) {
        return n < 10_000_000_000 ? Math.trunc(n * 1000) : Math.trunc(n);
      }
    }
    const parsed = Date.parse(trimmed);
    if (Number.isFinite(parsed) && parsed > 0) {
      return Math.trunc(parsed);
    }
  }
  return undefined;
}

function pickStr(rec: Record<string, unknown>, keys: readonly string[]): string | undefined {
  for (const k of keys) {
    const val = rec[k];
    if (typeof val === "string") {
      const trimmed = val.trim();
      if (trimmed.length > 0) return trimmed;
    }
  }
  return undefined;
}

function isSafeConversationId(raw: string): boolean {
  return (
    raw.length > 0 &&
    !raw.includes("/") &&
    !raw.includes("\\") &&
    !raw.includes("..") &&
    !raw.includes("\0") &&
    SAFE_CONVERSATION_ID_RE.test(raw)
  );
}

/**
 * Safely reads and parses `<swarmDir>/members.json`, filtering out coordinator entries
 * and tolerating missing, partial, or malformed JSON files without ever throwing.
 */
export function readAgySwarmMembers(swarmDir: string): AgySwarmMembersSnapshot | null {
  const raw = readBoundedUtf8File(join(swarmDir, "members.json"), MAX_SWARM_JSON_BYTES);
  if (!raw) return null;

  let parsed: unknown;
  try {
    parsed = JSON.parse(raw);
  } catch {
    return null;
  }
  if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) {
    return null;
  }
  const root = parsed as Record<string, unknown>;
  const title = typeof root.title === "string" && root.title.trim() ? root.title.trim() : undefined;
  const membersObj =
    root.members && typeof root.members === "object" && !Array.isArray(root.members)
      ? (root.members as Record<string, unknown>)
      : null;
  if (!membersObj) {
    return { ...(title ? { title } : {}), members: [] };
  }

  const members: AgySwarmMemberRecord[] = [];
  for (const [rawName, rawVal] of Object.entries(membersObj)) {
    const name = rawName.trim();
    if (!name || name.toLowerCase() === "coordinator") continue;
    if (!rawVal || typeof rawVal !== "object" || Array.isArray(rawVal)) continue;
    const rec = rawVal as Record<string, unknown>;
    const role = pickStr(rec, ["role", "Role"]);
    if (role && role.toLowerCase() === "coordinator") continue;
    const conversationId = pickStr(rec, ["conversation_id", "conversationId"]);
    if (!conversationId || !isSafeConversationId(conversationId)) continue;

    const model = pickStr(rec, ["model", "Model"])?.slice(0, 128);
    const appliedModel = pickStr(rec, ["applied_model", "appliedModel"])?.slice(0, 128);
    const phase = pickStr(rec, ["phase", "Phase"])?.slice(0, 64);
    const wakeMode = pickStr(rec, ["wake_mode", "wakeMode", "state", "status"])?.slice(0, 64);
    const killed = rec.killed === true || wakeMode?.toLowerCase() === "killed";
    const createdAtMs = parseOptionalTimestampMs(rec.created_at ?? rec.createdAt);
    const updatedAtMs = parseOptionalTimestampMs(rec.updated_at ?? rec.updatedAt);

    members.push({
      name: name.slice(0, 128),
      conversationId,
      ...(role ? { role: role.slice(0, 64) } : {}),
      ...(model ? { model } : {}),
      ...(appliedModel ? { appliedModel } : {}),
      ...(phase ? { phase } : {}),
      ...(wakeMode ? { wakeMode } : {}),
      killed,
      ...(createdAtMs !== undefined ? { createdAtMs } : {}),
      ...(updatedAtMs !== undefined ? { updatedAtMs } : {}),
    });
  }

  return {
    ...(title ? { title } : {}),
    members,
  };
}

/**
 * Safely reads and parses `<swarmDir>/plan.json` (`{ goal?, tasks? }`), supporting
 * record-of-strings, record-of-objects, and array-of-task-objects shapes.
 */
export function readAgySwarmPlan(swarmDir: string): AgySwarmPlanSnapshot | null {
  const raw = readBoundedUtf8File(join(swarmDir, "plan.json"), MAX_SWARM_JSON_BYTES);
  if (!raw) return null;

  let parsed: unknown;
  try {
    parsed = JSON.parse(raw);
  } catch {
    return null;
  }
  if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) {
    return null;
  }
  const root = parsed as Record<string, unknown>;
  const goal = typeof root.goal === "string" && root.goal.trim() ? root.goal.trim() : undefined;
  const tasksByMember = new Map<string, string>();

  const extractTaskDesc = (val: unknown): string | undefined => {
    if (typeof val === "string") {
      const t = val.trim();
      return t.length > 0 ? t : undefined;
    }
    if (val && typeof val === "object" && !Array.isArray(val)) {
      const r = val as Record<string, unknown>;
      return pickStr(r, ["brief", "description", "task", "prompt", "title", "summary", "goal"]);
    }
    return undefined;
  };

  if (Array.isArray(root.tasks)) {
    for (const item of root.tasks) {
      if (!item || typeof item !== "object" || Array.isArray(item)) continue;
      const r = item as Record<string, unknown>;
      const owner = pickStr(r, ["name", "member", "agent", "owner", "worker"]);
      const desc = extractTaskDesc(r);
      if (owner && desc) {
        tasksByMember.set(owner, desc);
        tasksByMember.set(owner.toLowerCase(), desc);
      }
    }
  } else if (root.tasks && typeof root.tasks === "object") {
    for (const [k, v] of Object.entries(root.tasks as Record<string, unknown>)) {
      const name = k.trim();
      const desc = extractTaskDesc(v);
      if (name && desc) {
        tasksByMember.set(name, desc);
        tasksByMember.set(name.toLowerCase(), desc);
      }
    }
  }

  return {
    ...(goal ? { goal } : {}),
    tasksByMember,
  };
}

/**
 * Incremental, byte-offset-tracked reader for `<swarmDir>/board.jsonl`.
 * Leaves incomplete trailing lines unread until a newline arrives (or `flushFinal`),
 * deduplicates entries by `seq`, and never throws on missing or malformed lines.
 */
export class AgySwarmBoardReader {
  private readonly boardPath: string;
  private byteOffset = 0;
  private totalBytesRead = 0;
  private readonly seenSeqs = new Set<number>();
  private readonly seenFallbackKeys = new Set<string>();

  constructor(swarmDir: string) {
    this.boardPath = join(swarmDir, "board.jsonl");
  }

  public poll(opts?: { flushFinal?: boolean }): AgySwarmBoardEntry[] {
    let fileSize: number;
    try {
      const st = statSync(this.boardPath);
      if (!st.isFile()) return [];
      fileSize = st.size;
    } catch {
      return [];
    }

    if (fileSize < this.byteOffset) {
      this.byteOffset = 0;
    }

    const remainingBytes = fileSize - this.byteOffset;
    if (remainingBytes <= 0 || this.totalBytesRead >= MAX_BOARD_TOTAL_BYTES) {
      return [];
    }

    const bytesToRead = Math.min(
      remainingBytes,
      MAX_BOARD_BYTES_PER_POLL,
      MAX_BOARD_TOTAL_BYTES - this.totalBytesRead,
    );
    if (bytesToRead <= 0) return [];

    let rawChunk = "";
    let fd: number | null = null;
    try {
      fd = openSync(this.boardPath, "r");
      const buf = Buffer.allocUnsafe(bytesToRead);
      const actuallyRead = readSync(fd, buf, 0, bytesToRead, this.byteOffset);
      if (actuallyRead <= 0) return [];
      rawChunk = buf.toString("utf8", 0, actuallyRead);
    } catch {
      return [];
    } finally {
      if (fd !== null) {
        try {
          closeSync(fd);
        } catch {
          // ignore close error
        }
      }
    }

    const lastNl = rawChunk.lastIndexOf("\n");
    let completeSlice = "";
    let advanceBytes = 0;
    if (lastNl >= 0) {
      completeSlice = rawChunk.slice(0, lastNl + 1);
      advanceBytes = Buffer.byteLength(completeSlice, "utf8");
      if (opts?.flushFinal && lastNl + 1 < rawChunk.length) {
        const trailing = rawChunk.slice(lastNl + 1).trim();
        if (trailing) {
          try {
            JSON.parse(trailing);
            completeSlice = rawChunk;
            advanceBytes = Buffer.byteLength(rawChunk, "utf8");
          } catch {
            // leave incomplete trailing line unconsumed
          }
        }
      }
    } else if (opts?.flushFinal && rawChunk.trim()) {
      try {
        JSON.parse(rawChunk.trim());
        completeSlice = rawChunk;
        advanceBytes = Buffer.byteLength(rawChunk, "utf8");
      } catch {
        return [];
      }
    } else {
      return [];
    }

    const entries: AgySwarmBoardEntry[] = [];
    let processedLines = 0;
    let cursor = 0;
    let consumedChars = 0;

    while (cursor < completeSlice.length) {
      const nlIdx = completeSlice.indexOf("\n", cursor);
      const lineEnd = nlIdx >= 0 ? nlIdx + 1 : completeSlice.length;
      const trimmedLine = completeSlice.slice(cursor, lineEnd).trim();
      if (!trimmedLine) {
        cursor = lineEnd;
        consumedChars = lineEnd;
        continue;
      }
      if (processedLines >= MAX_BOARD_LINES_PER_POLL) {
        break;
      }
      cursor = lineEnd;
      consumedChars = lineEnd;
      processedLines += 1;

      let rec: Record<string, unknown>;
      try {
        const parsed = JSON.parse(trimmedLine) as unknown;
        if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) continue;
        rec = parsed as Record<string, unknown>;
      } catch {
        continue;
      }

      const rawSeq = rec.seq;
      const seq =
        typeof rawSeq === "number" && Number.isFinite(rawSeq) && rawSeq >= 0
          ? Math.trunc(rawSeq)
          : undefined;
      if (seq !== undefined) {
        if (this.seenSeqs.has(seq)) continue;
        this.seenSeqs.add(seq);
      }

      const text = pickStr(rec, ["text", "message", "content"]);
      if (!text) continue;

      const agent = pickStr(rec, ["agent", "member", "name", "from"]);
      const kind = pickStr(rec, ["kind", "type"]);
      const timeMs = parseOptionalTimestampMs(rec.time ?? rec.created_at ?? rec.timestamp);
      const authorConversationId = pickStr(rec, [
        "author_conversation_id",
        "authorConversationId",
        "conversation_id",
        "conversationId",
      ]);

      if (seq === undefined) {
        const fallbackKey = `${authorConversationId ?? ""}|${agent ?? ""}|${timeMs ?? ""}|${text.slice(0, 120)}`;
        if (this.seenFallbackKeys.has(fallbackKey)) continue;
        if (this.seenFallbackKeys.size < 4_096) {
          this.seenFallbackKeys.add(fallbackKey);
        }
      }

      const isDonePost =
        /\[done\]/i.test(text) || (typeof kind === "string" && kind.toLowerCase() === "done");

      entries.push({
        ...(seq !== undefined ? { seq } : {}),
        ...(agent ? { agent } : {}),
        text,
        ...(timeMs !== undefined ? { timeMs } : {}),
        ...(kind ? { kind } : {}),
        ...(authorConversationId ? { authorConversationId } : {}),
        isDonePost,
      });
    }

    const actualAdvanceBytes =
      consumedChars === completeSlice.length
        ? advanceBytes
        : Buffer.byteLength(completeSlice.slice(0, consumedChars), "utf8");
    this.byteOffset += actualAdvanceBytes;
    this.totalBytesRead += actualAdvanceBytes;

    return entries;
  }
}

/**
 * Collects `{ size, mtimeMs }` signatures for AGY swarm control files (`members.json`,
 * `board.jsonl`, `plan.json`) and active subagent/worker transcript files (`transcript.jsonl`
 * and sibling `transcript_full.jsonl`) to detect real background worker progress without
 * throwing on missing or inaccessible paths.
 */
export function collectSwarmAndSubagentFileSignatures(
  swarmDir: string | undefined,
  transcriptUris: Iterable<string>,
): Map<string, SwarmFileSignature> {
  const sigs = new Map<string, SwarmFileSignature>();
  const addPath = (filePath: string) => {
    try {
      const st = statSync(filePath);
      if (st.isFile()) {
        sigs.set(filePath, { size: st.size, mtimeMs: st.mtimeMs });
      }
    } catch {
      // Ignore absent or transiently replaced files
    }
  };

  if (swarmDir) {
    addPath(join(swarmDir, "members.json"));
    addPath(join(swarmDir, "board.jsonl"));
    addPath(join(swarmDir, "plan.json"));
  }

  for (const uri of transcriptUris) {
    const resolved = resolveSubagentTranscriptPath(uri);
    if (!resolved) continue;
    addPath(resolved.basePath);
    if (resolved.preferredPath !== resolved.basePath) {
      addPath(resolved.preferredPath);
    }
  }

  return sigs;
}

/**
 * Strips standalone AGY CLI TUI swarm board instructions (e.g.
 * `Run /swarm board (default shortcut alt+s) to open the live board.`) outside fenced
 * code blocks, trimming redundant blank lines left behind while preserving fenced
 * code blocks and inline code spans verbatim.
 */
export function stripAgySwarmOpenBoardHint(rawText: string): string {
  if (!rawText || !/\/swarm\s+board\b/i.test(rawText)) {
    return rawText;
  }

  const lines = rawText.split(/\r?\n/);
  const kept: string[] = [];
  let inFence = false;
  let fenceChar = "";
  let fenceLen = 0;
  let removedAny = false;

  for (let i = 0; i < lines.length; i++) {
    const line = lines[i]!;
    if (!inFence) {
      const openMatch = /^[ ]{0,3}(`{3,}|~{3,})(.*)$/.exec(line);
      if (openMatch) {
        const marker = openMatch[1]!;
        const rest = openMatch[2] ?? "";
        // Per CommonMark, backtick fence info strings cannot contain backticks
        if (marker[0] !== "`" || !rest.includes("`")) {
          inFence = true;
          fenceChar = marker[0]!;
          fenceLen = marker.length;
        }
        kept.push(line);
        continue;
      }

      if (STANDALONE_SWARM_OPEN_BOARD_LINE_RE.test(line)) {
        removedAny = true;
        // Avoid leaving redundant adjacent blank lines around the stripped line
        while (kept.length > 0 && kept[kept.length - 1]!.trim() === "" && i + 1 < lines.length && lines[i + 1]!.trim() === "") {
          kept.pop();
        }
        continue;
      }

      kept.push(line);
    } else {
      kept.push(line);
      const closeRe = new RegExp(`^[ ]{0,3}${fenceChar}{${fenceLen},}[ \\t]*$`);
      if (closeRe.test(line)) {
        inFence = false;
        fenceChar = "";
        fenceLen = 0;
      }
    }
  }

  if (!removedAny) {
    return rawText;
  }

  // Trim redundant trailing blank lines left behind by removing a trailing hint line
  while (kept.length > 0 && kept[kept.length - 1]!.trim() === "") {
    kept.pop();
  }

  return kept.join("\n");
}
