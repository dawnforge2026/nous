import type {
  ProjectRecord,
  SessionWorkspaceOrigin,
  SessionWorktreeRecord,
  WorktreeRecord,
} from "@nous/protocol";
import type { OrchestratorContext } from "./context.js";
import { GuardrailError, type NodeRecord, type SessionRecord } from "./types.js";

export interface UpsertSessionWorktreeParams {
  sessionId: string;
  nodeId: string;
  repoPath: string;
  worktreePath: string;
  projectId?: string | null;
  worktreeId?: string | null;
  branchName?: string | null;
  baseRef?: string | null;
  isPrimary?: boolean;
  /** Promote to primary and bind onto `sessions` when the session has no `worktree_path` yet. */
  setPrimaryIfUnbound?: boolean;
  /** When true and promoting to primary, explicitly overwrite `sessions.project_id/worktree_id/branch_name` (even to null). */
  replaceSessionFields?: boolean;
  source?: string;
  now?: number;
}

export interface UpsertSessionWorktreeResult {
  record: SessionWorktreeRecord;
  promotedPrimary: boolean;
  session: SessionRecord;
}

export interface RelatedSessionWorkspaceCandidate {
  record: SessionWorktreeRecord;
  origin: SessionWorkspaceOrigin;
  ownerSession: SessionRecord | null;
  worktreeRecord: WorktreeRecord | null;
  projectRecord: ProjectRecord | null;
  resolvedBaseRef: string | null;
}

export interface SessionWorktreeServiceDeps {
  collectDescendantSessionIds(seedIds: string[]): string[];
  getNode(nodeId: string): NodeRecord | null;
  getProject(id: string): ProjectRecord | null;
  getSession(sessionId: string): SessionRecord | null;
  getWorktree(id: string): WorktreeRecord | null;
  listProjects(): ProjectRecord[];
  listSessionsByWorkstream(workstreamId: string): SessionRecord[];
  listWorktrees(opts?: {
    workstreamId?: string;
    projectId?: string;
    nodeId?: string;
    status?: "active" | "archived" | "cleaned" | "all";
  }): WorktreeRecord[];
}

/**
 * Platform-agnostic canonical path key normalizer (zero OS conditionals in core-engine).
 * Normalizes separators and trailing slashes; folds ASCII case for drive-letter / backslash-style paths.
 */
function normalizeWorktreePathKey(rawPath: string): string {
  const trimmed = rawPath.trim();
  if (!trimmed) return "";
  const hasDriveOrBackslash = /^[A-Za-z]:[\\/]/.test(trimmed) || trimmed.includes("\\");
  const forward = trimmed.replaceAll("\\", "/");
  if (hasDriveOrBackslash) {
    const stripped = forward.replace(/\/+$/, "");
    const canonical = /^[A-Za-z]:$/.test(stripped) ? `${stripped}/` : stripped || "/";
    return canonical.toLowerCase();
  }
  const stripped = forward.replace(/\/+$/, "");
  return stripped || "/";
}

function cleanOptionalText(val: string | null | undefined): string | null {
  if (typeof val !== "string") return null;
  const trimmed = val.trim();
  return trimmed.length > 0 ? trimmed : null;
}

export class SessionWorktreeService {
  constructor(
    private readonly ctx: OrchestratorContext,
    private readonly deps: SessionWorktreeServiceDeps,
  ) {}

  private mapRow(row: Record<string, unknown>): SessionWorktreeRecord {
    return {
      sessionId: String(row.session_id),
      nodeId: String(row.node_id),
      repoPath: String(row.repo_path),
      worktreePath: String(row.worktree_path),
      projectId: cleanOptionalText(row.project_id as string | null | undefined),
      worktreeId: cleanOptionalText(row.worktree_id as string | null | undefined),
      branchName: cleanOptionalText(row.branch_name as string | null | undefined),
      baseRef: cleanOptionalText(row.base_ref as string | null | undefined),
      isPrimary: Number(row.is_primary ?? 0) === 1,
      source: String(row.source ?? "manual"),
      firstSeenAt: Number(row.first_seen_at),
      lastSeenAt: Number(row.last_seen_at),
    };
  }

  private findMatchingWorktree(
    nodeId: string,
    worktreeId: string | null | undefined,
    worktreePath: string,
  ): WorktreeRecord | null {
    if (worktreeId) {
      const byId = this.deps.getWorktree(worktreeId);
      if (byId) return byId;
    }
    const targetKey = normalizeWorktreePathKey(worktreePath);
    const list = this.deps.listWorktrees({ nodeId, status: "all" });
    return (
      list.find(
        (w) => w.status === "active" && normalizeWorktreePathKey(w.worktreePath) === targetKey,
      ) ??
      list.find((w) => normalizeWorktreePathKey(w.worktreePath) === targetKey) ??
      null
    );
  }

  private findMatchingProject(
    nodeId: string,
    projectId: string | null | undefined,
    repoPath: string,
  ): ProjectRecord | null {
    if (projectId) {
      const byId = this.deps.getProject(projectId);
      if (byId) return byId;
    }
    const repoKey = normalizeWorktreePathKey(repoPath);
    if (!repoKey) return null;
    return (
      this.deps
        .listProjects()
        .find((p) => p.nodeId === nodeId && normalizeWorktreePathKey(p.repoPath) === repoKey) ??
      null
    );
  }

  public upsertSessionWorktreeInTx(params: UpsertSessionWorktreeParams): {
    record: SessionWorktreeRecord;
    promotedPrimary: boolean;
  } {
    const session = this.deps.getSession(params.sessionId);
    if (!session) {
      throw new GuardrailError("SESSION_NOT_FOUND", `Unknown session: ${params.sessionId}`);
    }
    const worktreePath = params.worktreePath.trim();
    if (!worktreePath) {
      throw new GuardrailError("MISSING_WORKTREE_PATH", "worktreePath must not be empty");
    }
    const nodeId = params.nodeId.trim() || session.nodeId;
    const now = params.now ?? Date.now();
    const matchedWt = this.findMatchingWorktree(nodeId, params.worktreeId, worktreePath);
    const provisionalRepoPath =
      cleanOptionalText(params.repoPath) ?? matchedWt?.repoPath ?? worktreePath;
    const matchedProj = this.findMatchingProject(
      nodeId,
      params.projectId ?? matchedWt?.projectId,
      provisionalRepoPath,
    );
    const resolvedRepoPath =
      cleanOptionalText(params.repoPath) ??
      matchedWt?.repoPath ??
      matchedProj?.repoPath ??
      worktreePath;
    const resolvedProjectId =
      params.projectId !== undefined
        ? cleanOptionalText(params.projectId)
        : (matchedProj?.id ?? matchedWt?.projectId ?? null);
    const resolvedWorktreeId =
      params.worktreeId !== undefined
        ? cleanOptionalText(params.worktreeId)
        : (matchedWt?.id ?? null);
    const resolvedBranchName =
      params.branchName !== undefined
        ? cleanOptionalText(params.branchName)
        : (cleanOptionalText(matchedWt?.branch) ?? null);
    const resolvedBaseRef =
      params.baseRef !== undefined
        ? cleanOptionalText(params.baseRef)
        : (cleanOptionalText(matchedWt?.baseRef) ??
          cleanOptionalText(matchedProj?.defaultBranch) ??
          null);
    const source = cleanOptionalText(params.source) ?? "manual";

    const shouldBePrimary =
      params.isPrimary === true ||
      (params.setPrimaryIfUnbound === true && !cleanOptionalText(session.worktreePath));

    const targetPathKey = normalizeWorktreePathKey(worktreePath);
    const sessionRows = this.ctx.coreDb.db
      .prepare("SELECT * FROM session_worktrees WHERE session_id = ?")
      .all(session.id) as Array<Record<string, unknown>>;
    const existingRow = sessionRows.find(
      (r) => normalizeWorktreePathKey(String(r.worktree_path ?? "")) === targetPathKey,
    );
    const storedWorktreePath = existingRow ? String(existingRow.worktree_path) : worktreePath;

    if (shouldBePrimary) {
      this.ctx.coreDb.db
        .prepare("UPDATE session_worktrees SET is_primary = 0 WHERE session_id = ? AND worktree_path != ?")
        .run(session.id, storedWorktreePath);
    }

    if (existingRow) {
      const prev = this.mapRow(existingRow);
      const nextProjectId =
        params.projectId !== undefined ? resolvedProjectId : (resolvedProjectId ?? prev.projectId);
      const nextWorktreeId =
        params.worktreeId !== undefined
          ? resolvedWorktreeId
          : (resolvedWorktreeId ?? prev.worktreeId);
      const nextBranchName =
        params.branchName !== undefined
          ? resolvedBranchName
          : (resolvedBranchName ?? prev.branchName);
      const nextBaseRef =
        params.baseRef !== undefined ? resolvedBaseRef : (resolvedBaseRef ?? prev.baseRef);
      const nextIsPrimary = shouldBePrimary ? 1 : prev.isPrimary ? 1 : 0;
      const nextSource = params.source ? source : prev.source;

      this.ctx.coreDb.db
        .prepare(
          `UPDATE session_worktrees
           SET node_id = ?,
               repo_path = ?,
               project_id = ?,
               worktree_id = ?,
               branch_name = ?,
               base_ref = ?,
               is_primary = ?,
               source = ?,
               last_seen_at = ?
           WHERE session_id = ? AND worktree_path = ?`,
        )
        .run(
          nodeId,
          resolvedRepoPath,
          nextProjectId,
          nextWorktreeId,
          nextBranchName,
          nextBaseRef,
          nextIsPrimary,
          nextSource,
          now,
          session.id,
          storedWorktreePath,
        );
    } else {
      this.ctx.coreDb.db
        .prepare(
          `INSERT INTO session_worktrees (
             session_id, node_id, repo_path, worktree_path, project_id, worktree_id,
             branch_name, base_ref, is_primary, source, first_seen_at, last_seen_at
           ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
        )
        .run(
          session.id,
          nodeId,
          resolvedRepoPath,
          worktreePath,
          resolvedProjectId,
          resolvedWorktreeId,
          resolvedBranchName,
          resolvedBaseRef,
          shouldBePrimary ? 1 : 0,
          source,
          now,
          now,
        );
    }

    const updatedRecord = this.getSessionWorktree(session.id, storedWorktreePath)!;

    if (shouldBePrimary) {
      if (params.replaceSessionFields) {
        this.ctx.coreDb.db
          .prepare(
            `UPDATE sessions
             SET project_id = ?,
                 worktree_id = ?,
                 worktree_path = ?,
                 branch_name = ?,
                 updated_at = ?
             WHERE id = ?`,
          )
          .run(
            updatedRecord.projectId,
            updatedRecord.worktreeId,
            updatedRecord.worktreePath,
            updatedRecord.branchName,
            now,
            session.id,
          );
      } else {
        this.ctx.coreDb.db
          .prepare(
            `UPDATE sessions
             SET project_id = COALESCE(?, project_id),
                 worktree_id = COALESCE(?, worktree_id),
                 worktree_path = ?,
                 branch_name = COALESCE(?, branch_name),
                 updated_at = ?
             WHERE id = ?`,
          )
          .run(
            updatedRecord.projectId,
            updatedRecord.worktreeId,
            updatedRecord.worktreePath,
            updatedRecord.branchName,
            now,
            session.id,
          );
      }
    }

    return { record: updatedRecord, promotedPrimary: shouldBePrimary };
  }

  public upsertSessionWorktree(params: UpsertSessionWorktreeParams): UpsertSessionWorktreeResult {
    const out = this.ctx.coreDb.transaction(() => this.upsertSessionWorktreeInTx(params));
    const session = this.deps.getSession(params.sessionId)!;
    return { ...out, session };
  }

  public clearPrimaryInTx(sessionId: string): void {
    this.ctx.coreDb.db
      .prepare("UPDATE session_worktrees SET is_primary = 0 WHERE session_id = ?")
      .run(sessionId);
  }

  public getSessionWorktree(sessionId: string, worktreePath: string): SessionWorktreeRecord | null {
    const row = this.ctx.coreDb.db
      .prepare("SELECT * FROM session_worktrees WHERE session_id = ? AND worktree_path = ?")
      .get(sessionId, worktreePath.trim()) as Record<string, unknown> | undefined;
    return row ? this.mapRow(row) : null;
  }

  public listSessionWorktrees(sessionId: string): SessionWorktreeRecord[] {
    const rows = this.ctx.coreDb.db
      .prepare(
        `SELECT * FROM session_worktrees
         WHERE session_id = ?
         ORDER BY is_primary DESC, last_seen_at DESC, first_seen_at ASC`,
      )
      .all(sessionId) as Array<Record<string, unknown>>;
    return rows.map((r) => this.mapRow(r));
  }

  public removeSessionWorktree(sessionId: string, worktreePath: string): boolean {
    const info = this.ctx.coreDb.db
      .prepare("DELETE FROM session_worktrees WHERE session_id = ? AND worktree_path = ?")
      .run(sessionId, worktreePath.trim());
    return Number(info.changes) > 0;
  }

  private buildSynthesizedRecordForSession(sess: SessionRecord): SessionWorktreeRecord | null {
    const wtPath = cleanOptionalText(sess.worktreePath);
    if (!wtPath) return null;
    const matchedWt = this.findMatchingWorktree(sess.nodeId, sess.worktreeId, wtPath);
    const repoPath = matchedWt?.repoPath ?? wtPath;
    const matchedProj = this.findMatchingProject(
      sess.nodeId,
      sess.projectId ?? matchedWt?.projectId,
      repoPath,
    );
    return {
      sessionId: sess.id,
      nodeId: sess.nodeId,
      repoPath: matchedWt?.repoPath ?? matchedProj?.repoPath ?? wtPath,
      worktreePath: wtPath,
      projectId: sess.projectId ?? matchedProj?.id ?? matchedWt?.projectId ?? null,
      worktreeId: sess.worktreeId ?? matchedWt?.id ?? null,
      branchName: sess.branchName ?? matchedWt?.branch ?? null,
      baseRef:
        cleanOptionalText(matchedWt?.baseRef) ??
        cleanOptionalText(matchedProj?.defaultBranch) ??
        null,
      isPrimary: true,
      source: "session_init",
      firstSeenAt: sess.createdAt,
      lastSeenAt: sess.updatedAt,
    };
  }

  private enrichCandidate(
    record: SessionWorktreeRecord,
    origin: SessionWorkspaceOrigin,
    ownerSession: SessionRecord | null,
  ): RelatedSessionWorkspaceCandidate {
    const worktreeRecord = this.findMatchingWorktree(
      record.nodeId,
      record.worktreeId,
      record.worktreePath,
    );
    const effectiveRepoPath =
      cleanOptionalText(record.repoPath) ?? worktreeRecord?.repoPath ?? record.worktreePath;
    const projectRecord = this.findMatchingProject(
      record.nodeId,
      record.projectId ?? worktreeRecord?.projectId,
      effectiveRepoPath,
    );
    const resolvedBaseRef =
      cleanOptionalText(record.baseRef) ??
      cleanOptionalText(worktreeRecord?.baseRef) ??
      cleanOptionalText(projectRecord?.defaultBranch) ??
      null;
    return {
      record: {
        ...record,
        repoPath: worktreeRecord?.repoPath ?? projectRecord?.repoPath ?? record.repoPath,
        projectId: record.projectId ?? projectRecord?.id ?? worktreeRecord?.projectId ?? null,
        worktreeId: record.worktreeId ?? worktreeRecord?.id ?? null,
        baseRef: resolvedBaseRef,
      },
      origin,
      ownerSession,
      worktreeRecord,
      projectRecord,
      resolvedBaseRef,
    };
  }

  /**
   * Collects deduplicated workspace/worktree entries for `sessionId`, optionally aggregating
   * delegated child sessions (entire descendant subtree) and sibling sessions/worktrees in the
   * same Workstream. Ordered by priority: own primary -> own secondary -> child -> workstream.
   */
  public collectRelatedSessionWorktrees(
    sessionId: string,
    opts?: { includeRelated?: boolean },
  ): RelatedSessionWorkspaceCandidate[] {
    const sess = this.deps.getSession(sessionId);
    if (!sess) {
      throw new GuardrailError("SESSION_NOT_FOUND", `Unknown session: ${sessionId}`);
    }

    const dedup = new Map<string, RelatedSessionWorkspaceCandidate>();
    const makeKey = (nodeId: string, worktreePath: string): string =>
      `${nodeId}::${normalizeWorktreePathKey(worktreePath)}`;

    const addCandidate = (candidate: RelatedSessionWorkspaceCandidate) => {
      const key = makeKey(candidate.record.nodeId, candidate.record.worktreePath);
      if (!dedup.has(key)) {
        dedup.set(key, candidate);
      }
    };

    const collectForSession = (target: SessionRecord, origin: SessionWorkspaceOrigin) => {
      const rows = this.listSessionWorktrees(target.id);
      for (const rec of rows) {
        addCandidate(this.enrichCandidate(rec, origin, target));
      }
      const synth = this.buildSynthesizedRecordForSession(target);
      if (synth) {
        addCandidate(this.enrichCandidate(synth, origin, target));
      }
    };

    // 1. Own session workspaces (highest priority)
    collectForSession(sess, "session");

    if (opts?.includeRelated) {
      const visitedSessionIds = new Set<string>([sess.id]);

      // 2. Delegated child sessions (entire descendant subtree)
      const descendantIds = this.deps
        .collectDescendantSessionIds([sess.id])
        .filter((id) => id !== sess.id);
      for (const childId of descendantIds) {
        if (visitedSessionIds.has(childId)) continue;
        visitedSessionIds.add(childId);
        const childSess = this.deps.getSession(childId);
        if (!childSess) continue;
        collectForSession(childSess, "child");
      }

      // 3. Same-Workstream sessions & active workstream worktrees
      if (sess.workstreamId) {
        const wsSessions = this.deps.listSessionsByWorkstream(sess.workstreamId);
        for (const wsSess of wsSessions) {
          if (visitedSessionIds.has(wsSess.id)) continue;
          visitedSessionIds.add(wsSess.id);
          collectForSession(wsSess, "workstream");
        }

        const wsWorktrees = this.deps.listWorktrees({
          workstreamId: sess.workstreamId,
          status: "active",
        });
        for (const wt of wsWorktrees) {
          const synthRec: SessionWorktreeRecord = {
            sessionId: sess.id,
            nodeId: wt.nodeId,
            repoPath: wt.repoPath,
            worktreePath: wt.worktreePath,
            projectId: wt.projectId ?? null,
            worktreeId: wt.id,
            branchName: wt.branch,
            baseRef: cleanOptionalText(wt.baseRef),
            isPrimary: false,
            source: "workstream",
            firstSeenAt: wt.createdAt,
            lastSeenAt: wt.lastUsedAt,
          };
          addCandidate(this.enrichCandidate(synthRec, "workstream", null));
        }
      }
    }

    const originRank = (c: RelatedSessionWorkspaceCandidate): number => {
      if (c.origin === "session" && c.record.isPrimary) return 0;
      if (c.origin === "session") return 1;
      if (c.origin === "child") return 2;
      return 3;
    };

    return [...dedup.values()].sort((a, b) => {
      const rankDiff = originRank(a) - originRank(b);
      if (rankDiff !== 0) return rankDiff;
      return b.record.lastSeenAt - a.record.lastSeenAt;
    });
  }

  /**
   * Resolves default `baseRef` for `(sessionId, nodeId, worktreePath)` following:
   * `session_worktrees.base_ref` -> `worktrees.base_ref` -> `projects.default_branch` -> `"HEAD"`.
   */
  public resolveDefaultBaseRefForSessionWorktree(params: {
    sessionId: string;
    nodeId?: string;
    worktreePath: string;
  }): {
    baseRef: string;
    nodeId: string;
    worktreeId: string | null;
    projectId: string | null;
    repoPath: string | null;
  } {
    const sess = this.deps.getSession(params.sessionId);
    const defaultNodeId = params.nodeId?.trim() || sess?.nodeId || "";
    const wtPath = params.worktreePath.trim();

    if (sess) {
      const candidates = this.collectRelatedSessionWorktrees(sess.id, { includeRelated: true });
      const matched = candidates.find((c) => {
        if (params.nodeId && c.record.nodeId !== params.nodeId) return false;
        return normalizeWorktreePathKey(c.record.worktreePath) === normalizeWorktreePathKey(wtPath);
      });
      if (matched) {
        return {
          baseRef: matched.resolvedBaseRef ?? "HEAD",
          nodeId: matched.record.nodeId,
          worktreeId: matched.record.worktreeId,
          projectId: matched.record.projectId,
          repoPath: matched.record.repoPath,
        };
      }
    }

    const matchedWt = defaultNodeId
      ? this.findMatchingWorktree(defaultNodeId, sess?.worktreeId, wtPath)
      : null;
    const repoPath = matchedWt?.repoPath ?? wtPath;
    const matchedProj = defaultNodeId
      ? this.findMatchingProject(defaultNodeId, sess?.projectId ?? matchedWt?.projectId, repoPath)
      : null;
    const baseRef =
      cleanOptionalText(matchedWt?.baseRef) ??
      cleanOptionalText(matchedProj?.defaultBranch) ??
      "HEAD";

    return {
      baseRef,
      nodeId: defaultNodeId,
      worktreeId: matchedWt?.id ?? sess?.worktreeId ?? null,
      projectId: matchedProj?.id ?? matchedWt?.projectId ?? sess?.projectId ?? null,
      repoPath: matchedWt?.repoPath ?? matchedProj?.repoPath ?? null,
    };
  }
}
