import type * as acp from "@agentclientprotocol/sdk";
import { readFile, writeFile } from "node:fs/promises";
import {
  type ExtensionFactory,
  type ToolDefinition,
  withFileMutationQueue,
} from "@earendil-works/pi-coding-agent";
import { resolvePiToolPath } from "../permission-bridge.js";

/**
 * Concise (~550 token) modular operational harness prompt appended to Pi sessions
 * without replacing Bot SOUL. Guides models on parallel read/search batching,
 * plan tracking, atomic batch edits, managed background tasks, and verification.
 */
export const PI_ACP_HARNESS_PROMPT = [
  "## Operational Discipline",
  "- **Batch independent discovery**: Issue parallel read-only tool calls (`read`, `grep`, `find`, `ls`, `read_document`, `web_fetch`, `web_search`) in a single turn whenever targets are independent.",
  "- **Track multi-step work**: For tasks with 3+ distinct steps, call `update_plan` to maintain a concise live checklist (`pending`, `in_progress`, `done`, `skipped`, `failed`). Update it as phases complete.",
  "- **Prefer atomic multi-hunk edits**: When modifying multiple non-overlapping regions in the same file, use `edit_batch` so all hunks validate uniquely before writing (preventing partial edits). Use `edit` for single-hunk changes and `write` for new files.",
  "- **Use managed background tasks for long commands**: Use `bash` for quick synchronous commands; use `bash_bg` + `task_manage` (`list`, `status`, `send_input`, `kill`) for long-running builds, tests, or dev servers. Never poll in tight shell sleep loops, and clean up temporary daemons before finishing.",
  "- **Read external docs safely**: Use `read_document` for `.docx`, `.xlsx`, `.pptx`, and `.pdf` files, `web_fetch` for public HTTP(S) URLs, and `web_search` for web discovery when enabled.",
  "- **Verify before concluding**: After code changes, run targeted build/typecheck/test verification and report exact outcomes honestly. Never fabricate tool output or leak credentials/secrets.",
].join("\n");

export type PiPlanEntryStatusInput =
  | "pending"
  | "in_progress"
  | "done"
  | "completed"
  | "skipped"
  | "failed";

export interface PiPlanEntryInput {
  title: string;
  status: PiPlanEntryStatusInput;
}

export interface PiCompactionTelemetryPayload {
  status: "completed" | "failed";
  compactionId?: string;
  tokensBefore?: number;
  tokensAfter?: number;
  summary?: string;
  reason: "manual" | "threshold" | "overflow";
  willRetry: boolean;
  fromExtension: boolean;
  aborted?: boolean;
}

export interface CoreErgonomicsExtensionOptions {
  cwd: string;
  readOnly?: boolean;
  onPlanUpdate?: (entries: acp.PlanEntry[]) => Promise<void> | void;
  onCompactionEvent?: (payload: PiCompactionTelemetryPayload) => Promise<void> | void;
}

const READ_ONLY_BLOCKED_TOOL_NAMES = new Set([
  "write",
  "edit",
  "edit_batch",
  "bash",
  "bash_bg",
  "powershell",
  "task_manage",
]);

interface EditBatchItem {
  oldText: string;
  newText: string;
}

interface LocatedEditSpan {
  index: number;
  start: number;
  end: number;
  oldText: string;
  newText: string;
}

function mapPlanStatusToAcp(raw: unknown): acp.PlanEntryStatus {
  if (typeof raw !== "string") return "pending";
  const norm = raw.trim().toLowerCase().replace(/[\s-]+/g, "_");
  if (norm === "done" || norm === "completed" || norm === "complete" || norm === "finished") {
    return "completed";
  }
  if (norm === "in_progress" || norm === "inprogress" || norm === "running" || norm === "active") {
    return "in_progress";
  }
  // Map pending, skipped, failed, and unknown statuses to "pending" to stay strictly
  // compliant with ACP PlanEntryStatus ("pending" | "in_progress" | "completed").
  return "pending";
}

function countAndLocateOccurrences(haystack: string, needle: string): number[] {
  const positions: number[] = [];
  if (!needle) return positions;
  let searchFrom = 0;
  while (searchFrom <= haystack.length - needle.length) {
    const idx = haystack.indexOf(needle, searchFrom);
    if (idx === -1) break;
    positions.push(idx);
    searchFrom = idx + 1;
  }
  return positions;
}

/**
 * Validates and applies an atomic multi-hunk edit plan against an in-memory string.
 * Validates EVERY hunk matches uniquely and non-overlappingly BEFORE mutating anything.
 */
export function applyAtomicBatchEdits(
  originalContent: string,
  edits: readonly EditBatchItem[],
  displayPath: string,
): { updatedContent: string; editCount: number } {
  if (!Array.isArray(edits) || edits.length === 0) {
    throw new Error(`edit_batch requires a non-empty edits array for "${displayPath}"`);
  }

  const fileUsesCrlf = originalContent.includes("\r\n");
  const errors: string[] = [];
  const spans: LocatedEditSpan[] = [];

  for (let i = 0; i < edits.length; i += 1) {
    const item = edits[i];
    if (!item || typeof item.oldText !== "string" || typeof item.newText !== "string") {
      errors.push(`Edit #${i + 1}: must provide string oldText and newText.`);
      continue;
    }
    if (item.oldText.length === 0) {
      errors.push(`Edit #${i + 1}: oldText must not be empty.`);
      continue;
    }

    let effectiveOld = item.oldText;
    let effectiveNew = item.newText;
    let matches = countAndLocateOccurrences(originalContent, effectiveOld);

    // Tolerate LF-only edit strings against CRLF files without modifying line endings.
    if (matches.length === 0 && fileUsesCrlf && !item.oldText.includes("\r") && item.oldText.includes("\n")) {
      const crlfOld = item.oldText.replace(/\n/g, "\r\n");
      const crlfMatches = countAndLocateOccurrences(originalContent, crlfOld);
      if (crlfMatches.length > 0) {
        effectiveOld = crlfOld;
        effectiveNew = item.newText.includes("\r")
          ? item.newText
          : item.newText.replace(/\n/g, "\r\n");
        matches = crlfMatches;
      }
    }

    if (matches.length === 0) {
      errors.push(`Edit #${i + 1}: oldText was not found in "${displayPath}".`);
      continue;
    }
    if (matches.length > 1) {
      errors.push(
        `Edit #${i + 1}: oldText matched ${matches.length} locations in "${displayPath}" (must match uniquely).`,
      );
      continue;
    }

    const start = matches[0]!;
    spans.push({
      index: i,
      start,
      end: start + effectiveOld.length,
      oldText: effectiveOld,
      newText: effectiveNew,
    });
  }

  // Check pairwise overlaps across all uniquely located spans.
  const sortedAsc = [...spans].sort((a, b) => a.start - b.start || a.index - b.index);
  for (let i = 1; i < sortedAsc.length; i += 1) {
    const prev = sortedAsc[i - 1]!;
    const curr = sortedAsc[i]!;
    if (prev.end > curr.start) {
      errors.push(
        `Edits #${prev.index + 1} and #${curr.index + 1} overlap in "${displayPath}" (ranges [${prev.start}, ${prev.end}) and [${curr.start}, ${curr.end})).`,
      );
    }
  }

  if (errors.length > 0) {
    throw new Error(
      `Atomic edit_batch aborted with zero changes written:\n- ${errors.join("\n- ")}`,
    );
  }

  // Apply replacements from end to start so earlier offsets remain exact.
  let updatedContent = originalContent;
  const sortedDesc = [...sortedAsc].reverse();
  for (const span of sortedDesc) {
    updatedContent =
      updatedContent.slice(0, span.start) + span.newText + updatedContent.slice(span.end);
  }

  return {
    updatedContent,
    editCount: spans.length,
  };
}

const EDIT_BATCH_SCHEMA = {
  type: "object",
  properties: {
    path: {
      type: "string",
      description: "Path to the file to edit (relative to cwd or absolute).",
    },
    edits: {
      type: "array",
      minItems: 1,
      description: "Non-overlapping exact string replacements applied atomically in one write.",
      items: {
        type: "object",
        properties: {
          oldText: {
            type: "string",
            description: "Exact existing text to replace (must occur exactly once in the file).",
          },
          newText: {
            type: "string",
            description: "Replacement text.",
          },
        },
        required: ["oldText", "newText"],
        additionalProperties: false,
      },
    },
  },
  required: ["path", "edits"],
  additionalProperties: false,
} as unknown as ToolDefinition["parameters"];

const UPDATE_PLAN_SCHEMA = {
  type: "object",
  properties: {
    entries: {
      type: "array",
      description: "Ordered list of plan steps to publish to the client Plan Bar.",
      items: {
        type: "object",
        properties: {
          title: { type: "string", description: "Concise imperative step title." },
          status: {
            type: "string",
            enum: ["pending", "in_progress", "done", "skipped", "failed"],
            description: "Current step status.",
          },
        },
        required: ["title", "status"],
        additionalProperties: false,
      },
    },
    steps: {
      type: "array",
      description: "Alias for entries.",
      items: {
        type: "object",
        properties: {
          title: { type: "string" },
          content: { type: "string" },
          status: {
            type: "string",
            enum: ["pending", "in_progress", "done", "completed", "skipped", "failed"],
          },
        },
        additionalProperties: false,
      },
    },
  },
  additionalProperties: false,
} as unknown as ToolDefinition["parameters"];

/**
 * Extension 1: Core flagship ergonomics (`edit_batch`, `update_plan`) and
 * native Pi 1.12 `session_compact` telemetry bridge to ACP `compaction_update`.
 */
export function createCoreErgonomicsExtension(
  options: CoreErgonomicsExtensionOptions,
): ExtensionFactory {
  return (pi) => {
    pi.registerTool({
      name: "edit_batch",
      label: "edit_batch",
      description:
        "Atomically apply multiple non-overlapping exact string replacements to a single file. Validates every hunk matches uniquely and non-overlappingly before writing; if any hunk fails validation, zero changes are written.",
      promptSnippet: "Atomically apply multiple non-overlapping string replacements to a single file",
      parameters: EDIT_BATCH_SCHEMA,
      async execute(_toolCallId, rawParams, signal, _onUpdate, ctx) {
        if (signal?.aborted) {
          throw new Error("Operation aborted");
        }
        const params = (rawParams ?? {}) as { path?: unknown; edits?: unknown };
        const rawPath = typeof params.path === "string" ? params.path.trim() : "";
        if (!rawPath) {
          throw new Error("edit_batch requires a non-empty file path");
        }
        const edits = Array.isArray(params.edits) ? (params.edits as EditBatchItem[]) : [];
        const baseCwd = ctx?.cwd || options.cwd;
        const absPath = resolvePiToolPath(rawPath, baseCwd);

        const result = await withFileMutationQueue(absPath, async () => {
          if (signal?.aborted) {
            throw new Error("Operation aborted");
          }
          const original = await readFile(absPath, "utf-8");
          const applied = applyAtomicBatchEdits(original, edits, rawPath);
          if (signal?.aborted) {
            throw new Error("Operation aborted");
          }
          await writeFile(absPath, applied.updatedContent, "utf-8");
          return {
            editCount: applied.editCount,
            previousLength: original.length,
            updatedLength: applied.updatedContent.length,
          };
        });

        return {
          content: [
            {
              type: "text",
              text: `Applied ${result.editCount} atomic edit(s) to ${rawPath} (${result.previousLength} -> ${result.updatedLength} chars).`,
            },
          ],
          details: {
            path: absPath,
            editCount: result.editCount,
          },
        };
      },
    });

    pi.registerTool({
      name: "update_plan",
      label: "update_plan",
      description:
        "Publish or update the live structured execution plan shown in the user's Plan Bar. Accepts `entries` (or `steps` alias) with `{ title, status }` where status is `pending`, `in_progress`, `done`, `skipped`, or `failed`.",
      promptSnippet: "Publish or update a live structured task plan checklist",
      parameters: UPDATE_PLAN_SCHEMA,
      ...(options.readOnly
        ? {
            directCallError: (toolName: string) => {
              if (READ_ONLY_BLOCKED_TOOL_NAMES.has(toolName.toLowerCase())) {
                return `Read-only mode blocks mutating/execution tool "${toolName}".`;
              }
              return undefined;
            },
          }
        : {}),
      async execute(_toolCallId, rawParams) {
        const params = (rawParams ?? {}) as { entries?: unknown; steps?: unknown };
        const rawList = Array.isArray(params.entries)
          ? params.entries
          : Array.isArray(params.steps)
            ? params.steps
            : null;
        if (!rawList) {
          throw new Error("update_plan requires an `entries` (or `steps`) array");
        }

        const acpEntries: acp.PlanEntry[] = [];
        for (const item of rawList.slice(0, 64)) {
          if (!item || typeof item !== "object" || Array.isArray(item)) continue;
          const rec = item as Record<string, unknown>;
          const rawTitle =
            typeof rec.title === "string"
              ? rec.title
              : typeof rec.content === "string"
                ? rec.content
                : "";
          const title = rawTitle.trim().slice(0, 512);
          if (!title) continue;
          acpEntries.push({
            content: title,
            status: mapPlanStatusToAcp(rec.status),
            priority: "medium",
          });
        }

        await options.onPlanUpdate?.(acpEntries);

        return {
          content: [
            {
              type: "text",
              text: `Plan updated (${acpEntries.length} step${acpEntries.length === 1 ? "" : "s"}).`,
            },
          ],
          details: {
            count: acpEntries.length,
            entries: acpEntries,
          },
        };
      },
    });

    pi.on("session_compact", async (event, ctx) => {
      const usageAfter = ctx.getContextUsage?.();
      const tokensAfter =
        usageAfter && typeof usageAfter.tokens === "number" && Number.isFinite(usageAfter.tokens)
          ? Math.max(0, Math.trunc(usageAfter.tokens))
          : undefined;

      await options.onCompactionEvent?.({
        status: "completed",
        compactionId: event.compactionEntry.id,
        tokensBefore: Math.max(0, Math.trunc(event.compactionEntry.tokensBefore ?? 0)),
        ...(tokensAfter !== undefined ? { tokensAfter } : {}),
        summary: event.compactionEntry.summary,
        reason: event.reason,
        willRetry: event.willRetry,
        fromExtension: event.fromExtension,
      });
    });

    pi.on("session_compact_failed", async (event) => {
      await options.onCompactionEvent?.({
        status: "failed",
        summary: event.errorMessage ?? (event.aborted ? "Compaction aborted" : "Compaction failed"),
        reason: event.reason,
        willRetry: event.willRetry,
        fromExtension: event.fromExtension,
        aborted: event.aborted,
      });
    });
  };
}
