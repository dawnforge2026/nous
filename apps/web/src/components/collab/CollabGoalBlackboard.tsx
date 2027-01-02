import { useState } from "react";
import { toast } from "sonner";
import {
  CheckCircle2,
  ChevronDown,
  ChevronRight,
  CircleHelp,
  GitBranch,
  ListChecks,
  Loader2,
  Play,
  Plus,
  Save,
  Target,
} from "lucide-react";
import {
  dispatchCollabRoomTasks,
  updateCollabRoomGoal,
  upsertCollabRoomTask,
  type CollabGoalBlackboard,
  type CollabMemberRecord,
  type CollabRoomRecord,
  type CollabTaskNode,
} from "../../lib/collab-room-api.js";
import { useImeCompositionGuard } from "../../lib/ime.js";

export type BlackboardTab = "objective" | "decisions" | "questions" | "tasks";

export interface CollabGoalBlackboardProps {
  hubUrl: string;
  room: CollabRoomRecord;
  members: CollabMemberRecord[];
  tasks: CollabTaskNode[];
  onRefresh: () => Promise<void>;
  onOpenExecutionSession?: (sessionId: string) => void;
}

export function computeReadyTaskIds(tasks: readonly CollabTaskNode[]): Set<string> {
  const statusById = new Map(tasks.map((t) => [t.taskId, t.status]));
  const ready = new Set<string>();
  for (const t of tasks) {
    if (t.status !== "todo") continue;
    const depsMet = t.dependsOn.every((depId) => statusById.get(depId) === "done");
    if (depsMet) ready.add(t.taskId);
  }
  return ready;
}

function getTaskStatusBadge(status: CollabTaskNode["status"]): {
  label: string;
  className: string;
} {
  switch (status) {
    case "done":
      return { label: "Done", className: "ui-badge ui-badge-ok" };
    case "running":
      return { label: "Running", className: "ui-badge ui-badge-accent" };
    case "review":
      return { label: "Review", className: "ui-badge ui-badge-warn" };
    case "failed":
      return { label: "Failed", className: "ui-badge ui-badge-danger" };
    case "cancelled":
      return { label: "Cancelled", className: "ui-badge" };
    case "todo":
    default:
      return { label: "Todo", className: "ui-badge" };
  }
}

export function CollabGoalBlackboard({
  hubUrl,
  room,
  members,
  tasks,
  onRefresh,
  onOpenExecutionSession,
}: CollabGoalBlackboardProps) {
  const goal: CollabGoalBlackboard = room.goal;
  const effectiveTasks = tasks.length > 0 ? tasks : goal.tasks;
  const [expanded, setExpanded] = useState(false);
  const [activeTab, setActiveTab] = useState<BlackboardTab>("objective");

  // Objective editor
  const [editingObjective, setEditingObjective] = useState(false);
  const [titleDraft, setTitleDraft] = useState(goal.title ?? "");
  const [objectiveDraft, setObjectiveDraft] = useState(goal.objective ?? "");
  const [criteriaDraft, setCriteriaDraft] = useState(goal.acceptanceCriteria.join("\n"));
  const [savingGoal, setSavingGoal] = useState(false);

  // Quick decision / question / task inline adders
  const [decisionDraft, setDecisionDraft] = useState("");
  const [questionDraft, setQuestionDraft] = useState("");
  const [taskTitleDraft, setTaskTitleDraft] = useState("");
  const [taskAssigneeDraft, setTaskAssigneeDraft] = useState("");
  const [taskDependsDraft, setTaskDependsDraft] = useState("");
  const [taskVerifyDraft, setTaskVerifyDraft] = useState("");
  const [addingTask, setAddingTask] = useState(false);
  const [dispatching, setDispatching] = useState(false);

  const ime = useImeCompositionGuard();

  const decisionsCount = goal.decisions.length;
  const openQuestionsCount = goal.openQuestions.filter((q) => !q.resolved).length;
  const doneTasksCount = effectiveTasks.filter((t) => t.status === "done").length;
  const totalTasksCount = effectiveTasks.length;
  const readyTaskIds = computeReadyTaskIds(effectiveTasks);
  const nonOwnerMembers = members.filter((m) => m.role !== "owner" && m.state !== "killed");

  const summaryHeadline =
    goal.title?.trim() ||
    goal.objective?.trim() ||
    "设置协作目标、验收标准与任务 DAG";

  async function handleSaveObjective() {
    setSavingGoal(true);
    try {
      const criteria = criteriaDraft
        .split("\n")
        .map((line) => line.replace(/^[-*•]\s*/, "").trim())
        .filter(Boolean);
      await updateCollabRoomGoal(hubUrl, room.id, {
        ...(titleDraft.trim() ? { title: titleDraft.trim() } : {}),
        objective: objectiveDraft.trim(),
        acceptanceCriteria: criteria,
        expectedRevision: goal.revision,
      });
      setEditingObjective(false);
      await onRefresh();
    } catch (err) {
      toast.error(err instanceof Error ? err.message : "更新目标失败");
    } finally {
      setSavingGoal(false);
    }
  }

  async function handleAppendDecision() {
    if (!decisionDraft.trim() || savingGoal) return;
    setSavingGoal(true);
    try {
      await updateCollabRoomGoal(hubUrl, room.id, {
        appendDecision: {
          summary: decisionDraft.trim(),
          decidedBy: "owner",
        },
        expectedRevision: goal.revision,
      });
      setDecisionDraft("");
      await onRefresh();
    } catch (err) {
      toast.error(err instanceof Error ? err.message : "记录决策失败");
    } finally {
      setSavingGoal(false);
    }
  }

  async function handleAddQuestion() {
    if (!questionDraft.trim() || savingGoal) return;
    setSavingGoal(true);
    try {
      const qid = `q_${Date.now().toString(36)}`;
      await updateCollabRoomGoal(hubUrl, room.id, {
        upsertOpenQuestion: {
          id: qid,
          question: questionDraft.trim(),
          raisedBy: "owner",
          resolved: false,
        },
        expectedRevision: goal.revision,
      });
      setQuestionDraft("");
      await onRefresh();
    } catch (err) {
      toast.error(err instanceof Error ? err.message : "添加问题失败");
    } finally {
      setSavingGoal(false);
    }
  }

  async function handleResolveQuestion(questionId: string) {
    setSavingGoal(true);
    try {
      await updateCollabRoomGoal(hubUrl, room.id, {
        resolveOpenQuestionId: questionId,
        expectedRevision: goal.revision,
      });
      await onRefresh();
    } catch (err) {
      toast.error(err instanceof Error ? err.message : "更新问题失败");
    } finally {
      setSavingGoal(false);
    }
  }

  async function handleAddTask() {
    if (!taskTitleDraft.trim() || addingTask) return;
    setAddingTask(true);
    try {
      const taskId = `task_${effectiveTasks.length + 1}_${Date.now().toString(36).slice(-4)}`;
      const dependsOn = taskDependsDraft
        .split(/[,，\s]+/)
        .map((s) => s.trim())
        .filter(Boolean);
      await upsertCollabRoomTask(hubUrl, room.id, {
        taskId,
        title: taskTitleDraft.trim(),
        ...(taskAssigneeDraft ? { assigneeHandle: taskAssigneeDraft } : {}),
        dependsOn,
        status: "todo",
        ...(taskVerifyDraft.trim() ? { verifyCommand: taskVerifyDraft.trim() } : {}),
      });
      setTaskTitleDraft("");
      setTaskDependsDraft("");
      setTaskVerifyDraft("");
      await onRefresh();
    } catch (err) {
      toast.error(err instanceof Error ? err.message : "添加任务失败");
    } finally {
      setAddingTask(false);
    }
  }

  async function handleDispatchReady() {
    if (dispatching) return;
    setDispatching(true);
    try {
      const res = await dispatchCollabRoomTasks(hubUrl, room.id);
      if (res.dispatched.length > 0) {
        toast.success(`已派发 ${res.dispatched.length} 个就绪任务`, {
          id: "collab-room-status",
          duration: 1800,
        });
      } else if (res.skipped.length > 0) {
        toast.warning(`有 ${res.skipped.length} 个任务被跳过`, {
          id: "collab-room-status",
          description: res.skipped.map((s) => `${s.taskId}: ${s.reason}`).join("; "),
          duration: 2400,
        });
      } else {
        toast.info("当前没有可派发的就绪任务", {
          id: "collab-room-status",
          duration: 1800,
        });
      }
      await onRefresh();
    } catch (err) {
      toast.error(err instanceof Error ? err.message : "派发任务失败");
    } finally {
      setDispatching(false);
    }
  }

  return (
    <section
      className="collab-blackboard-shell"
      aria-label="共享目标黑板"
      data-testid={expanded ? "collab-blackboard-expanded" : "collab-blackboard-collapsed"}
    >
      <button
        type="button"
        className="collab-blackboard-strip"
        data-testid="collab-blackboard-toggle"
        aria-expanded={expanded}
        onClick={() => {
          if (!expanded) {
            setTitleDraft(goal.title ?? "");
            setObjectiveDraft(goal.objective ?? "");
            setCriteriaDraft(goal.acceptanceCriteria.join("\n"));
          }
          setExpanded((v) => !v);
        }}
      >
        <span className="collab-blackboard-strip-main">
          {expanded ? <ChevronDown size={14} style={{ flexShrink: 0 }} /> : <ChevronRight size={14} style={{ flexShrink: 0 }} />}
          <Target size={14} color="var(--accent-primary)" style={{ flexShrink: 0 }} />
          <span className="collab-blackboard-objective-preview" title={summaryHeadline}>
            {summaryHeadline}
          </span>
        </span>
        <span className="collab-blackboard-stats">
          <span className="collab-blackboard-stat-chip" data-testid="collab-bb-decisions-count">
            <CheckCircle2 size={11} color="var(--status-ok)" />
            <span>{decisionsCount} Decisions</span>
          </span>
          <span className="collab-blackboard-stat-chip" data-testid="collab-bb-questions-count">
            <CircleHelp size={11} color={openQuestionsCount > 0 ? "var(--status-warn)" : "var(--text-muted)"} />
            <span>{openQuestionsCount} Open Questions</span>
          </span>
          <span className="collab-blackboard-stat-chip" data-testid="collab-bb-tasks-count">
            <ListChecks size={11} color="var(--accent-primary)" />
            <span>
              Tasks {doneTasksCount}/{totalTasksCount}
            </span>
          </span>
        </span>
      </button>

      {expanded && (
        <div className="collab-blackboard-body" data-testid="collab-blackboard-body">
          <div className="collab-blackboard-tabs">
            <div className="collab-blackboard-tab-group" role="tablist" aria-label="目标黑板分区">
              {(
                [
                  { id: "objective", label: "Objective & Criteria" },
                  { id: "decisions", label: `Decisions (${decisionsCount})` },
                  { id: "questions", label: `Open Questions (${openQuestionsCount})` },
                  { id: "tasks", label: `Task DAG (${doneTasksCount}/${totalTasksCount})` },
                ] as const
              ).map((tab) => (
                <button
                  key={tab.id}
                  type="button"
                  role="tab"
                  aria-selected={activeTab === tab.id}
                  data-testid={`collab-bb-tab-${tab.id}`}
                  className={`ui-btn ui-btn-xs ${activeTab === tab.id ? "ui-btn-selected" : "ui-btn-ghost"}`}
                  onClick={() => setActiveTab(tab.id)}
                >
                  {tab.label}
                </button>
              ))}
            </div>

            {activeTab === "tasks" && (
              <button
                type="button"
                data-testid="collab-dispatch-tasks-btn"
                className="ui-btn ui-btn-primary ui-btn-xs"
                disabled={dispatching || readyTaskIds.size === 0 || room.status !== "active"}
                onClick={() => void handleDispatchReady()}
                title={
                  readyTaskIds.size === 0
                    ? "暂无依赖已满足的待执行任务"
                    : `一键派发 ${readyTaskIds.size} 个就绪任务`
                }
              >
                {dispatching ? (
                  <Loader2 size={12} className="nous-spin" />
                ) : (
                  <Play size={12} />
                )}
                <span>Dispatch Ready Tasks ({readyTaskIds.size})</span>
              </button>
            )}
          </div>

          {/* Tab 1: Objective & Acceptance Criteria */}
          {activeTab === "objective" && (
            <div style={{ display: "flex", flexDirection: "column", gap: 8 }}>
              {editingObjective ? (
                <div style={{ display: "flex", flexDirection: "column", gap: 8 }}>
                  <input
                    type="text"
                    className="ui-input"
                    data-testid="collab-goal-title-input"
                    placeholder="目标标题 (Goal Title)"
                    value={titleDraft}
                    onChange={(e) => setTitleDraft(e.target.value)}
                    {...ime.compositionProps}
                  />
                  <textarea
                    className="ui-textarea"
                    data-testid="collab-goal-objective-input"
                    rows={3}
                    placeholder="描述本次协作的核心目标与边界..."
                    value={objectiveDraft}
                    onChange={(e) => setObjectiveDraft(e.target.value)}
                    {...ime.compositionProps}
                  />
                  <textarea
                    className="ui-textarea"
                    data-testid="collab-goal-criteria-input"
                    rows={3}
                    placeholder="验收标准（每行一条）"
                    value={criteriaDraft}
                    onChange={(e) => setCriteriaDraft(e.target.value)}
                    {...ime.compositionProps}
                  />
                  <div style={{ display: "flex", justifyContent: "flex-end", gap: 6 }}>
                    <button
                      type="button"
                      className="ui-btn ui-btn-ghost ui-btn-xs"
                      onClick={() => setEditingObjective(false)}
                    >
                      取消
                    </button>
                    <button
                      type="button"
                      data-testid="collab-goal-save-btn"
                      className="ui-btn ui-btn-primary ui-btn-xs"
                      disabled={savingGoal}
                      onClick={() => void handleSaveObjective()}
                    >
                      {savingGoal ? <Loader2 size={12} className="nous-spin" /> : <Save size={12} />}
                      <span>保存黑板</span>
                    </button>
                  </div>
                </div>
              ) : (
                <div style={{ display: "flex", flexDirection: "column", gap: 8 }}>
                  <div
                    style={{
                      display: "flex",
                      alignItems: "flex-start",
                      justifyContent: "space-between",
                      gap: 10,
                    }}
                  >
                    <div style={{ minWidth: 0, flex: 1 }}>
                      {goal.title && (
                        <div style={{ fontSize: 13.5, fontWeight: 650, marginBottom: 3 }}>
                          {goal.title}
                        </div>
                      )}
                      <div
                        data-testid="collab-goal-objective-text"
                        style={{
                          fontSize: 12.5,
                          color: goal.objective ? "var(--text-secondary)" : "var(--text-muted)",
                          whiteSpace: "pre-wrap",
                        }}
                      >
                        {goal.objective || "尚未填写目标说明，点击右侧按钮编辑。"}
                      </div>
                    </div>
                    <button
                      type="button"
                      data-testid="collab-goal-edit-btn"
                      className="ui-btn ui-btn-subtle ui-btn-xs"
                      onClick={() => {
                        setTitleDraft(goal.title ?? "");
                        setObjectiveDraft(goal.objective ?? "");
                        setCriteriaDraft(goal.acceptanceCriteria.join("\n"));
                        setEditingObjective(true);
                      }}
                    >
                      编辑目标
                    </button>
                  </div>

                  {goal.acceptanceCriteria.length > 0 && (
                    <div style={{ display: "flex", flexDirection: "column", gap: 4 }}>
                      <div style={{ fontSize: 11, fontWeight: 600, color: "var(--text-muted)" }}>
                        ACCEPTANCE CRITERIA
                      </div>
                      <ul
                        style={{
                          margin: 0,
                          paddingLeft: 18,
                          fontSize: 12.5,
                          color: "var(--text-primary)",
                          display: "flex",
                          flexDirection: "column",
                          gap: 3,
                        }}
                      >
                        {goal.acceptanceCriteria.map((item, idx) => (
                          <li key={idx}>{item}</li>
                        ))}
                      </ul>
                    </div>
                  )}
                </div>
              )}
            </div>
          )}

          {/* Tab 2: Decisions Ledger */}
          {activeTab === "decisions" && (
            <div className="collab-blackboard-card-list">
              {goal.decisions.length === 0 ? (
                <div style={{ fontSize: 12, color: "var(--text-muted)", padding: "4px 2px" }}>
                  暂无已记录决策。
                </div>
              ) : (
                goal.decisions.map((dec) => (
                  <div
                    key={dec.id}
                    data-testid="collab-decision-row"
                    style={{
                      padding: "8px 10px",
                      borderRadius: "var(--radius-sm)",
                      border: "1px solid var(--border-hairline)",
                      background: "var(--bg-surface)",
                      display: "flex",
                      alignItems: "flex-start",
                      justifyContent: "space-between",
                      gap: 8,
                    }}
                  >
                    <div style={{ display: "flex", alignItems: "flex-start", gap: 7, minWidth: 0 }}>
                      <CheckCircle2
                        size={14}
                        color="var(--status-ok)"
                        style={{ flexShrink: 0, marginTop: 2 }}
                      />
                      <span style={{ fontSize: 12.5, color: "var(--text-primary)" }}>
                        {dec.summary}
                      </span>
                    </div>
                    <span className="mono" style={{ fontSize: 11, color: "var(--text-muted)", flexShrink: 0 }}>
                      @{dec.decidedBy}
                      {dec.atSeq > 0 ? ` · #${dec.atSeq}` : ""}
                    </span>
                  </div>
                ))
              )}

              <div style={{ display: "flex", gap: 6, marginTop: 4 }}>
                <input
                  type="text"
                  className="ui-input"
                  data-testid="collab-decision-input"
                  placeholder="记录新的共识决策..."
                  value={decisionDraft}
                  onChange={(e) => setDecisionDraft(e.target.value)}
                  onKeyDown={(e) => {
                    if (e.key === "Enter" && !ime.isImeEnterOrComposing(e)) {
                      e.preventDefault();
                      void handleAppendDecision();
                    }
                  }}
                  {...ime.compositionProps}
                  style={{ flex: 1, minWidth: 0 }}
                />
                <button
                  type="button"
                  data-testid="collab-decision-add-btn"
                  className="ui-btn ui-btn-subtle ui-btn-xs"
                  disabled={!decisionDraft.trim() || savingGoal}
                  onClick={() => void handleAppendDecision()}
                >
                  <Plus size={12} /> 记录
                </button>
              </div>
            </div>
          )}

          {/* Tab 3: Open Questions */}
          {activeTab === "questions" && (
            <div className="collab-blackboard-card-list">
              {goal.openQuestions.length === 0 ? (
                <div style={{ fontSize: 12, color: "var(--text-muted)", padding: "4px 2px" }}>
                  暂无待决问题。
                </div>
              ) : (
                goal.openQuestions.map((q) => (
                  <div
                    key={q.id}
                    data-testid={`collab-question-row-${q.id}`}
                    style={{
                      padding: "8px 10px",
                      borderRadius: "var(--radius-sm)",
                      border: "1px solid var(--border-hairline)",
                      background: "var(--bg-surface)",
                      display: "flex",
                      alignItems: "center",
                      justifyContent: "space-between",
                      gap: 8,
                      opacity: q.resolved ? 0.65 : 1,
                    }}
                  >
                    <div style={{ display: "flex", alignItems: "center", gap: 7, minWidth: 0 }}>
                      <CircleHelp
                        size={14}
                        color={q.resolved ? "var(--status-ok)" : "var(--status-warn)"}
                        style={{ flexShrink: 0 }}
                      />
                      <span
                        style={{
                          fontSize: 12.5,
                          textDecoration: q.resolved ? "line-through" : "none",
                        }}
                      >
                        {q.question}
                      </span>
                      <span className="mono" style={{ fontSize: 11, color: "var(--text-muted)" }}>
                        @{q.raisedBy}
                      </span>
                    </div>
                    {!q.resolved ? (
                      <button
                        type="button"
                        data-testid={`collab-resolve-question-${q.id}`}
                        className="ui-btn ui-btn-subtle ui-btn-xs"
                        disabled={savingGoal}
                        onClick={() => void handleResolveQuestion(q.id)}
                      >
                        Resolve
                      </button>
                    ) : (
                      <span className="ui-badge ui-badge-ok" style={{ fontSize: 10 }}>
                        Resolved
                      </span>
                    )}
                  </div>
                ))
              )}

              <div style={{ display: "flex", gap: 6, marginTop: 4 }}>
                <input
                  type="text"
                  className="ui-input"
                  data-testid="collab-question-input"
                  placeholder="提出待决问题..."
                  value={questionDraft}
                  onChange={(e) => setQuestionDraft(e.target.value)}
                  onKeyDown={(e) => {
                    if (e.key === "Enter" && !ime.isImeEnterOrComposing(e)) {
                      e.preventDefault();
                      void handleAddQuestion();
                    }
                  }}
                  {...ime.compositionProps}
                  style={{ flex: 1, minWidth: 0 }}
                />
                <button
                  type="button"
                  data-testid="collab-question-add-btn"
                  className="ui-btn ui-btn-subtle ui-btn-xs"
                  disabled={!questionDraft.trim() || savingGoal}
                  onClick={() => void handleAddQuestion()}
                >
                  <Plus size={12} /> 提问
                </button>
              </div>
            </div>
          )}

          {/* Tab 4: Task DAG */}
          {activeTab === "tasks" && (
            <div className="collab-blackboard-card-list" data-testid="collab-task-dag-list">
              {effectiveTasks.length === 0 ? (
                <div style={{ fontSize: 12, color: "var(--text-muted)", padding: "4px 2px" }}>
                  尚未拆解任务 DAG。下方可快速添加任务节点并指定依赖与负责人。
                </div>
              ) : (
                effectiveTasks.map((task) => {
                  const isReady = readyTaskIds.has(task.taskId);
                  const badge = getTaskStatusBadge(task.status);
                  return (
                    <div
                      key={task.taskId}
                      className="collab-dag-task-card"
                      data-testid={`collab-task-node-${task.taskId}`}
                      data-ready={isReady ? "true" : "false"}
                    >
                      <div className="collab-dag-task-top">
                        <div style={{ display: "inline-flex", alignItems: "center", gap: 7, minWidth: 0 }}>
                          <span className="mono" style={{ fontSize: 11, color: "var(--text-muted)" }}>
                            {task.taskId}
                          </span>
                          <span style={{ fontSize: 13, fontWeight: 600 }}>{task.title}</span>
                          {isReady && (
                            <span className="ui-badge ui-badge-accent" style={{ fontSize: 10 }}>
                              Ready
                            </span>
                          )}
                        </div>
                        <div style={{ display: "inline-flex", alignItems: "center", gap: 6 }}>
                          {task.assigneeHandle && (
                            <span className="collab-mention-chip">@{task.assigneeHandle}</span>
                          )}
                          <span className={badge.className} style={{ fontSize: 10.5 }}>
                            {badge.label}
                          </span>
                        </div>
                      </div>

                      <div className="collab-dag-task-meta">
                        {task.dependsOn.length > 0 && (
                          <span style={{ display: "inline-flex", alignItems: "center", gap: 4 }}>
                            <GitBranch size={11} />
                            <span>deps: {task.dependsOn.join(", ")}</span>
                          </span>
                        )}
                        {task.verifyCommand && (
                          <span
                            className="mono"
                            style={{
                              padding: "1px 6px",
                              borderRadius: 4,
                              background:
                                task.verifyPassed === true
                                  ? "var(--status-ok-bg)"
                                  : task.verifyPassed === false
                                    ? "var(--status-danger-bg)"
                                    : "var(--bg-subtle)",
                              color:
                                task.verifyPassed === true
                                  ? "var(--status-ok)"
                                  : task.verifyPassed === false
                                    ? "var(--status-danger)"
                                    : "var(--text-secondary)",
                            }}
                          >
                            {task.verifyPassed === true
                              ? "✓ "
                              : task.verifyPassed === false
                                ? "✗ "
                                : "verify: "}
                            {task.verifyCommand}
                          </span>
                        )}
                        {task.executionRef?.sessionId && onOpenExecutionSession && (
                          <button
                            type="button"
                            className="ui-btn ui-btn-ghost ui-btn-xs"
                            onClick={() => onOpenExecutionSession(task.executionRef!.sessionId!)}
                          >
                            查看执行会话
                          </button>
                        )}
                      </div>
                    </div>
                  );
                })
              )}

              {/* Quick Add Task Form */}
              <div
                style={{
                  display: "grid",
                  gridTemplateColumns: "minmax(160px, 2fr) minmax(110px, 1fr) minmax(110px, 1fr) minmax(120px, 1fr) auto",
                  gap: 6,
                  marginTop: 4,
                  alignItems: "center",
                }}
              >
                <input
                  type="text"
                  className="ui-input"
                  data-testid="collab-task-title-input"
                  placeholder="新任务标题..."
                  value={taskTitleDraft}
                  onChange={(e) => setTaskTitleDraft(e.target.value)}
                  {...ime.compositionProps}
                />
                <select
                  className="ui-select"
                  data-testid="collab-task-assignee-select"
                  aria-label="任务负责人"
                  value={taskAssigneeDraft}
                  onChange={(e) => setTaskAssigneeDraft(e.target.value)}
                >
                  <option value="">自动分配</option>
                  {nonOwnerMembers.map((m) => (
                    <option key={m.memberId} value={m.handle}>
                      @{m.handle}
                    </option>
                  ))}
                </select>
                <input
                  type="text"
                  className="ui-input"
                  data-testid="collab-task-deps-input"
                  placeholder="依赖 taskId"
                  value={taskDependsDraft}
                  onChange={(e) => setTaskDependsDraft(e.target.value)}
                />
                <input
                  type="text"
                  className="ui-input"
                  data-testid="collab-task-verify-input"
                  placeholder="验证命令 (可选)"
                  value={taskVerifyDraft}
                  onChange={(e) => setTaskVerifyDraft(e.target.value)}
                />
                <button
                  type="button"
                  data-testid="collab-task-add-btn"
                  className="ui-btn ui-btn-subtle ui-btn-xs"
                  disabled={!taskTitleDraft.trim() || addingTask}
                  onClick={() => void handleAddTask()}
                >
                  {addingTask ? <Loader2 size={12} className="nous-spin" /> : <Plus size={12} />}
                  <span>添加</span>
                </button>
              </div>
            </div>
          )}
        </div>
      )}
    </section>
  );
}
