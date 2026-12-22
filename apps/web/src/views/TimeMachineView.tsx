import { useEffect, useMemo, useState } from "react";
import { GitCommitHorizontal, History, RotateCcw } from "lucide-react";
import { hubFetch, parseUnifiedDiff, type SessionSummary } from "../lib/api.js";

interface CheckpointItem {
  turnIndex: number;
  refName: string;
  commitOid: string;
}

interface TimeMachineViewProps {
  hubUrl: string;
  sessions: SessionSummary[];
  selectedSessionId: string | null;
}

export function TimeMachineView({ hubUrl, sessions, selectedSessionId }: TimeMachineViewProps) {
  const [sessionId, setSessionId] = useState(selectedSessionId ?? sessions[0]?.id ?? "");
  const [worktreePath, setWorktreePath] = useState("");
  const [checkpoints, setCheckpoints] = useState<CheckpointItem[]>([]);
  const [fromRef, setFromRef] = useState("");
  const [toRef, setToRef] = useState("");
  const [rawDiff, setRawDiff] = useState("");
  const [notice, setNotice] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);

  useEffect(() => {
    if (selectedSessionId) setSessionId(selectedSessionId);
    else if (!sessionId && sessions[0]) setSessionId(sessions[0].id);
  }, [selectedSessionId, sessions]);

  async function loadCheckpoints() {
    if (!sessionId) return;
    setBusy(true);
    setNotice(null);
    try {
      const qs = worktreePath.trim()
        ? `?worktreePath=${encodeURIComponent(worktreePath.trim())}`
        : "";
      const res = await hubFetch<{ checkpoints: CheckpointItem[] }>(
        hubUrl,
        `/api/v1/sessions/${encodeURIComponent(sessionId)}/checkpoints${qs}`,
      );
      setCheckpoints(res.checkpoints);
      if (res.checkpoints.length >= 2) {
        setFromRef(res.checkpoints[res.checkpoints.length - 2]!.refName);
        setToRef(res.checkpoints[res.checkpoints.length - 1]!.refName);
      } else if (res.checkpoints.length === 1) {
        setFromRef("HEAD");
        setToRef(res.checkpoints[0]!.refName);
      }
    } catch (err) {
      setNotice(err instanceof Error ? err.message : String(err));
    } finally {
      setBusy(false);
    }
  }

  async function loadDiff() {
    if (!sessionId || !worktreePath.trim() || !fromRef || !toRef) return;
    setBusy(true);
    setNotice(null);
    try {
      const res = await hubFetch<{ diff: string }>(
        hubUrl,
        `/api/v1/sessions/${encodeURIComponent(sessionId)}/diff?worktreePath=${encodeURIComponent(
          worktreePath.trim(),
        )}&from=${encodeURIComponent(fromRef)}&to=${encodeURIComponent(toRef)}`,
      );
      setRawDiff(res.diff);
    } catch (err) {
      setNotice(err instanceof Error ? err.message : String(err));
    } finally {
      setBusy(false);
    }
  }

  async function handleEditFromHere(cp: CheckpointItem) {
    if (!sessionId || !worktreePath.trim()) {
      setNotice("请先填写 Worktree 绝对路径再执行工作区原子回滚。");
      return;
    }
    setBusy(true);
    setNotice(null);
    try {
      const res = await hubFetch<{
        ok: boolean;
        restored: { restoredFiles: number; removedExtraFiles: string[] };
        rollback: { generation: number; nativeSessionRef: string | null };
      }>(hubUrl, `/api/v1/sessions/${encodeURIComponent(sessionId)}/rollback`, {
        method: "POST",
        body: JSON.stringify({
          targetTurnIndex: cp.turnIndex,
          refName: cp.refName,
          worktreePath: worktreePath.trim(),
        }),
      });
      setNotice(
        `已回滚至 Turn ${cp.turnIndex}（恢复 ${res.restored.restoredFiles} 文件，清除 ${res.restored.removedExtraFiles.length} 个后续新增文件，代际 gen=${res.rollback.generation}）。`,
      );
    } catch (err) {
      setNotice(err instanceof Error ? err.message : String(err));
    } finally {
      setBusy(false);
    }
  }

  const diffLines = useMemo(() => parseUnifiedDiff(rawDiff), [rawDiff]);

  return (
    <div style={{ display: "flex", flexDirection: "column", gap: 16 }}>
      <div className="panel">
        <div className="panel-header">
          <div className="row-flex">
            <History size={15} />
            <h2 className="panel-title">Hidden Git Ref Checkpoints · Turn Diff & Edit from Here</h2>
          </div>
        </div>
        <div className="panel-body" style={{ display: "flex", flexDirection: "column", gap: 12 }}>
          <div className="row-flex">
            <select
              id="tm-session-select"
              className="select"
              style={{ width: 240 }}
              value={sessionId}
              onChange={(e) => setSessionId(e.target.value)}
            >
              {sessions.map((s) => (
                <option key={s.id} value={s.id}>
                  {s.id} ({s.nodeId})
                </option>
              ))}
            </select>
            <input
              id="tm-worktree-input"
              className="input mono"
              style={{ flex: 1 }}
              placeholder="Worktree 绝对路径（用于实时读取隐藏引用与执行原子回滚）"
              value={worktreePath}
              onChange={(e) => setWorktreePath(e.target.value)}
            />
            <button
              id="tm-load-checkpoints-btn"
              className="btn btn-primary"
              onClick={() => void loadCheckpoints()}
              disabled={busy || !sessionId}
            >
              Load Checkpoints
            </button>
          </div>

          {notice && <div className="tag ok">{notice}</div>}

          {checkpoints.length > 0 && (
            <table className="table">
              <thead>
                <tr>
                  <th>Turn</th>
                  <th>Hidden Git Ref</th>
                  <th>Commit OID</th>
                  <th>Action</th>
                </tr>
              </thead>
              <tbody>
                {checkpoints.map((cp) => (
                  <tr key={cp.refName}>
                    <td className="mono">Turn {cp.turnIndex}</td>
                    <td className="mono" style={{ fontSize: 12 }}>
                      {cp.refName}
                    </td>
                    <td className="mono" style={{ fontSize: 12 }}>
                      <GitCommitHorizontal size={13} style={{ verticalAlign: "middle", marginRight: 4 }} />
                      {cp.commitOid.slice(0, 10)}
                    </td>
                    <td>
                      <button
                        className="btn btn-sm"
                        onClick={() => void handleEditFromHere(cp)}
                        disabled={busy}
                      >
                        <RotateCcw size={13} /> Edit from here
                      </button>
                    </td>
                  </tr>
                ))}
              </tbody>
            </table>
          )}
        </div>
      </div>

      <div className="panel">
        <div className="panel-header">
          <h2 className="panel-title">Unified Turn Diff</h2>
          <div className="row-flex">
            <input
              aria-label="From ref"
              className="input mono"
              style={{ width: 220 }}
              placeholder="from ref (e.g. HEAD)"
              value={fromRef}
              onChange={(e) => setFromRef(e.target.value)}
            />
            <span style={{ color: "var(--text-muted)" }}>→</span>
            <input
              aria-label="To ref"
              className="input mono"
              style={{ width: 220 }}
              placeholder="to ref"
              value={toRef}
              onChange={(e) => setToRef(e.target.value)}
            />
            <button className="btn btn-sm btn-primary" onClick={() => void loadDiff()} disabled={busy}>
              Compare Diff
            </button>
          </div>
        </div>
        <div className="panel-body">
          {diffLines.length === 0 ? (
            <p style={{ margin: 0, color: "var(--text-muted)", fontSize: 13 }}>
              选择两个 Turn Checkpoint（或 HEAD → Turn N）点击 Compare Diff 查看零污染隐藏引用差异。
            </p>
          ) : (
            <div className="diff-surface">
              {diffLines.map((line, i) => (
                <div key={i} className={`diff-line ${line.kind}`}>
                  <span className="diff-num">{line.lineNo}</span>
                  <span>{line.text}</span>
                </div>
              ))}
            </div>
          )}
        </div>
      </div>
    </div>
  );
}
