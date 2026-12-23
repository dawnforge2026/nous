import { useCallback, useEffect, useState } from "react";
import CodeMirror from "@uiw/react-codemirror";
import { markdown } from "@codemirror/lang-markdown";
import { oneDark } from "@codemirror/theme-one-dark";
import { toast } from "sonner";
import {
  AlertTriangle,
  Eye,
  FileText,
  GitCommitHorizontal,
  History,
  Lock,
  Plus,
  RotateCcw,
  Save,
  ShieldAlert,
  Sparkles,
  Trash2,
} from "lucide-react";
import {
  hubFetch,
  HubApiError,
  type KnowledgeCommitSummary,
  type KnowledgeFileNode,
  type KnowledgeFileReadResult,
  type KnowledgeFileWriteResult,
  type KnowledgeTreeResponse,
} from "../lib/api.js";
import { MarkdownRenderer } from "./MarkdownRenderer.js";

interface BotKnowledgeEditorProps {
  hubUrl: string;
  /** When set, opens Bot-scoped knowledge tree & editor. When null, opens Global Knowledge editor (Settings). */
  botId: string | null;
  theme: "light" | "dark";
}

export function BotKnowledgeEditor({ hubUrl, botId, theme }: BotKnowledgeEditorProps) {
  const [tree, setTree] = useState<KnowledgeTreeResponse | null>(null);
  const [selectedPath, setSelectedPath] = useState<string>("");
  const [fileMeta, setFileMeta] = useState<KnowledgeFileReadResult | null>(null);
  const [content, setContent] = useState<string>("");
  const [savedContent, setSavedContent] = useState<string>("");
  const [previewMode, setPreviewMode] = useState(false);
  const [saving, setSaving] = useState(false);
  const [loadingFile, setLoadingFile] = useState(false);
  const [errorBanner, setErrorBanner] = useState<string | null>(null);
  const [confirmGlobalChecked, setConfirmGlobalChecked] = useState(false);
  const [newSkillOpen, setNewSkillOpen] = useState(false);
  const [newSkillName, setNewSkillName] = useState("");
  const [newSkillDesc, setNewSkillDesc] = useState("");

  const isGlobalMode = !botId;
  const isDirty = content !== savedContent;
  const isEditingGlobalFile = fileMeta?.scope === "global";

  const loadTree = useCallback(async () => {
    try {
      const endpoint = botId
        ? `/api/v1/bots/${encodeURIComponent(botId)}/knowledge/tree`
        : "/api/v1/knowledge/tree";
      const res = await hubFetch<KnowledgeTreeResponse>(hubUrl, endpoint);
      setTree(res);
      setSelectedPath((prev) => {
        const allPaths = [...res.files.map((f) => f.path), ...res.globalFiles.map((f) => f.path)];
        if (prev && allPaths.includes(prev)) return prev;
        return isGlobalMode ? res.globalFiles[0]?.path ?? "" : res.files[0]?.path ?? res.globalFiles[0]?.path ?? "";
      });
    } catch (err) {
      setErrorBanner(err instanceof Error ? err.message : "加载知识目录失败");
    }
  }, [hubUrl, botId, isGlobalMode]);

  useEffect(() => {
    void loadTree();
  }, [loadTree]);

  const loadFile = useCallback(
    async (relPath: string) => {
      if (!relPath) return;
      setLoadingFile(true);
      setErrorBanner(null);
      setConfirmGlobalChecked(false);
      try {
        const endpoint = botId
          ? `/api/v1/bots/${encodeURIComponent(botId)}/knowledge/file?path=${encodeURIComponent(relPath)}`
          : `/api/v1/knowledge/file?path=${encodeURIComponent(relPath)}`;
        const res = await hubFetch<KnowledgeFileReadResult>(hubUrl, endpoint);
        setFileMeta(res);
        setContent(res.content);
        setSavedContent(res.content);
      } catch (err) {
        setErrorBanner(err instanceof Error ? err.message : "读取文件失败");
      } finally {
        setLoadingFile(false);
      }
    },
    [hubUrl, botId],
  );

  useEffect(() => {
    if (selectedPath) {
      void loadFile(selectedPath);
    }
  }, [selectedPath, loadFile]);

  const handleSave = useCallback(async () => {
    if (!selectedPath || saving) return;
    if (isEditingGlobalFile && !confirmGlobalChecked) {
      setErrorBanner("保存全局知识文件前，请先勾选下方“我已确认该修改将影响所有 Bot”复选框。");
      return;
    }
    setSaving(true);
    setErrorBanner(null);
    try {
      const endpoint = botId
        ? `/api/v1/bots/${encodeURIComponent(botId)}/knowledge/file`
        : "/api/v1/knowledge/file";
      const res = await hubFetch<KnowledgeFileWriteResult>(hubUrl, endpoint, {
        method: "PUT",
        body: JSON.stringify({
          path: selectedPath,
          content,
          confirmGlobal: isEditingGlobalFile ? confirmGlobalChecked : undefined,
        }),
      });
      setSavedContent(content);
      toast.success(
        res.changed
          ? `已保存并自动提交 Git (${res.commitOid.slice(0, 7)})，下一轮立即生效`
          : "文件内容无变化",
      );
      await loadTree();
      await loadFile(selectedPath);
    } catch (err) {
      const msg = err instanceof HubApiError ? err.message : err instanceof Error ? err.message : "保存失败";
      setErrorBanner(msg);
      toast.error(msg);
    } finally {
      setSaving(false);
    }
  }, [selectedPath, saving, isEditingGlobalFile, confirmGlobalChecked, botId, hubUrl, content, loadTree, loadFile]);

  // Cmd/Ctrl+S keyboard shortcut inside editor
  useEffect(() => {
    const onKeyDown = (e: KeyboardEvent) => {
      if ((e.metaKey || e.ctrlKey) && e.key.toLowerCase() === "s") {
        e.preventDefault();
        void handleSave();
      }
    };
    window.addEventListener("keydown", onKeyDown);
    return () => window.removeEventListener("keydown", onKeyDown);
  }, [handleSave]);

  async function handleCreateSkill(e: React.FormEvent) {
    e.preventDefault();
    const safeName = newSkillName
      .trim()
      .toLowerCase()
      .replace(/[^a-z0-9_-]+/g, "-")
      .replace(/^-+|-+$/g, "");
    if (!safeName) {
      toast.error("Skill 名称需为小写字母/数字/连字符");
      return;
    }
    const targetRel = botId && tree?.botSlug ? `bots/${tree.botSlug}/skills/${safeName}/SKILL.md` : `global/skills/${safeName}/SKILL.md`;
    const starter = `---\nname: ${safeName}\ndescription: ${newSkillDesc.trim() || `${safeName} skill instructions`}\n---\n\n# ${safeName}\n\n## 使用时机\n\n- 描述何时加载此技能\n\n## 执行步骤\n\n1. \n`;
    try {
      const endpoint = botId
        ? `/api/v1/bots/${encodeURIComponent(botId)}/knowledge/file`
        : "/api/v1/knowledge/file";
      await hubFetch(hubUrl, endpoint, {
        method: "PUT",
        body: JSON.stringify({
          path: targetRel,
          content: starter,
          confirmGlobal: !botId ? true : undefined,
        }),
      });
      setNewSkillOpen(false);
      setNewSkillName("");
      setNewSkillDesc("");
      await loadTree();
      setSelectedPath(targetRel);
      toast.success(`已创建技能 ${safeName}`);
    } catch (err) {
      toast.error(err instanceof Error ? err.message : "创建 Skill 失败");
    }
  }

  async function handleDeleteCurrent() {
    if (!fileMeta?.deletable || !selectedPath) return;
    if (!window.confirm(`确定删除 ${selectedPath}？该操作会自动生成一条 Git 提交，可随时从提交历史还原。`)) return;
    try {
      const endpoint = botId
        ? `/api/v1/bots/${encodeURIComponent(botId)}/knowledge/file?path=${encodeURIComponent(selectedPath)}${isEditingGlobalFile ? "&confirmGlobal=true" : ""}`
        : `/api/v1/knowledge/file?path=${encodeURIComponent(selectedPath)}&confirmGlobal=true`;
      await hubFetch(hubUrl, endpoint, { method: "DELETE" });
      toast.success(`已删除 ${selectedPath}`);
      setSelectedPath("");
      await loadTree();
    } catch (err) {
      toast.error(err instanceof Error ? err.message : "删除失败");
    }
  }

  async function handleRevertCommit(commit: KnowledgeCommitSummary) {
    if (!window.confirm(`确定一键还原提交 ${commit.shortOid} (${commit.subject})？`)) return;
    try {
      const res = await hubFetch<{ commitOid: string }>(hubUrl, "/api/v1/knowledge/revert", {
        method: "POST",
        body: JSON.stringify({ commitOid: commit.oid }),
      });
      toast.success(`已还原并生成新提交 ${res.commitOid.slice(0, 7)}`);
      await loadTree();
      if (selectedPath) await loadFile(selectedPath);
    } catch (err) {
      toast.error(err instanceof Error ? err.message : "还原失败");
    }
  }

  const renderTreeItem = (node: KnowledgeFileNode) => {
    const active = node.path === selectedPath;
    return (
      <button
        key={node.path}
        type="button"
        onClick={() => setSelectedPath(node.path)}
        style={{
          width: "100%",
          border: "none",
          background: active ? "var(--bg-active)" : "transparent",
          color: active ? "var(--accent-primary)" : "var(--text-primary)",
          borderRadius: 7,
          padding: "6px 8px",
          display: "flex",
          alignItems: "center",
          justifyContent: "space-between",
          gap: 6,
          cursor: "pointer",
          fontSize: 12.5,
          textAlign: "left",
          fontWeight: active ? 600 : 400,
        }}
      >
        <span style={{ display: "inline-flex", alignItems: "center", gap: 6, minWidth: 0 }}>
          {node.scope === "global" ? <Lock size={12} /> : <FileText size={13} />}
          <span style={{ overflow: "hidden", textOverflow: "ellipsis", whiteSpace: "nowrap" }}>
            {node.name}
          </span>
        </span>
        {!node.exists && <span style={{ fontSize: 10.5, color: "var(--text-faint)" }}>未建</span>}
      </button>
    );
  };

  const byteCount = new TextEncoder().encode(content).length;

  return (
    <div
      style={{
        display: "flex",
        height: "100%",
        minHeight: 420,
        border: "1px solid var(--border-hairline)",
        borderRadius: 12,
        overflow: "hidden",
        background: "var(--bg-surface)",
      }}
    >
      {/* Left File Tree */}
      <aside
        style={{
          width: 224,
          flexShrink: 0,
          borderRight: "1px solid var(--border-hairline)",
          background: "var(--bg-sidebar)",
          padding: 10,
          display: "flex",
          flexDirection: "column",
          gap: 12,
          overflowY: "auto",
        }}
      >
        {!isGlobalMode && (
          <div>
            <div
              style={{
                display: "flex",
                alignItems: "center",
                justifyContent: "space-between",
                padding: "0 4px 6px",
                fontSize: 11,
                fontWeight: 600,
                color: "var(--text-muted)",
                textTransform: "uppercase",
              }}
            >
              <span>Bot 专属知识</span>
              <button
                type="button"
                className="ui-btn ui-btn-ghost ui-btn-xs"
                onClick={() => setNewSkillOpen((v) => !v)}
                title="新建 Bot 专属 Skill"
              >
                <Plus size={12} />
                <span>Skill</span>
              </button>
            </div>
            <div style={{ display: "flex", flexDirection: "column", gap: 2 }}>
              {(tree?.files ?? []).map(renderTreeItem)}
            </div>
          </div>
        )}

        <div>
          <div
            style={{
              display: "flex",
              alignItems: "center",
              justifyContent: "space-between",
              padding: "0 4px 6px",
              fontSize: 11,
              fontWeight: 600,
              color: "var(--text-muted)",
              textTransform: "uppercase",
            }}
          >
            <span>全局共享规则</span>
            {isGlobalMode && (
              <button
                type="button"
                className="ui-btn ui-btn-ghost ui-btn-xs"
                onClick={() => setNewSkillOpen((v) => !v)}
              >
                <Plus size={12} />
                <span>Skill</span>
              </button>
            )}
          </div>
          <div style={{ display: "flex", flexDirection: "column", gap: 2 }}>
            {(tree?.globalFiles ?? []).map(renderTreeItem)}
          </div>
        </div>

        {newSkillOpen && (
          <form
            onSubmit={(e) => void handleCreateSkill(e)}
            style={{
              padding: 8,
              borderRadius: 8,
              border: "1px solid var(--border-hairline)",
              background: "var(--bg-surface)",
              display: "flex",
              flexDirection: "column",
              gap: 6,
            }}
          >
            <div style={{ fontSize: 11.5, fontWeight: 600 }}>新建 Skill</div>
            <input
              className="ui-input mono"
              style={{ fontSize: 12, padding: "5px 7px" }}
              placeholder="skill-name (小写)"
              value={newSkillName}
              onChange={(e) => setNewSkillName(e.target.value)}
            />
            <input
              className="ui-input"
              style={{ fontSize: 12, padding: "5px 7px" }}
              placeholder="一句话描述用途..."
              value={newSkillDesc}
              onChange={(e) => setNewSkillDesc(e.target.value)}
            />
            <div style={{ display: "flex", gap: 4 }}>
              <button type="submit" className="ui-btn ui-btn-primary ui-btn-xs" style={{ flex: 1 }}>
                创建
              </button>
              <button type="button" className="ui-btn ui-btn-xs" onClick={() => setNewSkillOpen(false)}>
                取消
              </button>
            </div>
          </form>
        )}
      </aside>

      {/* Right CodeMirror 6 Editor & History */}
      <div style={{ flex: 1, minWidth: 0, display: "flex", flexDirection: "column" }}>
        {/* Toolbar */}
        <div
          style={{
            padding: "8px 12px",
            borderBottom: "1px solid var(--border-hairline)",
            display: "flex",
            alignItems: "center",
            justifyContent: "space-between",
            gap: 8,
            flexWrap: "wrap",
          }}
        >
          <div style={{ display: "flex", alignItems: "center", gap: 8, minWidth: 0 }}>
            <span className="mono" style={{ fontSize: 12.5, fontWeight: 600 }}>
              {selectedPath || "请选择文件"}
            </span>
            {isDirty && <span className="ui-badge ui-badge-warn">未保存</span>}
            {isEditingGlobalFile && <span className="ui-badge ui-badge-danger">全局生效</span>}
            <span className="mono" style={{ fontSize: 11, color: "var(--text-muted)" }}>
              {byteCount} B
            </span>
          </div>

          <div style={{ display: "flex", alignItems: "center", gap: 6 }}>
            <button
              type="button"
              className="ui-btn ui-btn-xs"
              onClick={() => setPreviewMode((v) => !v)}
            >
              <Eye size={12} />
              <span>{previewMode ? "返回编辑" : "Markdown 预览"}</span>
            </button>
            {fileMeta?.deletable && fileMeta.exists && (
              <button
                type="button"
                className="ui-btn ui-btn-danger ui-btn-xs"
                onClick={() => void handleDeleteCurrent()}
              >
                <Trash2 size={12} />
                <span>删除</span>
              </button>
            )}
            <button
              type="button"
              className="ui-btn ui-btn-primary ui-btn-xs"
              disabled={saving || !selectedPath || (isEditingGlobalFile && !confirmGlobalChecked)}
              onClick={() => void handleSave()}
              title="保存并自动 Git Commit (Cmd/Ctrl+S)"
            >
              <Save size={12} />
              <span>{saving ? "提交中..." : "保存并提交"}</span>
            </button>
          </div>
        </div>

        {/* Secret Guard / Validation Alert */}
        {errorBanner && (
          <div
            style={{
              padding: "9px 12px",
              background: "var(--status-danger-bg)",
              color: "var(--status-danger)",
              fontSize: 12.5,
              borderBottom: "1px solid var(--border-hairline)",
              display: "flex",
              alignItems: "center",
              gap: 8,
            }}
          >
            <ShieldAlert size={15} style={{ flexShrink: 0 }} />
            <span>{errorBanner}</span>
          </div>
        )}

        {/* Double-confirmation guard for Global files */}
        {isEditingGlobalFile && (
          <div
            style={{
              padding: "8px 12px",
              background: "var(--status-warn-bg)",
              borderBottom: "1px solid var(--border-hairline)",
              display: "flex",
              alignItems: "center",
              justifyContent: "space-between",
              gap: 10,
              fontSize: 12,
              flexWrap: "wrap",
            }}
          >
            <span style={{ display: "inline-flex", alignItems: "center", gap: 6, color: "var(--status-warn)", fontWeight: 500 }}>
              <AlertTriangle size={14} />
              <span>此文件属于全局知识层，保存后将立即注入所有 Bot 的系统提示词。</span>
            </span>
            <label style={{ display: "inline-flex", alignItems: "center", gap: 6, cursor: "pointer", fontWeight: 600 }}>
              <input
                type="checkbox"
                checked={confirmGlobalChecked}
                onChange={(e) => setConfirmGlobalChecked(e.target.checked)}
              />
              <span>我已确认修改全局规则</span>
            </label>
          </div>
        )}

        {/* Editor or Live Preview */}
        <div style={{ flex: 1, minHeight: 240, overflow: "hidden" }}>
          {loadingFile ? (
            <div style={{ padding: 20, color: "var(--text-muted)", fontSize: 13 }}>读取中...</div>
          ) : previewMode ? (
            <div style={{ height: "100%", overflowY: "auto", padding: 18 }}>
              <MarkdownRenderer content={content} eventId={`preview_${selectedPath}`} />
            </div>
          ) : (
            <div className="nous-cm-wrap">
              <CodeMirror
                value={content}
                height="100%"
                extensions={[markdown()]}
                theme={theme === "dark" ? oneDark : "light"}
                onChange={(val) => setContent(val)}
                basicSetup={{
                  lineNumbers: true,
                  foldGutter: true,
                  highlightActiveLine: true,
                }}
              />
            </div>
          )}
        </div>

        {/* Git Commit History Footer */}
        <div
          style={{
            borderTop: "1px solid var(--border-hairline)",
            background: "var(--bg-sidebar)",
            padding: "8px 12px",
            maxHeight: 132,
            overflowY: "auto",
          }}
        >
          <div
            style={{
              display: "flex",
              alignItems: "center",
              justifyContent: "space-between",
              flexWrap: "wrap",
              gap: "4px 10px",
              fontSize: 11.5,
              color: "var(--text-muted)",
              marginBottom: 5,
            }}
          >
            <span style={{ display: "inline-flex", alignItems: "center", gap: 5, fontWeight: 600, whiteSpace: "nowrap" }}>
              <History size={12} />
              <span>最近 Git 提交 · Secret Guard</span>
            </span>
            <span style={{ display: "inline-flex", alignItems: "center", gap: 4, whiteSpace: "nowrap" }}>
              <Sparkles size={11} /> 下一轮自动生效
            </span>
          </div>
          {fileMeta?.commits && fileMeta.commits.length > 0 ? (
            <div style={{ display: "flex", flexDirection: "column", gap: 4 }}>
              {fileMeta.commits.map((c) => (
                <div
                  key={c.oid}
                  style={{
                    display: "flex",
                    alignItems: "center",
                    justifyContent: "space-between",
                    gap: 8,
                    fontSize: 12,
                  }}
                >
                  <span
                    style={{
                      display: "inline-flex",
                      alignItems: "center",
                      gap: 6,
                      minWidth: 0,
                      overflow: "hidden",
                    }}
                  >
                    <GitCommitHorizontal size={13} color="var(--text-faint)" style={{ flexShrink: 0 }} />
                    <span className="mono" style={{ fontSize: 11, color: "var(--accent-primary)", flexShrink: 0 }}>
                      {c.shortOid}
                    </span>
                    <span style={{ overflow: "hidden", textOverflow: "ellipsis", whiteSpace: "nowrap" }}>
                      {c.subject}
                    </span>
                  </span>
                  <button
                    type="button"
                    className="ui-btn ui-btn-ghost ui-btn-xs"
                    onClick={() => void handleRevertCommit(c)}
                  >
                    <RotateCcw size={11} />
                    <span>还原</span>
                  </button>
                </div>
              ))}
            </div>
          ) : (
            <div style={{ fontSize: 11.5, color: "var(--text-faint)" }}>尚无针对该文件的提交记录</div>
          )}
        </div>
      </div>
    </div>
  );
}
