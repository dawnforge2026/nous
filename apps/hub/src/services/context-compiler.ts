import { redactContinuitySecrets, type SessionRecord } from "@nous/core-engine";
import { redactSecrets, type SelectedMemoryCardMatch } from "@nous/knowledge";
import type { MemoryCardCategory, WorktreeStatus } from "@nous/protocol";
import type { HubContext } from "../context.js";
import { truncateToUtf8Bytes } from "../utils/http-helpers.js";

export const PRE_RUN_CONTEXT_PACK_MAX_BYTES = 3072;
export const PRE_RUN_WORKTREE_STATUS_TIMEOUT_MS = 2000;
export const PRE_RUN_WORKTREE_MAX_CHANGED_FILES = 10;

const CONTEXT_PACK_OPEN = "<context_pack>\n";
const CONTEXT_PACK_CLOSE = "\n</context_pack>";
const DEFAULT_CONTEXT_MEMORY_CATEGORIES: readonly MemoryCardCategory[] = ["map", "pitfall", "env"];

export interface PreRunWorktreeSnapshot {
  worktreePath: string;
  branch: string;
  headOid: string | null;
  clean: boolean;
  dirtyCount: number;
  stagedCount: number;
  unstagedCount: number;
  untrackedCount: number;
  changedFiles: string[];
  totalChangedFiles: number;
}

export interface CompilePreRunContextPackOptions {
  prompt?: string;
  targetPaths?: readonly string[];
  maxBytes?: number;
  maxMemoryCards?: number;
  worktreeStatusTimeoutMs?: number;
  recordMemoryHits?: boolean;
  disabled?: boolean;
}

export interface CompiledPreRunContextPack {
  xml: string;
  byteSize: number;
  matchedMemoryCards: SelectedMemoryCardMatch[];
  workstreamIncluded: boolean;
  contractDocIncluded: boolean;
  worktreeSnapshot: PreRunWorktreeSnapshot | null;
}

const PATH_CANDIDATE_RE =
  /(?:^|[\s`"'(\[{,])((?:[A-Za-z0-9._-]+\/)+[A-Za-z0-9._*-]+(?:\.[A-Za-z0-9_-]+)?)/g;
const URL_SCHEME_PREFIX_RE = /^(?:https?|wss?|file|mailto|ftp|ssh):\/\//i;

/**
 * Deterministically (0-LLM) extracts safe relative repo path hints from a prompt string.
 * Ignores URLs, rejects `..` traversal, strips leading `./` and trailing punctuation.
 */
export function extractTargetPathsFromPrompt(prompt: string, maxPaths = 32): string[] {
  if (!prompt || !prompt.trim()) return [];
  const out: string[] = [];
  const seen = new Set<string>();

  for (const match of prompt.matchAll(PATH_CANDIDATE_RE)) {
    const raw = (match[1] ?? "").trim();
    if (!raw) continue;
    const cleaned = raw
      .replace(/^['"`(\[{<]+/, "")
      .replace(/['"`)\]},.:;!?]+$/, "")
      .replaceAll("\\", "/")
      .replace(/^(?:\.\/)+/, "")
      .replace(/\/+$/, "");
    if (!cleaned || cleaned.length > 200) continue;
    if (URL_SCHEME_PREFIX_RE.test(cleaned) || cleaned.includes("://")) continue;
    if (/(?:^|\/)\.\.(?:\/|$)/.test(cleaned)) continue;
    // Skip dates/ratios like 2026/12/30 or 10/20
    if (/^\d+(?:\/\d+)+$/.test(cleaned)) continue;
    if (seen.has(cleaned)) continue;
    seen.add(cleaned);
    out.push(cleaned);
    if (out.length >= maxPaths) break;
  }

  return out;
}

function redactAllSecrets(text: string): string {
  return redactContinuitySecrets(redactSecrets(text));
}

function formatWorktreeFileEntry(file: WorktreeStatus["files"][number]): string {
  const code = file.untracked
    ? "??"
    : `${file.stagedStatus || " "}${file.unstagedStatus || " "}`.trim() || "M";
  return `${code} ${file.path}`;
}

function clipTextBlock(text: string, maxBytes: number): string {
  const clean = text.replace(/\r\n/g, "\n").trim();
  if (!clean || maxBytes <= 0) return "";
  if (Buffer.byteLength(clean, "utf-8") <= maxBytes) return clean;
  return truncateToUtf8Bytes(clean, maxBytes);
}

/**
 * Deterministic 0-LLM Pre-Run Context Compiler:
 * Assembles a compact, secret-redacted `<context_pack>` (<= 3072 UTF-8 bytes) before Turn 0
 * of a delegated or recipe child session, combining:
 * 1. Live worktree Git snapshot (bounded 2s timeout, non-fatal when offline/non-git)
 * 2. Path/project/stage-matched L4 memory cards (with real hitCount tracking)
 * 3. Active Workstream anchor (`briefMd` excerpt + `contract` doc excerpt when not `minimal`)
 */
export class ContextCompilerService {
  constructor(private readonly ctx: HubContext) {}

  private async fetchLiveWorktreeSnapshot(
    session: SessionRecord,
    timeoutMs: number,
  ): Promise<{ snapshot: PreRunWorktreeSnapshot | null; rawPaths: string[] }> {
    const worktreePath = session.worktreePath?.trim();
    if (!worktreePath) {
      return { snapshot: null, rawPaths: [] };
    }
    if (!this.ctx.nodeBridge.isNodeConnected(session.nodeId)) {
      return { snapshot: null, rawPaths: [] };
    }

    let repoPath: string | undefined;
    let baseRef: string | undefined;
    try {
      if (session.projectId) {
        const proj = this.ctx.orchestrator.getProject(session.projectId);
        if (proj) {
          repoPath = proj.repoPath;
          baseRef = proj.defaultBranch;
        }
      }
      if (session.worktreeId) {
        const wt = this.ctx.orchestrator
          .listWorktrees({ ...(session.projectId ? { projectId: session.projectId } : {}) })
          .find((item) => item.id === session.worktreeId);
        if (wt) {
          repoPath = repoPath ?? wt.repoPath;
          baseRef = wt.baseRef || baseRef;
        }
      }
    } catch {
      // Best-effort metadata lookup; proceed with worktreePath alone
    }

    const effectiveTimeoutMs = Math.max(50, Math.min(10_000, Math.trunc(timeoutMs)));
    let timer: NodeJS.Timeout | null = null;
    try {
      const rpcPromise = this.ctx.nodeBridge.callNodeRpc<WorktreeStatus>(
        session.nodeId,
        "worktree.status",
        {
          worktreePath,
          ...(repoPath ? { repoPath } : {}),
          ...(baseRef ? { baseRef } : {}),
        },
        { priority: "normal", timeoutMs: effectiveTimeoutMs },
      );
      const timeoutPromise = new Promise<null>((resolve) => {
        timer = setTimeout(() => resolve(null), effectiveTimeoutMs);
        timer.unref?.();
      });

      const status = await Promise.race([rpcPromise.catch(() => null), timeoutPromise]);
      if (!status || typeof status !== "object" || status.exists === false) {
        return { snapshot: null, rawPaths: [] };
      }

      const branch =
        typeof status.branch === "string" && status.branch.trim()
          ? status.branch.trim()
          : session.branchName?.trim() || "(detached)";
      const headOid =
        typeof status.headOid === "string" && status.headOid.trim()
          ? status.headOid.trim().slice(0, 12)
          : null;
      const files = Array.isArray(status.files) ? status.files : [];
      const stagedCount =
        typeof status.stagedCount === "number" && Number.isFinite(status.stagedCount)
          ? Math.max(0, Math.trunc(status.stagedCount))
          : 0;
      const unstagedCount =
        typeof status.unstagedCount === "number" && Number.isFinite(status.unstagedCount)
          ? Math.max(0, Math.trunc(status.unstagedCount))
          : 0;
      const untrackedCount =
        typeof status.untrackedCount === "number" && Number.isFinite(status.untrackedCount)
          ? Math.max(0, Math.trunc(status.untrackedCount))
          : 0;
      const computedDirty = stagedCount + unstagedCount + untrackedCount;
      const dirtyCount = computedDirty > 0 ? computedDirty : files.length;
      const clean = Boolean(status.clean && dirtyCount === 0);

      const changedFiles = files
        .slice(0, PRE_RUN_WORKTREE_MAX_CHANGED_FILES)
        .map((f) => formatWorktreeFileEntry(f));
      const rawPaths = files
        .slice(0, 32)
        .map((f) => (typeof f?.path === "string" ? f.path.trim() : ""))
        .filter((p) => p.length > 0);

      return {
        snapshot: {
          worktreePath,
          branch,
          headOid,
          clean,
          dirtyCount,
          stagedCount,
          unstagedCount,
          untrackedCount,
          changedFiles,
          totalChangedFiles: files.length,
        },
        rawPaths,
      };
    } catch {
      return { snapshot: null, rawPaths: [] };
    } finally {
      if (timer) {
        clearTimeout(timer);
      }
    }
  }

  private renderWorktreeSection(snapshot: PreRunWorktreeSnapshot, maxBytes: number): string {
    const lines: string[] = [
      "<worktree_git>",
      `path: ${snapshot.worktreePath}`,
      `branch: ${snapshot.branch}${snapshot.headOid ? ` @ ${snapshot.headOid}` : ""}`,
      snapshot.clean
        ? "status: clean (0 dirty files)"
        : `status: dirty (${snapshot.dirtyCount} files; staged=${snapshot.stagedCount}, unstaged=${snapshot.unstagedCount}, untracked=${snapshot.untrackedCount})`,
    ];
    if (snapshot.changedFiles.length > 0) {
      lines.push("changed_files:");
      for (const entry of snapshot.changedFiles) {
        lines.push(`- ${entry}`);
      }
      const extra = snapshot.totalChangedFiles - snapshot.changedFiles.length;
      if (extra > 0) {
        lines.push(`- (+${extra} more changed files)`);
      }
    }
    lines.push("</worktree_git>");
    const raw = redactAllSecrets(lines.join("\n"));
    if (Buffer.byteLength(raw, "utf-8") <= maxBytes) return raw;
    const open = "<worktree_git>\n";
    const close = "\n</worktree_git>";
    const innerBudget = Math.max(32, maxBytes - Buffer.byteLength(open + close, "utf-8"));
    const inner = clipTextBlock(redactAllSecrets(lines.slice(1, -1).join("\n")), innerBudget);
    return `${open}${inner}${close}`;
  }

  private renderMemorySection(matches: readonly SelectedMemoryCardMatch[], maxBytes: number): string {
    if (matches.length === 0 || maxBytes < 64) return "";
    const open = "<memory_cards>\n";
    const close = "\n</memory_cards>";
    const innerBudget = maxBytes - Buffer.byteLength(open + close, "utf-8");
    if (innerBudget <= 32) return "";

    const blocks: string[] = [];
    let used = 0;

    for (const match of matches) {
      const c = match.card;
      const tags: string[] = [];
      if (match.matchedPathGlobs.length > 0) {
        tags.push(`path:${match.matchedPathGlobs.slice(0, 2).join(",")}`);
      }
      if (match.matchedStageTag) {
        tags.push(`stage:${match.matchedStageTag}`);
      }
      const tagSuffix = tags.length > 0 ? ` (${tags.join(" | ")})` : "";
      const safeSummary = redactAllSecrets(c.summary);
      const header = `- [${c.scope}:${c.category}/${c.key}]${tagSuffix} ${safeSummary}`;

      const remaining = innerBudget - used - (blocks.length > 0 ? 1 : 0);
      if (remaining <= 0) break;

      const headerBytes = Buffer.byteLength(header, "utf-8");
      if (headerBytes > remaining) {
        if (blocks.length === 0) {
          blocks.push(clipTextBlock(header, remaining));
        }
        break;
      }

      const safeContent = redactAllSecrets(c.content.replace(/\s+/g, " ").trim());
      const bodyRoom = Math.min(260, remaining - headerBytes - 3);
      let entry = header;
      if (safeContent && bodyRoom > 24 && safeContent.toLowerCase() !== safeSummary.toLowerCase()) {
        const snippet = clipTextBlock(safeContent, bodyRoom);
        if (snippet) {
          entry = `${header}\n  ${snippet}`;
        }
      }

      const entryBytes = Buffer.byteLength(entry, "utf-8") + (blocks.length > 0 ? 1 : 0);
      if (used + entryBytes <= innerBudget) {
        blocks.push(entry);
        used += entryBytes;
      } else if (used + headerBytes + (blocks.length > 0 ? 1 : 0) <= innerBudget) {
        blocks.push(header);
        used += headerBytes + (blocks.length > 0 ? 1 : 0);
      } else {
        break;
      }
    }

    if (blocks.length === 0) return "";
    return `${open}${blocks.join("\n")}${close}`;
  }

  private resolveContractDoc(workstreamId: string): { slug: string; title: string; contentMd: string } | null {
    const direct =
      this.ctx.orchestrator.getWorkstreamDoc(workstreamId, "contract") ??
      this.ctx.orchestrator.getWorkstreamDoc(workstreamId, "contract.md");
    if (direct && direct.contentMd.trim()) {
      return direct;
    }
    const summaries = this.ctx.orchestrator.listWorkstreamDocs(workstreamId);
    const matchedSummary = summaries.find((d) => {
      const lower = d.slug.trim().toLowerCase();
      return lower === "contract" || lower === "contract.md";
    });
    if (!matchedSummary) return null;
    const loaded = this.ctx.orchestrator.getWorkstreamDoc(workstreamId, matchedSummary.slug);
    if (!loaded || !loaded.contentMd.trim()) return null;
    return loaded;
  }

  private renderWorkstreamSection(
    session: SessionRecord,
    maxBytes: number,
  ): { text: string; workstreamIncluded: boolean; contractDocIncluded: boolean } {
    if (!session.workstreamId || session.contextMode === "minimal" || maxBytes < 80) {
      return { text: "", workstreamIncluded: false, contractDocIncluded: false };
    }
    const ws = this.ctx.orchestrator.getWorkstream(session.workstreamId);
    if (!ws || ws.status !== "active") {
      return { text: "", workstreamIncluded: false, contractDocIncluded: false };
    }

    const contractDoc = this.resolveContractDoc(ws.id);
    const safeTitle = redactAllSecrets(ws.title);
    const safeBrief = redactAllSecrets(ws.briefMd.trim());
    const safeContract = contractDoc ? redactAllSecrets(contractDoc.contentMd.trim()) : "";

    if (!safeBrief && !safeContract) {
      return { text: "", workstreamIncluded: false, contractDocIncluded: false };
    }

    const open = "<workstream_anchor>\n";
    const close = "\n</workstream_anchor>";
    const innerBudget = maxBytes - Buffer.byteLength(open + close, "utf-8");
    if (innerBudget <= 40) {
      return { text: "", workstreamIncluded: false, contractDocIncluded: false };
    }

    const headerLine = `workstream: ${safeTitle} (${ws.id})`;
    const parts: string[] = [headerLine];
    let used = Buffer.byteLength(headerLine, "utf-8");
    let contractDocIncluded = false;

    // Allocate balanced budgets so contract doc is never starved by a long briefMd
    const hasBoth = Boolean(safeBrief && safeContract);
    const briefMaxBytes = hasBoth
      ? Math.min(480, Math.floor((innerBudget - used) * 0.42))
      : Math.min(800, innerBudget - used);

    if (safeBrief && briefMaxBytes > 32) {
      const briefPrefix = "brief:\n";
      const briefExcerpt = clipTextBlock(
        safeBrief,
        Math.max(16, briefMaxBytes - Buffer.byteLength(briefPrefix, "utf-8") - 1),
      );
      if (briefExcerpt) {
        const block = `${briefPrefix}${briefExcerpt}`;
        const blockBytes = Buffer.byteLength(block, "utf-8") + 1;
        if (used + blockBytes <= innerBudget) {
          parts.push(block);
          used += blockBytes;
        }
      }
    }

    if (safeContract) {
      const remaining = innerBudget - used - 1;
      const contractPrefix = `contract (${contractDoc!.slug}):\n`;
      const prefixBytes = Buffer.byteLength(contractPrefix, "utf-8");
      if (remaining > prefixBytes + 24) {
        const contractExcerpt = clipTextBlock(safeContract, remaining - prefixBytes);
        if (contractExcerpt) {
          parts.push(`${contractPrefix}${contractExcerpt}`);
          contractDocIncluded = true;
        }
      }
    }

    if (parts.length <= 1) {
      return { text: "", workstreamIncluded: false, contractDocIncluded: false };
    }

    const rendered = redactAllSecrets(`${open}${parts.join("\n")}${close}`);
    if (Buffer.byteLength(rendered, "utf-8") <= maxBytes) {
      return { text: rendered, workstreamIncluded: true, contractDocIncluded };
    }

    const clippedInner = clipTextBlock(
      redactAllSecrets(parts.join("\n")),
      Math.max(32, maxBytes - Buffer.byteLength(open + close, "utf-8")),
    );
    return {
      text: `${open}${clippedInner}${close}`,
      workstreamIncluded: true,
      contractDocIncluded: contractDocIncluded && clippedInner.includes("contract ("),
    };
  }

  public needsLiveWorktreeRpc(
    session: SessionRecord,
    opts: CompilePreRunContextPackOptions = {},
  ): boolean {
    if (opts.disabled) return false;
    const worktreePath = session.worktreePath?.trim();
    if (!worktreePath) return false;
    return this.ctx.nodeBridge.isNodeConnected(session.nodeId);
  }

  public compilePreRunContextPackSync(
    session: SessionRecord,
    opts: CompilePreRunContextPackOptions = {},
  ): CompiledPreRunContextPack {
    return this.assemblePreRunContextPack(session, opts, { snapshot: null, rawPaths: [] });
  }

  public async compilePreRunContextPack(
    session: SessionRecord,
    opts: CompilePreRunContextPackOptions = {},
  ): Promise<CompiledPreRunContextPack> {
    if (opts.disabled) {
      return {
        xml: "",
        byteSize: 0,
        matchedMemoryCards: [],
        workstreamIncluded: false,
        contractDocIncluded: false,
        worktreeSnapshot: null,
      };
    }

    const worktreeResult = this.needsLiveWorktreeRpc(session, opts)
      ? await this.fetchLiveWorktreeSnapshot(
          session,
          opts.worktreeStatusTimeoutMs ?? PRE_RUN_WORKTREE_STATUS_TIMEOUT_MS,
        )
      : { snapshot: null, rawPaths: [] };

    return this.assemblePreRunContextPack(session, opts, worktreeResult);
  }

  private assemblePreRunContextPack(
    session: SessionRecord,
    opts: CompilePreRunContextPackOptions,
    worktreeResult: { snapshot: PreRunWorktreeSnapshot | null; rawPaths: string[] },
  ): CompiledPreRunContextPack {
    if (opts.disabled) {
      return {
        xml: "",
        byteSize: 0,
        matchedMemoryCards: [],
        workstreamIncluded: false,
        contractDocIncluded: false,
        worktreeSnapshot: null,
      };
    }

    const maxBytes = Math.max(
      256,
      Math.min(PRE_RUN_CONTEXT_PACK_MAX_BYTES, Math.trunc(opts.maxBytes ?? PRE_RUN_CONTEXT_PACK_MAX_BYTES)),
    );
    const wrapperBytes = Buffer.byteLength(CONTEXT_PACK_OPEN + CONTEXT_PACK_CLOSE, "utf-8");
    const totalInnerBudget = Math.max(128, maxBytes - wrapperBytes);

    const bot = this.ctx.orchestrator.getBot(session.botId);

    // 1. Live worktree Git snapshot (pre-fetched when connected)
    const { snapshot: worktreeSnapshot, rawPaths: dirtyPaths } = worktreeResult;

    // 2. Gather target paths from explicit opts + prompt + live dirty files
    const targetPathSet = new Set<string>();
    for (const p of opts.targetPaths ?? []) {
      const clean = p.trim();
      if (clean) targetPathSet.add(clean);
    }
    for (const p of extractTargetPathsFromPrompt(opts.prompt ?? "")) {
      targetPathSet.add(p);
    }
    for (const p of dirtyPaths) {
      targetPathSet.add(p);
    }
    const targetPaths = [...targetPathSet];

    // Resolve effective projectId (session -> worktree ledger -> bot default)
    let effectiveProjectId = session.projectId ?? null;
    if (!effectiveProjectId && session.worktreeId) {
      try {
        const wt = this.ctx.orchestrator
          .listWorktrees({})
          .find((item) => item.id === session.worktreeId);
        if (wt?.projectId) effectiveProjectId = wt.projectId;
      } catch {
        // Ignore
      }
    }
    if (!effectiveProjectId && bot?.defaultProjectId) {
      effectiveProjectId = bot.defaultProjectId;
    }

    // 3. Select matched L4 memory cards (map/pitfall/env) and record real hits
    let matchedMemoryCards: SelectedMemoryCardMatch[] = [];
    try {
      matchedMemoryCards = this.ctx.services.memory.selectRelevantCards({
        projectId: effectiveProjectId,
        botId: bot?.slug ?? session.botId,
        stageTag: session.stageTag,
        targetPaths,
        categories: DEFAULT_CONTEXT_MEMORY_CATEGORIES,
        maxCards: opts.maxMemoryCards ?? 5,
        maxBytes: Math.min(1400, Math.floor(totalInnerBudget * 0.5)),
        recordHits: opts.recordMemoryHits ?? true,
      });
    } catch {
      matchedMemoryCards = [];
    }

    // 4. Assemble sections within strict UTF-8 byte budget
    const sections: string[] = [];
    let usedInnerBytes = 0;

    // 4a. Worktree Git snapshot (highest priority so child never works off wrong branch)
    if (worktreeSnapshot) {
      const wtBudget = Math.min(720, Math.floor(totalInnerBudget * 0.3));
      const wtBlock = this.renderWorktreeSection(worktreeSnapshot, wtBudget);
      if (wtBlock) {
        const wtBytes = Buffer.byteLength(wtBlock, "utf-8");
        if (usedInnerBytes + wtBytes <= totalInnerBudget) {
          sections.push(wtBlock);
          usedInnerBytes += wtBytes;
        }
      }
    }

    // 4b. Matched L4 memory cards
    const hasWorkstreamCandidate = Boolean(
      session.workstreamId && session.contextMode !== "minimal",
    );
    const reserveForWorkstream = hasWorkstreamCandidate
      ? Math.min(1000, Math.floor(totalInnerBudget * 0.36))
      : 0;
    const memBudget = Math.max(
      0,
      totalInnerBudget - usedInnerBytes - (sections.length > 0 ? 1 : 0) - reserveForWorkstream,
    );
    const memBlock = this.renderMemorySection(matchedMemoryCards, Math.max(memBudget, 400));
    if (memBlock) {
      const sep = sections.length > 0 ? 1 : 0;
      const memBytes = Buffer.byteLength(memBlock, "utf-8");
      if (usedInnerBytes + sep + memBytes <= totalInnerBudget) {
        sections.push(memBlock);
        usedInnerBytes += sep + memBytes;
      }
    }

    // 4c. Workstream anchor (brief + contract doc excerpt)
    const wsRemaining = totalInnerBudget - usedInnerBytes - (sections.length > 0 ? 1 : 0);
    const wsRendered = this.renderWorkstreamSection(session, wsRemaining);
    if (wsRendered.text) {
      const sep = sections.length > 0 ? 1 : 0;
      const wsBytes = Buffer.byteLength(wsRendered.text, "utf-8");
      if (usedInnerBytes + sep + wsBytes <= totalInnerBudget) {
        sections.push(wsRendered.text);
        usedInnerBytes += sep + wsBytes;
      }
    }

    if (sections.length === 0) {
      return {
        xml: "",
        byteSize: 0,
        matchedMemoryCards,
        workstreamIncluded: false,
        contractDocIncluded: false,
        worktreeSnapshot,
      };
    }

    // Mandatory final redaction pass + hard byte cap enforcement
    let innerBody = redactAllSecrets(sections.join("\n"));
    if (Buffer.byteLength(innerBody, "utf-8") > totalInnerBudget) {
      innerBody = clipTextBlock(innerBody, totalInnerBudget);
    }
    const xml = `${CONTEXT_PACK_OPEN}${innerBody}${CONTEXT_PACK_CLOSE}`;
    const byteSize = Buffer.byteLength(xml, "utf-8");

    return {
      xml,
      byteSize,
      matchedMemoryCards,
      workstreamIncluded: wsRendered.workstreamIncluded && xml.includes("<workstream_anchor>"),
      contractDocIncluded: wsRendered.contractDocIncluded && xml.includes("contract ("),
      worktreeSnapshot,
    };
  }
}
