import { statSync } from "node:fs";
import { join } from "node:path";
import {
  buildMemoryCardStatKey,
  redactContinuitySecrets,
  type SessionRecord,
} from "@nous/core-engine";
import {
  extractQueryTokens,
  isIntentionalCancellationError,
  matchesMemoryPathGlob,
  redactSecrets,
  searchKnowledgeIndex,
  toBotSlug,
  tokenizeBilingualText,
  type KnowledgeSearchDocument,
  type SelectedMemoryCardMatch,
} from "@nous/knowledge";
import {
  compileSafeRegex,
  type LiveStateBoard,
  type MemoryCardCategory,
  type MemoryCardDetail,
  type MemoryCardScope,
  type SkillIndexEntry,
  type SkillInjectMode,
  type WorktreeStatus,
} from "@nous/protocol";
import type { HubContext } from "../context.js";
import { truncateToUtf8Bytes } from "../utils/http-helpers.js";

export const PRE_RUN_CONTEXT_PACK_MAX_BYTES = 3072;
export const PRE_RUN_WORKTREE_STATUS_TIMEOUT_MS = 2000;
export const PRE_RUN_WORKTREE_MAX_CHANGED_FILES = 10;
export const PER_TURN_RECALL_MAX_BYTES = 2560;
export const PER_TURN_RECALL_MAX_MEMORIES = 3;
export const PER_TURN_RECALL_MAX_SKILLS = 2;
export const PER_TURN_STATE_BOARDS_MAX_BYTES = 512;
export const PER_TURN_SKILL_INLINE_MAX_BYTES = 1200;
export const PITFALL_HINTS_MAX_BYTES = 1024;
export const PITFALL_HINTS_MAX_PENDING = 5;
export const MEGA_SKILL_REFERENCE_THRESHOLD = 50;

/**
 * Generic filename / boilerplate tokens that MUST NOT alone trigger a mega-skill (>50 references)
 * via `skill_ref` path matching when neither the skill's name, description, nor triggers matched.
 */
export const GENERIC_SKILL_REF_TOKENS = new Set([
  "profile",
  "profiles",
  "config",
  "configs",
  "configuration",
  "default",
  "defaults",
  "index",
  "readme",
  "test",
  "tests",
  "testing",
  "status",
  "update",
  "updates",
  "common",
  "shared",
  "hub",
  "init",
  "setup",
  "util",
  "utils",
  "helper",
  "helpers",
  "type",
  "types",
  "schema",
  "schemas",
  "doc",
  "docs",
  "guide",
  "overview",
  "main",
  "base",
  "core",
  "cli",
  "api",
  "run",
  "start",
  "build",
  "check",
  "list",
  "get",
  "set",
  "add",
  "delete",
  "remove",
  "create",
  "edit",
  "view",
  "read",
  "write",
  "file",
  "files",
  "data",
  "info",
  "misc",
  "other",
  "general",
  "sub",
  "ref",
  "refs",
  "reference",
  "references",
  "md",
  "glossary",
  "workflow",
  "workflows",
  "subskill",
  "subskills",
  "phase",
  "phases",
  "note",
  "notes",
  "summary",
  "summaries",
  "manual",
  "example",
  "examples",
  "template",
  "templates",
  "spec",
  "specs",
  "skill",
  "skills",
  "design",
  "browser",
  "code",
  "plan",
  "report",
  "reports",
  "search",
  "query",
  "term",
  "terms",
  "english",
  "chinese",
  "prompt",
  "prompts",
  "tool",
  "tools",
  "toolkit",
  "suite",
  "system",
  "service",
  "platform",
  "project",
  "module",
  "package",
  "format",
  "message",
  "session",
  "memory",
  "knowledge",
  "context",
  "error",
  "debug",
  "issue",
  "fix",
  "change",
  "changes",
  "review",
  "version",
  "script",
  "scripts",
  "command",
  "commands",
  "option",
  "options",
  "param",
  "params",
  "field",
  "fields",
  "value",
  "values",
  "result",
  "results",
  "output",
  "input",
  "token",
  "tokens",
  "word",
  "words",
  "text",
  "string",
  "json",
  "yaml",
  "markdown",
  "html",
  "css",
  "http",
  "https",
  "url",
  "link",
  "path",
  "dir",
  "directory",
  "folder",
  "line",
  "lines",
  "block",
  "section",
  "header",
  "body",
  "content",
  "item",
  "items",
  "entry",
  "entries",
  "record",
  "records",
  "table",
  "page",
  "panel",
  "card",
  "tree",
  "graph",
  "chart",
  "map",
  "log",
  "logs",
  "trace",
  "metric",
  "metrics",
  "event",
  "events",
  "task",
  "tasks",
  "step",
  "steps",
  "rule",
  "rules",
  "policy",
  "mode",
  "level",
  "scope",
  "target",
  "source",
  "name",
  "title",
  "label",
  "kind",
  "class",
  "group",
  "pack",
  "bot",
  "user",
  "team",
  "owner",
  "admin",
  "client",
  "server",
  "local",
  "remote",
]);

const SUBSKILL_PATH_RE = /(?:^|\/)subskills\/([^/]+)(?:\/|$)/i;

function escapeRegExp(text: string): string {
  return text.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
}

function matchesIdentifierInPrompt(queryLower: string, identifier: string): boolean {
  const clean = identifier.trim().toLowerCase();
  if (clean.length < 3) return false;
  const re = new RegExp(`(?:^|[^a-z0-9_-])${escapeRegExp(clean)}(?:$|[^a-z0-9_-])`, "i");
  return re.test(queryLower);
}

/**
 * Checks whether a single mega-skill reference path (`refPath`) legitimately matches the user prompt:
 * - For `.../subskills/<slug>/...` paths: requires `<slug>` (>= 4 chars, non-generic) to directly
 *   appear in the user prompt (never falls through to nested generic files like `glossary.md` or
 *   `common-phases.md`).
 * - For non-subskill reference paths (e.g. `references/sub/billing-invoice-reconcile.md`): requires
 *   the leaf filename stem itself (excluding directories and generic words) to have >= 2 distinct
 *   specific tokens matching the prompt, covering at least 50% of the leaf filename's specific tokens.
 */
export function matchMegaSkillReferencePath(
  queryLower: string,
  queryTokens: ReadonlySet<string>,
  refPath: string,
): { kind: "subskill" | "leaf"; identifier: string } | null {
  const normalizedPath = refPath.replaceAll("\\", "/");
  const subSkillMatch = SUBSKILL_PATH_RE.exec(normalizedPath);
  if (subSkillMatch?.[1]) {
    const slug = subSkillMatch[1].trim().toLowerCase();
    if (slug.length >= 4 && !GENERIC_SKILL_REF_TOKENS.has(slug) && matchesIdentifierInPrompt(queryLower, slug)) {
      return { kind: "subskill", identifier: slug };
    }
    return null;
  }

  const leafBase = (normalizedPath.split("/").pop() ?? "").replace(/\.md$/i, "");
  if (!leafBase) return null;

  const leafSpecificToks = new Set(
    tokenizeBilingualText(leafBase).tokens.filter(
      (t) => t.length >= 2 && !GENERIC_SKILL_REF_TOKENS.has(t),
    ),
  );
  if (leafSpecificToks.size < 2) return null;

  let distinctMatches = 0;
  for (const lt of leafSpecificToks) {
    if (queryTokens.has(lt)) {
      distinctMatches += 1;
    }
  }
  if (distinctMatches >= 2 && distinctMatches / leafSpecificToks.size >= 0.5) {
    return { kind: "leaf", identifier: leafBase };
  }
  return null;
}

function hasSpecificMegaSkillReferenceMatch(
  queryLower: string,
  queryTokens: ReadonlySet<string>,
  references: readonly string[],
): { refPath: string; kind: "subskill" | "leaf"; identifier: string } | null {
  let bestLeaf: { refPath: string; kind: "leaf"; identifier: string } | null = null;
  for (const refPath of references) {
    const m = matchMegaSkillReferencePath(queryLower, queryTokens, refPath);
    if (!m) continue;
    if (m.kind === "subskill") {
      return { refPath, kind: "subskill", identifier: m.identifier };
    }
    if (!bestLeaf) {
      bestLeaf = { refPath, kind: "leaf", identifier: m.identifier };
    }
  }
  return bestLeaf;
}

function hasDirectMegaSkillHeaderMatch(
  entry: SkillIndexEntry,
  queryLower: string,
  queryTokens: ReadonlySet<string>,
  headerBm25Score: number,
): { matched: true; via: "name" | "description" } | { matched: false } {
  const nameLower = entry.name.toLowerCase();
  if (nameLower.length >= 3 && matchesIdentifierInPrompt(queryLower, nameLower)) {
    return { matched: true, via: "name" };
  }
  const nameToks = tokenizeBilingualText(entry.name).tokens.filter(
    (t) => t.length >= 2 && !GENERIC_SKILL_REF_TOKENS.has(t),
  );
  if (
    nameToks.length > 0 &&
    (nameToks.length >= 2 || nameToks[0]!.length >= 4) &&
    nameToks.every((t) => queryTokens.has(t))
  ) {
    return { matched: true, via: "name" };
  }

  // Description-only match requires BOTH strong header-only BM25 (>= 5.5) AND >= 2 distinctive tokens
  if (headerBm25Score >= 5.5) {
    const descToks = tokenizeBilingualText(entry.description).tokens.filter(
      (t) => t.length >= 2 && !GENERIC_SKILL_REF_TOKENS.has(t),
    );
    let descMatches = 0;
    for (const dt of new Set(descToks)) {
      if (queryTokens.has(dt)) {
        descMatches += 1;
        if (descMatches >= 2) {
          return { matched: true, via: "description" };
        }
      }
    }
  }
  return { matched: false };
}

const CONTEXT_PACK_OPEN = "<context_pack>\n";
const CONTEXT_PACK_CLOSE = "\n</context_pack>";
const TURN_RECALL_OPEN = "<turn_recall>\n";
const TURN_RECALL_CLOSE = "\n</turn_recall>";
const PITFALL_HINTS_OPEN = "<known_pitfall_hints>\n";
const PITFALL_HINTS_CLOSE = "\n</known_pitfall_hints>";
const DEFAULT_CONTEXT_MEMORY_CATEGORIES: readonly MemoryCardCategory[] = ["map", "pitfall", "env"];

export interface CompilePerTurnRecallOptions {
  userPrompt: string;
  recentError?: string | null;
  targetPaths?: readonly string[];
  alreadyInjectedMemoryKeys?: ReadonlySet<string> | ReadonlyMap<string, string>;
  maxBytes?: number;
  recordHits?: boolean;
}

export interface RecalledMemoryEntry {
  cardKey: string;
  updatedAt: string;
  card: MemoryCardDetail;
  score: number;
  reasons: string[];
}

export interface RecommendedSkillEntry {
  name: string;
  injectMode: SkillInjectMode;
  score: number;
  reason: string;
  matchedReference?: string;
}

export interface CompiledPerTurnRecall {
  xml: string;
  byteSize: number;
  recalledMemories: RecalledMemoryEntry[];
  recommendedSkills: RecommendedSkillEntry[];
  recalledStateBoards?: LiveStateBoard[];
}

export interface InterceptedPitfallHint {
  cardKey: string;
  scope: MemoryCardScope;
  scopeId: string | null;
  category: "pitfall";
  key: string;
  hintLine: string;
}

export interface PitfallInterceptorStats {
  pitfallHintsQueued: number;
  pitfallHintsDrained: number;
}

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
  private pitfallHintsQueuedCount = 0;
  private pitfallHintsDrainedCount = 0;
  private readonly pitfallCardKeyByHintLine = new Map<string, string>();
  private readonly pitfallCardsCache = new Map<
    string,
    { mtimeSig: string; cards: MemoryCardDetail[] }
  >();

  private computeKnowledgeRepoMtimeSig(): string {
    const probe = (rel: string): string => {
      try {
        const st = statSync(join(this.ctx.knowledge.rootDir, rel));
        return `${st.mtimeMs}:${st.size}`;
      } catch {
        return "0";
      }
    };
    return `${probe(".git/index")}|${probe(".git/logs/HEAD")}`;
  }

  constructor(private readonly ctx: HubContext) {}

  public getPitfallInterceptorStats(): PitfallInterceptorStats {
    return {
      pitfallHintsQueued: this.pitfallHintsQueuedCount,
      pitfallHintsDrained: this.pitfallHintsDrainedCount,
    };
  }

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
        packSlugs: bot?.skillPacks ?? [],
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

  private resolveSessionMemoryVisibility(session: SessionRecord): {
    botSlug: string | null;
    projectSlug: string | null;
    packSlugs: string[];
  } {
    const bot = this.ctx.orchestrator.getBot(session.botId);
    const botSlug = bot?.slug ?? null;

    let effectiveProjectId = session.projectId ?? null;
    if (!effectiveProjectId && session.worktreeId) {
      try {
        const wt = this.ctx.orchestrator
          .listWorktrees({})
          .find((item) => item.id === session.worktreeId);
        if (wt?.projectId) effectiveProjectId = wt.projectId;
      } catch {
        // Ignore worktree lookup errors
      }
    }
    if (!effectiveProjectId && bot?.defaultProjectId) {
      effectiveProjectId = bot.defaultProjectId;
    }

    let projectSlug: string | null = null;
    if (effectiveProjectId) {
      try {
        projectSlug = this.ctx.services.memory.resolveProjectScope(effectiveProjectId, {
          requireKnownProject: false,
        }).slug;
      } catch {
        projectSlug = null;
      }
    }

    const packSlugs = [
      ...new Set(
        (bot?.skillPacks ?? [])
          .map((p) => p.trim())
          .filter(Boolean)
          .map((p) => toBotSlug(p)),
      ),
    ];

    return { botSlug, projectSlug, packSlugs };
  }

  private listVisibleMemoryCardsForSession(
    session: SessionRecord,
    category?: MemoryCardCategory,
  ): MemoryCardDetail[] {
    const { botSlug, projectSlug, packSlugs } = this.resolveSessionMemoryVisibility(session);
    if (category === "pitfall") {
      const cacheKey = `${botSlug ?? ""}|${projectSlug ?? ""}|${packSlugs.join(",")}`;
      const mtimeSig = this.computeKnowledgeRepoMtimeSig();
      const cached = this.pitfallCardsCache.get(cacheKey);
      if (cached && cached.mtimeSig === mtimeSig) {
        return cached.cards;
      }
      const cards: MemoryCardDetail[] = [];
      if (botSlug) {
        cards.push(
          ...this.ctx.knowledge.memory.listCards({
            scope: "bot",
            botSlug,
            category: "pitfall",
            includeExpired: false,
          }),
        );
      }
      if (projectSlug) {
        cards.push(
          ...this.ctx.knowledge.memory.listCards({
            scope: "project",
            projectSlug,
            category: "pitfall",
            includeExpired: false,
          }),
        );
      }
      if (packSlugs.length > 0) {
        cards.push(
          ...this.ctx.knowledge.memory.listCards({
            scope: "pack",
            packSlugs,
            category: "pitfall",
            includeExpired: false,
          }),
        );
      }
      cards.push(
        ...this.ctx.knowledge.memory.listCards({
          scope: "global",
          category: "pitfall",
          includeExpired: false,
        }),
      );
      if (this.pitfallCardsCache.size > 64) {
        this.pitfallCardsCache.clear();
      }
      this.pitfallCardsCache.set(cacheKey, { mtimeSig, cards });
      return cards;
    }

    const cards: MemoryCardDetail[] = [];

    if (botSlug) {
      cards.push(
        ...this.ctx.knowledge.memory.listCards({
          scope: "bot",
          botSlug,
          category,
          includeExpired: false,
        }),
      );
    }
    if (projectSlug) {
      cards.push(
        ...this.ctx.knowledge.memory.listCards({
          scope: "project",
          projectSlug,
          category,
          includeExpired: false,
        }),
      );
    }
    if (packSlugs.length > 0) {
      cards.push(
        ...this.ctx.knowledge.memory.listCards({
          scope: "pack",
          packSlugs,
          category,
          includeExpired: false,
        }),
      );
    }
    cards.push(
      ...this.ctx.knowledge.memory.listCards({
        scope: "global",
        category,
        includeExpired: false,
      }),
    );

    return cards;
  }

  private isCardAlreadyInjected(
    alreadyInjected: ReadonlySet<string> | ReadonlyMap<string, string> | undefined,
    cardKey: string,
    updatedAt: string,
  ): boolean {
    if (!alreadyInjected) return false;
    if (alreadyInjected instanceof Map) {
      return alreadyInjected.get(cardKey) === updatedAt;
    }
    const asSet = alreadyInjected as ReadonlySet<string>;
    return asSet.has(`${cardKey}@${updatedAt}`) || asSet.has(cardKey);
  }

  private renderRecalledMemoriesSection(
    recalled: readonly RecalledMemoryEntry[],
    maxBytes: number,
  ): string {
    if (recalled.length === 0 || maxBytes < 64) return "";
    const open = "<recalled_memories>\n";
    const close = "\n</recalled_memories>";
    const innerBudget = maxBytes - Buffer.byteLength(open + close, "utf-8");
    if (innerBudget <= 32) return "";

    const blocks: string[] = [];
    let used = 0;

    for (const entry of recalled) {
      const c = entry.card;
      const scopeRef = c.scope === "pack" && c.scopeId ? `pack:${c.scopeId}` : c.scope;
      const safeSummary = redactAllSecrets(c.summary);
      const reasonTag = entry.reasons.length > 0 ? ` (${entry.reasons.slice(0, 2).join(", ")})` : "";
      const header = `- [${scopeRef}:${c.category}/${c.key}]${reasonTag} ${safeSummary}`;

      const sep = blocks.length > 0 ? 1 : 0;
      const remaining = innerBudget - used - sep;
      if (remaining <= 16) break;

      const headerBytes = Buffer.byteLength(header, "utf-8");
      if (headerBytes > remaining) {
        if (blocks.length === 0) {
          blocks.push(clipTextBlock(header, remaining));
        }
        break;
      }

      const safeBody = redactAllSecrets(c.content.replace(/\r\n/g, "\n").trim());
      const bodyRoom = Math.min(420, remaining - headerBytes - 3);
      let block = header;
      if (safeBody && bodyRoom > 24 && safeBody.toLowerCase() !== safeSummary.toLowerCase()) {
        const snippet = clipTextBlock(safeBody, bodyRoom);
        if (snippet) {
          block = `${header}\n  ${snippet.replace(/\n/g, "\n  ")}`;
        }
      }

      const blockBytes = Buffer.byteLength(block, "utf-8") + sep;
      if (used + blockBytes <= innerBudget) {
        blocks.push(block);
        used += blockBytes;
      } else if (used + headerBytes + sep <= innerBudget) {
        blocks.push(header);
        used += headerBytes + sep;
      } else {
        break;
      }
    }

    if (blocks.length === 0) return "";
    return `${open}${blocks.join("\n")}${close}`;
  }

  private renderRecommendedSkillsSection(
    recommended: readonly RecommendedSkillEntry[],
    inlineBodies: ReadonlyMap<string, string>,
    maxBytes: number,
  ): string {
    if (recommended.length === 0 || maxBytes < 64) return "";
    const open = "<recommended_skills>\n";
    const close = "\n</recommended_skills>";
    const innerBudget = maxBytes - Buffer.byteLength(open + close, "utf-8");
    if (innerBudget <= 32) return "";

    const blocks: string[] = [];
    let used = 0;

    for (const item of recommended) {
      const refHint = item.matchedReference ? ` [ref: ${item.matchedReference}]` : "";
      const safeReason = redactAllSecrets(item.reason);
      const inlineBody = inlineBodies.get(item.name);

      let entry: string;
      if (inlineBody && (item.injectMode === "summary" || item.injectMode === "full")) {
        const header = `- \`${item.name}\` (${safeReason}${refHint}):`;
        const sep = blocks.length > 0 ? 1 : 0;
        const remaining = innerBudget - used - sep;
        const headerBytes = Buffer.byteLength(header, "utf-8");
        const bodyBudget = Math.min(
          PER_TURN_SKILL_INLINE_MAX_BYTES,
          Math.max(0, remaining - headerBytes - 3),
        );
        if (bodyBudget > 48) {
          const clipped = clipTextBlock(redactAllSecrets(inlineBody), bodyBudget);
          entry = `${header}\n  ${clipped.replace(/\n/g, "\n  ")}`;
        } else {
          entry = `- \`${item.name}\`: ${safeReason}${refHint} — load via nous_knowledge_load_skill`;
        }
      } else {
        entry = `- \`${item.name}\`: ${safeReason}${refHint} — load via nous_knowledge_load_skill`;
      }

      const sep = blocks.length > 0 ? 1 : 0;
      const entryBytes = Buffer.byteLength(entry, "utf-8") + sep;
      if (used + entryBytes <= innerBudget) {
        blocks.push(entry);
        used += entryBytes;
      } else if (blocks.length === 0) {
        blocks.push(clipTextBlock(entry, innerBudget));
        break;
      } else {
        break;
      }
    }

    if (blocks.length === 0) return "";
    return `${open}${blocks.join("\n")}${close}`;
  }

  private renderStateBoardsSection(
    boards: readonly LiveStateBoard[],
    maxBytes: number,
  ): string {
    if (boards.length === 0 || maxBytes < 64) return "";
    const open = "<live_state_boards>\n";
    const close = "\n</live_state_boards>";
    const innerBudget = maxBytes - Buffer.byteLength(open + close, "utf-8");
    if (innerBudget <= 32) return "";

    const blocks: string[] = [];
    let used = 0;

    for (const b of boards) {
      const scopeRef = b.scope === "global" ? "global" : `${b.scope}:${b.scopeId}`;
      const safeSummary = redactAllSecrets(b.summary);
      const header = `- [${scopeRef}/${b.key}] ${safeSummary}`;
      const sep = blocks.length > 0 ? 1 : 0;
      const remaining = innerBudget - used - sep;
      if (remaining <= 16) break;

      const headerBytes = Buffer.byteLength(header, "utf-8");
      if (headerBytes > remaining) {
        if (blocks.length === 0) {
          blocks.push(clipTextBlock(header, remaining));
        }
        break;
      }

      const safeBody = redactAllSecrets(b.content.replace(/\s+/g, " ").trim());
      const bodyRoom = Math.min(180, remaining - headerBytes - 3);
      let entry = header;
      if (safeBody && bodyRoom > 24 && safeBody.toLowerCase() !== safeSummary.toLowerCase()) {
        const snippet = clipTextBlock(safeBody, bodyRoom);
        if (snippet) {
          entry = `${header}\n  ${snippet}`;
        }
      }

      const entryBytes = Buffer.byteLength(entry, "utf-8") + sep;
      if (used + entryBytes <= innerBudget) {
        blocks.push(entry);
        used += entryBytes;
      } else if (used + headerBytes + sep <= innerBudget) {
        blocks.push(header);
        used += headerBytes + sep;
      } else {
        break;
      }
    }

    if (blocks.length === 0) return "";
    return `${open}${blocks.join("\n")}${close}`;
  }

  /**
   * Pure 0-LLM, < 15ms per-turn JIT active recall & skill auto-router running for ALL
   * non-ephemeral sessions (root AND child) on EVERY turn (Turn 1 and Turn 2+).
   * Designed strictly for `payload.ephemeralContext` (NEVER mutates `systemPrompt`, preserving KV cache).
   */
  public compilePerTurnRecallContext(
    session: SessionRecord,
    opts: CompilePerTurnRecallOptions,
  ): CompiledPerTurnRecall {
    if (!session || session.id.startsWith("ephem_")) {
      return { xml: "", byteSize: 0, recalledMemories: [], recommendedSkills: [] };
    }

    const userPrompt = (opts.userPrompt ?? "").trim();
    const recentError = (opts.recentError ?? "").trim();
    const queryText = [userPrompt, recentError].filter(Boolean).join("\n").trim();
    if (!queryText) {
      return { xml: "", byteSize: 0, recalledMemories: [], recommendedSkills: [] };
    }

    const maxBytes = Math.max(
      256,
      Math.min(PER_TURN_RECALL_MAX_BYTES, Math.trunc(opts.maxBytes ?? PER_TURN_RECALL_MAX_BYTES)),
    );
    const wrapperBytes = Buffer.byteLength(TURN_RECALL_OPEN + TURN_RECALL_CLOSE, "utf-8");
    const totalInnerBudget = Math.max(128, maxBytes - wrapperBytes);

    const queryLower = queryText.toLowerCase();
    const errorOrPrompt = recentError || userPrompt;
    const queryTokens = new Set(extractQueryTokens(queryText).tokens);

    const targetPathSet = new Set<string>();
    for (const p of opts.targetPaths ?? []) {
      const clean = p.trim();
      if (clean) targetPathSet.add(clean);
    }
    for (const p of extractTargetPathsFromPrompt(userPrompt)) {
      targetPathSet.add(p);
    }
    const targetPaths = [...targetPathSet];

    // 1. Memory Auto-Recall (Top-3 high-confidence cards)
    const botTarget = this.ctx.services.knowledge.resolveSessionBotTarget(session.id);
    const hybridHits = this.ctx.services.knowledgeIndex
      ? this.ctx.services.knowledgeIndex.hybridSearchSync(queryText, botTarget, {
          limit: 30,
          docKinds: ["memory", "skill", "skill_ref"],
        })
      : [];
    const hybridMemScoreByChunkId = new Map<string, { score: number; reasons: string[] }>();
    const hybridSkillHitByName = new Map<string, (typeof hybridHits)[number]>();
    for (const hit of hybridHits) {
      if (hit.kind === "memory" && hit.chunkId) {
        const sigReasons: string[] = [];
        if (hit.signals?.vectorRank !== undefined) sigReasons.push("vector");
        if (hit.signals?.entityRank !== undefined) sigReasons.push("entity");
        if (hit.signals?.aliasExpanded) sigReasons.push("alias");
        hybridMemScoreByChunkId.set(hit.chunkId, { score: hit.score, reasons: sigReasons });
      } else if (hit.kind === "skill") {
        hybridSkillHitByName.set(hit.name, hit);
      }
    }

    const visibleCards = this.listVisibleMemoryCardsForSession(session);
    const candidateCards: Array<{ card: MemoryCardDetail; cardKey: string }> = [];
    for (const card of visibleCards) {
      const cardKey = buildMemoryCardStatKey(card.scope, card.scopeId, card.category, card.key);
      if (this.isCardAlreadyInjected(opts.alreadyInjectedMemoryKeys, cardKey, card.updatedAt)) {
        continue;
      }
      candidateCards.push({ card, cardKey });
    }

    const recalledMemories: RecalledMemoryEntry[] = [];
    if (candidateCards.length > 0) {
      const bm25Docs: KnowledgeSearchDocument[] = candidateCards.map(({ card, cardKey }) => ({
        kind: "memory",
        name: cardKey,
        source: card.scope,
        path: card.relativePath,
        description: `${card.category}/${card.key} ${card.summary}`,
        body: card.content,
        ...(card.triggers ? { triggers: card.triggers } : {}),
      }));
      const bm25Hits = searchKnowledgeIndex(queryText, bm25Docs, {
        limit: Math.min(candidateCards.length, 50),
      });
      const bm25ScoreByKey = new Map(bm25Hits.map((h) => [h.name, h.score]));

      const scopeRank: Record<MemoryCardScope, number> = {
        bot: 0,
        project: 1,
        pack: 2,
        global: 3,
      };
      const normalizedStage = session.stageTag?.trim().toLowerCase() || null;

      const scoredCards: RecalledMemoryEntry[] = [];
      for (const { card, cardKey } of candidateCards) {
        // Negative keywords hard-exclude the card
        const negs = card.triggers?.negativeKeywords ?? [];
        if (
          negs.some((nk) => {
            const clean = nk.trim().toLowerCase();
            return clean.length > 0 && queryLower.includes(clean);
          })
        ) {
          continue;
        }

        let score = bm25ScoreByKey.get(cardKey) ?? 0;
        const reasons: string[] = [];
        if (score >= 2.0) {
          reasons.push("bm25");
        }

        // Hybrid RRF boost (alias expansion + entity 1-hop graph + cached vector cosine)
        const chunkId = `mem:${card.scope}:${card.scopeId ?? ""}:${card.category}:${card.key}`;
        const hybridMem = hybridMemScoreByChunkId.get(chunkId);
        if (hybridMem && hybridMem.score > 0) {
          const hybridContribution = Math.min(8.0, hybridMem.score * 0.45);
          if (score < hybridContribution) {
            score = hybridContribution;
          } else {
            score += Math.min(3.0, hybridMem.score * 0.15);
          }
          for (const r of hybridMem.reasons) {
            if (!reasons.includes(r)) reasons.push(r);
          }
          if (reasons.length === 0) reasons.push("hybrid");
        }

        // Trigger keywords
        let kwMatches = 0;
        for (const kw of card.triggers?.keywords ?? []) {
          const clean = kw.trim().toLowerCase();
          if (!clean) continue;
          if (queryLower.includes(clean)) {
            kwMatches += 1;
          } else {
            const kwToks = tokenizeBilingualText(clean).tokens;
            if (kwToks.length > 0 && kwToks.every((t) => queryTokens.has(t))) {
              kwMatches += 1;
            }
          }
        }
        if (kwMatches > 0) {
          score += Math.min(13.5, kwMatches * 4.5);
          reasons.push("keyword");
        }

        // Trigger commands
        let cmdMatches = 0;
        for (const cmd of card.triggers?.commands ?? []) {
          const clean = cmd.trim().toLowerCase();
          if (clean && queryLower.includes(clean)) {
            cmdMatches += 1;
          }
        }
        if (cmdMatches > 0) {
          score += Math.min(10, cmdMatches * 5.0);
          reasons.push("command");
        }

        // Trigger errorRegex
        let regexMatched = false;
        for (const pat of card.triggers?.errorRegex ?? []) {
          const re = compileSafeRegex(pat, "i");
          if (re && re.test(errorOrPrompt)) {
            regexMatched = true;
            break;
          }
        }
        if (regexMatched) {
          score += 8.0;
          reasons.push("errorRegex");
        }

        // pathGlobs match
        if (targetPaths.length > 0 && card.pathGlobs && card.pathGlobs.length > 0) {
          let exact = false;
          let matchedAny = false;
          for (const glob of card.pathGlobs) {
            if (targetPaths.some((tp) => matchesMemoryPathGlob(tp, glob))) {
              matchedAny = true;
              if (!/[*?[\]{}]/.test(glob)) exact = true;
            }
          }
          if (matchedAny) {
            score += exact ? 6.5 : 5.0;
            reasons.push("pathGlob");
          }
        }

        // stageTags boost (only amplifies cards that already have query/trigger/path signal)
        if (
          score > 0 &&
          normalizedStage &&
          card.stageTags &&
          card.stageTags.includes(normalizedStage)
        ) {
          score += 2.0;
          reasons.push(`stage:${normalizedStage}`);
        }

        if (score >= 3.2) {
          scoredCards.push({
            cardKey,
            updatedAt: card.updatedAt,
            card,
            score: Math.round(score * 1000) / 1000,
            reasons,
          });
        }
      }

      scoredCards.sort((a, b) => {
        if (b.score !== a.score) return b.score - a.score;
        const sr = scopeRank[a.card.scope] - scopeRank[b.card.scope];
        if (sr !== 0) return sr;
        const dt = b.card.updatedAt.localeCompare(a.card.updatedAt);
        if (dt !== 0) return dt;
        return a.cardKey.localeCompare(b.cardKey);
      });

      const topMemories = scoredCards.slice(0, PER_TURN_RECALL_MAX_MEMORIES);
      for (const entry of topMemories) {
        recalledMemories.push(entry);
        if (opts.recordHits !== false) {
          try {
            this.ctx.orchestrator.recordMemoryCardHit({
              scope: entry.card.scope,
              scopeId: entry.card.scopeId,
              category: entry.card.category,
              key: entry.card.key,
            });
          } catch {
            // Hit stats are best-effort
          }
        }
      }
    }

    // 2. Skill Auto-Router (Top-1..2 high-confidence L3 skills)
    const visibleSkills: SkillIndexEntry[] = this.ctx.knowledge.listSkillIndex(botTarget);
    const recommendedSkills: RecommendedSkillEntry[] = [];
    const inlineSkillBodies = new Map<string, string>();

    if (visibleSkills.length > 0) {
      const skillDocs: KnowledgeSearchDocument[] = visibleSkills.map((s) => ({
        kind: "skill",
        name: s.name,
        source: s.source,
        path: s.path,
        description: s.description,
        references: s.references ?? [],
        ...(s.triggers ? { triggers: s.triggers } : {}),
      }));
      const bm25SkillHits = searchKnowledgeIndex(queryText, skillDocs, {
        limit: Math.min(visibleSkills.length, 30),
      });
      const bm25BySkill = new Map(bm25SkillHits.map((h) => [h.name, h]));

      // Header-only BM25 (name + description + triggers, excluding references/body) for mega-skill guard
      const hasAnyMegaSkill = visibleSkills.some(
        (s) => (s.referenceCount ?? s.references?.length ?? 0) > MEGA_SKILL_REFERENCE_THRESHOLD,
      );
      const headerBm25BySkill = hasAnyMegaSkill
        ? new Map(
            searchKnowledgeIndex(
              queryText,
              visibleSkills.map((s) => ({
                kind: "skill" as const,
                name: s.name,
                source: s.source,
                path: s.path,
                description: s.description,
                ...(s.triggers ? { triggers: s.triggers } : {}),
              })),
              { limit: Math.min(visibleSkills.length, 30) },
            ).map((h) => [h.name, h]),
          )
        : bm25BySkill;

      const scoredSkills: Array<RecommendedSkillEntry & { hasExplicitTrigger: boolean }> = [];
      for (const entry of visibleSkills) {
        const trig = entry.triggers;
        if (
          trig?.negativeKeywords?.some((nk) => {
            const clean = nk.trim().toLowerCase();
            return clean.length > 0 && queryLower.includes(clean);
          })
        ) {
          continue;
        }

        const bm25Hit = bm25BySkill.get(entry.name);
        const headerBm25Hit = headerBm25BySkill.get(entry.name);
        const hybridSkillHit = hybridSkillHitByName.get(entry.name);
        const refCount = entry.referenceCount ?? entry.references?.length ?? 0;
        const isMegaSkill = refCount > MEGA_SKILL_REFERENCE_THRESHOLD;
        // For mega-skills (> 50 refs), NEVER let generic `skill_ref` prose/glossary body hits
        // inflate the baseline score before passing the strict mega-skill guard.
        let score = isMegaSkill
          ? (headerBm25Hit?.score ?? 0)
          : Math.max(
              bm25Hit?.score ?? 0,
              hybridSkillHit ? Math.min(7.5, hybridSkillHit.score * 0.4) : 0,
            );
        const reasonParts: string[] = [];
        let hasExplicitTrigger = false;

        if (trig?.keywords?.length) {
          const matchedKws: string[] = [];
          for (const kw of trig.keywords) {
            const clean = kw.trim().toLowerCase();
            if (!clean) continue;
            if (queryLower.includes(clean)) {
              matchedKws.push(kw);
            } else {
              const kwToks = tokenizeBilingualText(clean).tokens;
              if (kwToks.length > 0 && kwToks.every((t) => queryTokens.has(t))) {
                matchedKws.push(kw);
              }
            }
          }
          if (matchedKws.length > 0) {
            score += Math.min(15, matchedKws.length * 5.0);
            hasExplicitTrigger = true;
            reasonParts.push(`matched keyword "${matchedKws[0]}"`);
          }
        }

        if (trig?.commands?.length) {
          const matchedCmd = trig.commands.find((c) => {
            const clean = c.trim().toLowerCase();
            return clean.length > 0 && queryLower.includes(clean);
          });
          if (matchedCmd) {
            score += 6.0;
            hasExplicitTrigger = true;
            reasonParts.push(`matched command "${matchedCmd}"`);
          }
        }

        if (trig?.fileGlobs?.length && targetPaths.length > 0) {
          const matchedGlob = trig.fileGlobs.find((g) =>
            targetPaths.some((tp) => matchesMemoryPathGlob(tp, g)),
          );
          if (matchedGlob) {
            score += 5.0;
            hasExplicitTrigger = true;
            reasonParts.push(`matched fileGlob "${matchedGlob}"`);
          }
        }

        if (trig?.errorPatterns?.length) {
          const matchedPat = trig.errorPatterns.find((p) => {
            const re = compileSafeRegex(p, "i");
            return Boolean(re && re.test(errorOrPrompt));
          });
          if (matchedPat) {
            score += 8.0;
            hasExplicitTrigger = true;
            reasonParts.push(`matched error pattern`);
          }
        }

        // Stricter Mega-skill false-positive guard (refCount > 50):
        // Require at least one of:
        // 1. Explicit trigger match (keywords, commands, fileGlobs, errorPatterns), OR
        // 2. Direct skill name match or strong header-only BM25 description match, OR
        // 3. Specific non-generic sub-skill directory slug (`references/subskills/<slug>/...`,
        //    slug >= 4 chars) directly in the user prompt (or specific multi-token leaf ref stem).
        // Generic `skill_ref` prose/glossary body token overlap alone NEVER injects a mega-skill.
        let verifiedMatchedRef = isMegaSkill ? undefined : bm25Hit?.matchedReferences?.[0];
        if (isMegaSkill && !hasExplicitTrigger) {
          const headerBm25Score = headerBm25Hit?.score ?? 0;
          const headerMatch = hasDirectMegaSkillHeaderMatch(
            entry,
            queryLower,
            queryTokens,
            headerBm25Score,
          );
          const candidateRefs = [
            ...(bm25Hit?.matchedReferences ?? []),
            ...(hybridSkillHit?.matchedReferences ?? []),
            ...(entry.references ?? []),
          ];
          const specificRef = hasSpecificMegaSkillReferenceMatch(
            queryLower,
            queryTokens,
            candidateRefs,
          );
          if (!headerMatch.matched && !specificRef) {
            continue;
          }
          if (headerMatch.matched && headerMatch.via === "name") {
            score = Math.max(score, 8.5);
            if (reasonParts.length === 0) {
              reasonParts.push(`matched skill name "${entry.name}"`);
            }
          }
          if (specificRef) {
            verifiedMatchedRef = specificRef.refPath;
            score = Math.max(score, specificRef.kind === "subskill" ? 8.0 : 5.5);
            if (reasonParts.length === 0) {
              reasonParts.push(
                specificRef.kind === "subskill"
                  ? `matched sub-skill "${specificRef.identifier}"`
                  : `matched specific reference "${specificRef.refPath}"`,
              );
            }
          }
        } else if (isMegaSkill && hasExplicitTrigger) {
          const candidateRefs = [
            ...(bm25Hit?.matchedReferences ?? []),
            ...(hybridSkillHit?.matchedReferences ?? []),
          ];
          const specificRef = hasSpecificMegaSkillReferenceMatch(
            queryLower,
            queryTokens,
            candidateRefs,
          );
          if (specificRef) {
            verifiedMatchedRef = specificRef.refPath;
          }
        }

        const fallbackBm25Hit = isMegaSkill ? headerBm25Hit : bm25Hit;
        if (reasonParts.length === 0 && fallbackBm25Hit && fallbackBm25Hit.score >= 4.5) {
          const descPreview =
            entry.description.length > 96
              ? `${entry.description.slice(0, 93)}...`
              : entry.description;
          reasonParts.push(descPreview);
        }

        if (score >= 4.5 && reasonParts.length > 0) {
          const injectMode: SkillInjectMode = trig?.injectMode ?? "hint";
          scoredSkills.push({
            name: entry.name,
            injectMode,
            score: Math.round(score * 1000) / 1000,
            reason: reasonParts.join("; "),
            ...(verifiedMatchedRef ? { matchedReference: verifiedMatchedRef } : {}),
            hasExplicitTrigger,
          });
        }
      }

      scoredSkills.sort((a, b) => b.score - a.score || a.name.localeCompare(b.name));
      for (const item of scoredSkills.slice(0, PER_TURN_RECALL_MAX_SKILLS)) {
        if (
          (item.injectMode === "summary" || item.injectMode === "full") &&
          (item.score >= 6.5 || item.hasExplicitTrigger)
        ) {
          try {
            const loaded = this.ctx.knowledge.loadSkill(item.name, botTarget);
            if (loaded?.body?.trim()) {
              inlineSkillBodies.set(
                item.name,
                clipTextBlock(loaded.body, PER_TURN_SKILL_INLINE_MAX_BYTES),
              );
            }
          } catch {
            // Fall back to hint mode if skill load fails
          }
        }
        const { hasExplicitTrigger: _flag, ...pubItem } = item;
        recommendedSkills.push(pubItem);
      }
    }

    // 2.5 Matching non-expired Live State Boards (reserved <= 512B slice, never touches Git memory!)
    const recalledStateBoards = this.ctx.services.stateBoards
      ? this.ctx.services.stateBoards.selectRelevantBoardsForSession(session, queryText, {
          maxBoards: 2,
        })
      : [];

    if (
      recalledMemories.length === 0 &&
      recommendedSkills.length === 0 &&
      recalledStateBoards.length === 0
    ) {
      return {
        xml: "",
        byteSize: 0,
        recalledMemories: [],
        recommendedSkills: [],
        recalledStateBoards: [],
      };
    }

    // 3. Budgeted section assembly (<= 2560 UTF-8 bytes) with mandatory final secret redaction
    const sections: string[] = [];
    const boardReserve =
      recalledStateBoards.length > 0
        ? Math.min(PER_TURN_STATE_BOARDS_MAX_BYTES, Math.floor(totalInnerBudget * 0.22))
        : 0;
    const coreBudget = Math.max(128, totalInnerBudget - boardReserve);
    const hasBoth = recalledMemories.length > 0 && recommendedSkills.length > 0;
    const memBudget = hasBoth ? Math.floor(coreBudget * 0.58) : coreBudget;
    const memBlock = this.renderRecalledMemoriesSection(recalledMemories, memBudget);
    let usedInner = 0;
    if (memBlock) {
      sections.push(memBlock);
      usedInner += Buffer.byteLength(memBlock, "utf-8");
    }

    const skillRemaining =
      totalInnerBudget - boardReserve - usedInner - (sections.length > 0 ? 1 : 0);
    const skillBlock = this.renderRecommendedSkillsSection(
      recommendedSkills,
      inlineSkillBodies,
      skillRemaining,
    );
    if (skillBlock) {
      sections.push(skillBlock);
      usedInner += Buffer.byteLength(skillBlock, "utf-8") + (sections.length > 1 ? 1 : 0);
    }

    if (recalledStateBoards.length > 0) {
      const boardRemaining = Math.min(
        PER_TURN_STATE_BOARDS_MAX_BYTES,
        totalInnerBudget - usedInner - (sections.length > 0 ? 1 : 0),
      );
      const boardBlock = this.renderStateBoardsSection(recalledStateBoards, boardRemaining);
      if (boardBlock) {
        sections.push(boardBlock);
      }
    }

    if (sections.length === 0) {
      return {
        xml: "",
        byteSize: 0,
        recalledMemories: [],
        recommendedSkills: [],
        recalledStateBoards: [],
      };
    }

    let innerBody = redactAllSecrets(sections.join("\n"));
    if (Buffer.byteLength(innerBody, "utf-8") > totalInnerBudget) {
      innerBody = clipTextBlock(innerBody, totalInnerBudget);
    }
    const xml = `${TURN_RECALL_OPEN}${innerBody}${TURN_RECALL_CLOSE}`;
    return {
      xml,
      byteSize: Buffer.byteLength(xml, "utf-8"),
      recalledMemories,
      recommendedSkills,
      ...(recalledStateBoards.length > 0 ? { recalledStateBoards } : {}),
    };
  }

  /**
   * Mid-Turn Reactive Pitfall Interceptor (< 2ms, 0-LLM):
   * Matches a failing `tool_result` (redacted) against visible `pitfall` memory cards via
   * `triggers.errorRegex` or strong BM25 error-signature match, and queues a compact one-shot hint
   * into `ctx.pendingPitfallHints` for automatic drainage into the next turn's `ephemeralContext`.
   */
  public interceptToolErrorPitfall(
    sessionId: string,
    toolOutput: string,
    toolName?: string,
  ): InterceptedPitfallHint | null {
    if (!sessionId || sessionId.startsWith("ephem_")) return null;
    const rawTrimmed = toolOutput.trim();
    if (!rawTrimmed) return null;
    if (isIntentionalCancellationError(rawTrimmed)) return null;

    const session = this.ctx.orchestrator.getSession(sessionId);
    if (!session) return null;

    const redactedError = redactAllSecrets(rawTrimmed).slice(0, 1200);
    if (!redactedError.trim()) return null;
    const errorLower = redactedError.toLowerCase();

    const hintedSet = this.ctx.hintedPitfallKeysBySession.get(sessionId);
    const pitfallCards = this.listVisibleMemoryCardsForSession(session, "pitfall");
    if (pitfallCards.length === 0) return null;

    const eligible: Array<{ card: MemoryCardDetail; cardKey: string }> = [];
    for (const card of pitfallCards) {
      const cardKey = buildMemoryCardStatKey(card.scope, card.scopeId, card.category, card.key);
      if (hintedSet?.has(cardKey)) continue;
      const negs = card.triggers?.negativeKeywords ?? [];
      if (
        negs.some((nk) => {
          const clean = nk.trim().toLowerCase();
          return clean.length > 0 && errorLower.includes(clean);
        })
      ) {
        continue;
      }
      eligible.push({ card, cardKey });
    }
    if (eligible.length === 0) return null;

    // 1. Fast regex match via triggers.errorRegex (highest priority)
    let matched: { card: MemoryCardDetail; cardKey: string; score: number } | null = null;
    for (const item of eligible) {
      for (const pat of item.card.triggers?.errorRegex ?? []) {
        const re = compileSafeRegex(pat, "i");
        if (re && re.test(redactedError)) {
          matched = { ...item, score: 100 };
          break;
        }
      }
      if (matched) break;
    }

    // 2. Fallback: strong BM25 error-signature match against pitfall cards
    if (!matched) {
      const queryInput = [toolName?.trim() ?? "", redactedError.slice(0, 500)]
        .filter(Boolean)
        .join(" ");
      const docs: KnowledgeSearchDocument[] = eligible.map(({ card, cardKey }) => ({
        kind: "memory",
        name: cardKey,
        source: card.scope,
        description: `${card.key} ${card.summary}`,
        body: card.content,
        ...(card.triggers ? { triggers: card.triggers } : {}),
      }));
      const hits = searchKnowledgeIndex(queryInput, docs, { limit: 1 });
      const top = hits[0];
      if (top && top.score >= 6.0 && top.matchedTerms.length >= 2) {
        const found = eligible.find((e) => e.cardKey === top.name);
        if (found) {
          matched = { ...found, score: top.score };
        }
      }
    }

    if (!matched) return null;

    const { card, cardKey } = matched;
    const scopeRef = card.scope === "pack" && card.scopeId ? `pack:${card.scopeId}` : card.scope;
    const safeSummary = redactAllSecrets(card.summary).replace(/\s+/g, " ").trim();
    const compactFix = clipTextBlock(
      redactAllSecrets(card.content).replace(/\s+/g, " ").trim(),
      200,
    );
    const hintLine = redactAllSecrets(
      compactFix && compactFix.toLowerCase() !== safeSummary.toLowerCase()
        ? `[KNOWN_PITFALL_HINT: ${scopeRef}:${card.category}/${card.key}] ${safeSummary} — ${compactFix}`
        : `[KNOWN_PITFALL_HINT: ${scopeRef}:${card.category}/${card.key}] ${safeSummary}`,
    );

    let sessionHinted = this.ctx.hintedPitfallKeysBySession.get(sessionId);
    if (!sessionHinted) {
      sessionHinted = new Set<string>();
      this.ctx.hintedPitfallKeysBySession.set(sessionId, sessionHinted);
    }
    sessionHinted.add(cardKey);

    let pending = this.ctx.pendingPitfallHints.get(sessionId);
    if (!pending) {
      pending = [];
      this.ctx.pendingPitfallHints.set(sessionId, pending);
    }
    if (pending.length >= PITFALL_HINTS_MAX_PENDING) {
      const removed = pending.shift();
      if (removed) this.pitfallCardKeyByHintLine.delete(removed);
    }
    pending.push(hintLine);
    this.pitfallCardKeyByHintLine.set(hintLine, cardKey);
    this.pitfallHintsQueuedCount += 1;

    try {
      this.ctx.orchestrator.recordMemoryCardHit({
        scope: card.scope,
        scopeId: card.scopeId,
        category: card.category,
        key: card.key,
      });
    } catch {
      // Hit stat recording is best-effort
    }

    this.ctx.broadcastUi({
      scope: "ephemeral",
      event: {
        kind: "pitfall_hint_queued",
        sessionId,
        cardKey,
        scope: card.scope,
        key: card.key,
        createdAt: Date.now(),
      },
    });

    return {
      cardKey,
      scope: card.scope,
      scopeId: card.scopeId,
      category: "pitfall",
      key: card.key,
      hintLine,
    };
  }

  /**
   * Drains queued one-shot pitfall hints for `sessionId` into a compact, secret-redacted
   * `<known_pitfall_hints>` block for injection into the next turn's `ephemeralContext`.
   */
  public drainPendingPitfallHintsXml(sessionId: string): {
    xml: string;
    drainedHints: string[];
    drainedCardKeys: string[];
  } {
    const pending = this.ctx.pendingPitfallHints.get(sessionId);
    if (!pending || pending.length === 0) {
      return { xml: "", drainedHints: [], drainedCardKeys: [] };
    }
    const drainedHints = [...pending];
    const drainedCardKeys = drainedHints
      .map((h) => this.pitfallCardKeyByHintLine.get(h))
      .filter((k): k is string => Boolean(k));
    for (const h of drainedHints) {
      this.pitfallCardKeyByHintLine.delete(h);
    }
    this.ctx.pendingPitfallHints.delete(sessionId);
    this.pitfallHintsDrainedCount += drainedHints.length;

    const wrapperBytes = Buffer.byteLength(PITFALL_HINTS_OPEN + PITFALL_HINTS_CLOSE, "utf-8");
    const innerBudget = Math.max(128, PITFALL_HINTS_MAX_BYTES - wrapperBytes);
    const body = clipTextBlock(
      redactAllSecrets(drainedHints.map((h) => `- ${h}`).join("\n")),
      innerBudget,
    );
    if (!body) {
      return { xml: "", drainedHints, drainedCardKeys };
    }
    return {
      xml: `${PITFALL_HINTS_OPEN}${body}${PITFALL_HINTS_CLOSE}`,
      drainedHints,
      drainedCardKeys,
    };
  }
}
