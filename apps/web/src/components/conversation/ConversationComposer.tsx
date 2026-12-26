import { useRef, useState, type ClipboardEvent, type Dispatch, type RefObject, type SetStateAction } from "react";
import * as Dialog from "@radix-ui/react-dialog";
import * as DropdownMenu from "@radix-ui/react-dropdown-menu";
import {
  AlertTriangle,
  ArrowUp,
  Check,
  ChevronDown,
  CornerDownLeft,
  OctagonX,
  Paperclip,
  RotateCcw,
  X,
  Zap,
} from "lucide-react";
import type { PermissionCapability, SessionSummary } from "../../lib/api.js";
import {
  formatSendShortcutLabels,
  loadComposerSendShortcut,
  saveComposerSendShortcut,
  shouldTriggerComposerSend,
  useImeCompositionGuard,
  type ComposerSendShortcut,
} from "../../lib/ime.js";
import {
  formatRollbackEditBannerText,
  type RollbackEditSession,
  type RollbackOnlyPlan,
} from "../../lib/rollback-ux.js";
import { PERMISSION_RANK, type PendingAttachment } from "./helpers.js";

export interface ModelGroupItem {
  id: string;
  label: string;
  contextWindowTokens?: number;
}

export interface ConversationComposerProps {
  session: SessionSummary;
  isRunning: boolean;
  sending: boolean;
  isViewingOlderSegment: boolean;
  prompt: string;
  setPromptState: (val: string) => void;
  setPromptProgrammatically: (val: string) => void;
  syncTextareaHeight: () => void;
  textareaRef: RefObject<HTMLTextAreaElement | null>;
  fileInputRef: RefObject<HTMLInputElement | null>;
  attachments: PendingAttachment[];
  onRemoveAttachment: (id: string) => void;
  onUploadFiles: (files: FileList | File[]) => Promise<void>;
  onPaste: (e: ClipboardEvent<HTMLTextAreaElement>) => void;
  matchedSlashCommands: ReadonlyArray<{ readonly cmd: string; readonly desc: string }>;
  showSlashHints: boolean;
  slashActiveIdx: number;
  setSlashActiveIdx: Dispatch<SetStateAction<number>>;
  executeSlashCommand: (cmd: string) => boolean;
  modelGroups: { primary: ModelGroupItem[]; others: ModelGroupItem[] };
  customModelInput: string;
  setCustomModelInput: (val: string) => void;
  onSwitchModel: (nextModel: string, nextEffort?: string) => Promise<void>;
  permissionLevel: PermissionCapability;
  setPermissionLevel: (val: PermissionCapability) => void;
  botPermissionCeiling: number;
  botPermissionBadgeShortLabel: string;
  pasteShortcutLabel: string;
  rollbackEdit?: RollbackEditSession<PendingAttachment> | null;
  onCancelRollbackEdit?: () => void;
  rollingBackTurn?: number | null;
  sendShortcut?: ComposerSendShortcut;
  onChangeSendShortcut?: (next: ComposerSendShortcut) => void;
  isMac?: boolean;
  onCancel: () => Promise<void>;
  onSendOrSteer: () => Promise<void>;
}

export function ConversationComposer({
  session,
  isRunning,
  sending,
  isViewingOlderSegment,
  prompt,
  setPromptState,
  setPromptProgrammatically,
  syncTextareaHeight,
  textareaRef,
  fileInputRef,
  attachments,
  onRemoveAttachment,
  onUploadFiles,
  onPaste,
  matchedSlashCommands,
  showSlashHints,
  slashActiveIdx,
  setSlashActiveIdx,
  executeSlashCommand,
  modelGroups,
  customModelInput,
  setCustomModelInput,
  onSwitchModel,
  permissionLevel,
  setPermissionLevel,
  botPermissionCeiling,
  botPermissionBadgeShortLabel,
  pasteShortcutLabel,
  rollbackEdit = null,
  onCancelRollbackEdit,
  rollingBackTurn = null,
  sendShortcut,
  onChangeSendShortcut,
  isMac,
  onCancel,
  onSendOrSteer,
}: ConversationComposerProps) {
  const composerIme = useImeCompositionGuard();
  const [localSendShortcut, setLocalSendShortcut] = useState<ComposerSendShortcut>(() =>
    loadComposerSendShortcut(),
  );
  const activeSendShortcut = sendShortcut ?? localSendShortcut;
  const handleSelectSendShortcut = (next: ComposerSendShortcut) => {
    if (onChangeSendShortcut) {
      onChangeSendShortcut(next);
    } else {
      setLocalSendShortcut(next);
      saveComposerSendShortcut(next);
    }
  };
  const shortcutLabels = formatSendShortcutLabels(activeSendShortcut, isMac);
  const hasStashedDraft = Boolean(
    rollbackEdit &&
      (rollbackEdit.stashedDraft.text.trim().length > 0 ||
        rollbackEdit.stashedDraft.attachments.length > 0),
  );
  const isRollbackEdit = Boolean(rollbackEdit);

  return (
    <div className="nous-composer-container" style={{ padding: "8px 16px 14px", flexShrink: 0 }}>
      <div style={{ maxWidth: 780, margin: "0 auto", position: "relative" }}>
        {/* Slash Command Keyboard-Navigable Menu (P1-08) */}
        {showSlashHints && (
          <div
            className="radix-menu"
            role="listbox"
            style={{
              position: "absolute",
              bottom: "calc(100% + 6px)",
              left: 0,
              width: 300,
            }}
          >
            {matchedSlashCommands.map((item, idx) => {
              const selected = idx === slashActiveIdx;
              return (
                <button
                  key={item.cmd}
                  type="button"
                  role="option"
                  aria-selected={selected}
                  className="radix-menu-item"
                  style={{
                    width: "100%",
                    border: "none",
                    background: selected ? "var(--bg-active)" : "transparent",
                    color: selected ? "var(--accent-primary)" : "var(--text-primary)",
                  }}
                  onMouseEnter={() => setSlashActiveIdx(idx)}
                  onClick={() => {
                    executeSlashCommand(item.cmd);
                    textareaRef.current?.focus();
                  }}
                >
                  <span className="mono" style={{ fontWeight: 600 }}>
                    {item.cmd}
                  </span>
                  <span style={{ fontSize: 11.5, color: "var(--text-muted)" }}>{item.desc}</span>
                </button>
              );
            })}
          </div>
        )}

        {/* Rollback-Edit Mode Banner attached directly above Composer card */}
        {rollbackEdit && (
          <div
            data-testid="composer-rollback-edit-banner"
            style={{
              display: "flex",
              alignItems: "center",
              justifyContent: "space-between",
              gap: 10,
              flexWrap: "wrap",
              padding: "7px 12px",
              borderRadius: "12px 12px 0 0",
              border: "1px solid var(--status-warn)",
              borderBottom: "none",
              background: "color-mix(in srgb, var(--status-warn) 10%, var(--bg-surface))",
              fontSize: 12,
              color: "var(--text-primary)",
            }}
          >
            <div style={{ display: "inline-flex", alignItems: "center", gap: 7, minWidth: 0, flexWrap: "wrap" }}>
              <RotateCcw size={13} color="var(--status-warn)" style={{ flexShrink: 0 }} />
              <span style={{ fontWeight: 600 }}>
                {formatRollbackEditBannerText(rollbackEdit)}
              </span>
              {hasStashedDraft && (
                <span className="ui-badge" style={{ fontSize: 10.5 }}>
                  已暂存原草稿
                </span>
              )}
            </div>
            <button
              type="button"
              data-testid="cancel-rollback-edit-btn"
              className="ui-btn ui-btn-xs"
              onClick={() => onCancelRollbackEdit?.()}
              title="退出编辑模式并恢复暂存草稿 (Esc)"
              style={{ flexShrink: 0 }}
            >
              <X size={12} />
              <span>取消并恢复草稿</span>
            </button>
          </div>
        )}

        <div
          style={{
            border: isRollbackEdit
              ? "1px solid var(--status-warn)"
              : "1px solid var(--border-strong)",
            borderRadius: isRollbackEdit ? "0 0 14px 14px" : 14,
            background: "var(--bg-surface)",
            boxShadow: "var(--shadow-sm)",
            padding: "10px 12px 8px",
            display: "flex",
            flexDirection: "column",
            gap: 8,
          }}
        >
          {/* Attachment Chips */}
          {attachments.length > 0 && (
            <div style={{ display: "flex", flexWrap: "wrap", gap: 6 }}>
              {attachments.map((att) => (
                <div
                  key={att.id}
                  style={{
                    display: "inline-flex",
                    alignItems: "center",
                    gap: 6,
                    padding: "3px 8px",
                    borderRadius: 6,
                    border: "1px solid var(--border-hairline)",
                    background: "var(--bg-subtle)",
                    fontSize: 12,
                  }}
                >
                  {att.previewUrl && (
                    <img
                      src={att.previewUrl}
                      alt={att.label}
                      style={{ width: 20, height: 20, objectFit: "cover", borderRadius: 4 }}
                    />
                  )}
                  <span
                    style={{
                      maxWidth: 180,
                      overflow: "hidden",
                      textOverflow: "ellipsis",
                      whiteSpace: "nowrap",
                    }}
                  >
                    {att.label}
                  </span>
                  <button
                    type="button"
                    onClick={() => onRemoveAttachment(att.id)}
                    aria-label={`移除附件 ${att.label}`}
                    style={{
                      border: "none",
                      background: "transparent",
                      padding: 0,
                      cursor: "pointer",
                      color: "var(--text-muted)",
                      display: "inline-flex",
                    }}
                  >
                    <X size={12} />
                  </button>
                </div>
              ))}
            </div>
          )}

          {/* Uncontrolled textarea keeps native macOS WKWebView Cmd+Z undo stack intact (P1-02) */}
          <textarea
            ref={textareaRef}
            id="turn-prompt-input"
            rows={1}
            defaultValue=""
            disabled={isViewingOlderSegment}
            onChange={(e) => {
              setPromptState(e.target.value);
              syncTextareaHeight();
            }}
            onPaste={onPaste}
            {...composerIme.compositionProps}
            onKeyDown={(e) => {
              if (composerIme.isImeEnterOrComposing(e)) return;
              if (e.key === "Escape" && rollbackEdit && !showSlashHints) {
                e.preventDefault();
                onCancelRollbackEdit?.();
                return;
              }
              if (showSlashHints) {
                if (e.key === "ArrowDown") {
                  e.preventDefault();
                  setSlashActiveIdx((i) => (i + 1) % matchedSlashCommands.length);
                  return;
                }
                if (e.key === "ArrowUp") {
                  e.preventDefault();
                  setSlashActiveIdx(
                    (i) => (i - 1 + matchedSlashCommands.length) % matchedSlashCommands.length,
                  );
                  return;
                }
                if (e.key === "Escape") {
                  e.preventDefault();
                  setPromptProgrammatically("");
                  return;
                }
                if (e.key === "Enter" || e.key === "Tab") {
                  e.preventDefault();
                  const picked = matchedSlashCommands[slashActiveIdx] ?? matchedSlashCommands[0];
                  if (picked) {
                    if (e.key === "Tab") {
                      setPromptProgrammatically(picked.cmd);
                    } else {
                      executeSlashCommand(picked.cmd);
                    }
                  }
                  return;
                }
              }
              if (shouldTriggerComposerSend(e, activeSendShortcut)) {
                e.preventDefault();
                void onSendOrSteer();
              }
            }}
            placeholder={
              isViewingOlderSegment
                ? "当前为只读历史分段，请点击上方「回到最新段」继续对话..."
                : rollbackEdit
                  ? `编辑第 ${rollbackEdit.turnIndex} 轮指令 · 支持删改附件、粘贴截图或拖拽文件（${shortcutLabels.hintText}，Esc 取消并恢复草稿）...`
                  : session.status === "awaiting_approval"
                    ? "等待高危操作审批中 · 可在上方审批、点击停止或输入实时纠偏..."
                    : isRunning
                      ? `任务运行中 · 输入内容按 ${shortcutLabels.sendComboLabel} 可直接中途插话纠偏 (Live Steer)...`
                      : `输入指令、${pasteShortcutLabel} 粘贴截图或拖拽文件（${shortcutLabels.hintText}）...`
            }
            style={{
              width: "100%",
              border: "none",
              outline: "none",
              resize: "none",
              background: "transparent",
              color: "var(--text-primary)",
              fontFamily: "inherit",
              fontSize: 14,
              lineHeight: 1.55,
              maxHeight: 200,
            }}
          />

          {/* Compact Control Bar — keeps `停止 + 中途纠偏` single-line right-aligned down to 480px width (PR-C-2) */}
          <div
            style={{
              display: "flex",
              alignItems: "center",
              justifyContent: "space-between",
              gap: 6,
              flexWrap: "nowrap",
              minWidth: 0,
            }}
          >
            <div
              style={{
                display: "flex",
                alignItems: "center",
                gap: 3,
                minWidth: 0,
                flex: "1 1 auto",
                overflow: "hidden",
              }}
            >
              {/* Upload file / image */}
              <input
                ref={fileInputRef}
                type="file"
                multiple
                style={{ display: "none" }}
                onChange={(e) => {
                  if (e.target.files?.length) {
                    void onUploadFiles(e.target.files);
                    e.target.value = "";
                  }
                }}
              />
              <button
                type="button"
                className="ui-btn ui-btn-ghost ui-btn-xs nous-touch-target"
                disabled={isViewingOlderSegment}
                onClick={() => fileInputRef.current?.click()}
                title={`上传截图或附件（支持 ${pasteShortcutLabel} 直接粘贴）`}
                style={{ flexShrink: 0 }}
              >
                <Paperclip size={13} />
              </button>

              {/* Real Provider Model Selector (P1-08) */}
              <DropdownMenu.Root>
                <DropdownMenu.Trigger asChild>
                  <button
                    type="button"
                    className="ui-btn ui-btn-ghost ui-btn-xs mono"
                    title={`热切换当前会话模型 (${session.model})`}
                    style={{ minWidth: 0, maxWidth: 168 }}
                  >
                    <span style={{ overflow: "hidden", textOverflow: "ellipsis", whiteSpace: "nowrap" }}>
                      {session.model}
                    </span>
                    <ChevronDown size={11} style={{ flexShrink: 0 }} />
                  </button>
                </DropdownMenu.Trigger>
                <DropdownMenu.Portal>
                  <DropdownMenu.Content
                    className="radix-menu"
                    side="top"
                    align="start"
                    sideOffset={6}
                    style={{ maxHeight: 320, overflowY: "auto", minWidth: 250 }}
                  >
                    <div style={{ padding: "4px 8px", fontSize: 10.5, fontWeight: 600, color: "var(--text-muted)" }}>
                      当前 Provider ({session.provider}) 推荐模型
                    </div>
                    {modelGroups.primary.map((m) => (
                      <DropdownMenu.Item
                        key={m.id}
                        className="radix-menu-item mono"
                        onSelect={() => void onSwitchModel(m.id)}
                      >
                        <span style={{ overflow: "hidden", textOverflow: "ellipsis" }}>{m.label}</span>
                        {m.id === session.model && <Check size={12} color="var(--accent-primary)" />}
                      </DropdownMenu.Item>
                    ))}

                    {modelGroups.others.length > 0 && (
                      <>
                        <div
                          style={{
                            padding: "6px 8px 4px",
                            marginTop: 4,
                            borderTop: "1px solid var(--border-hairline)",
                            fontSize: 10.5,
                            fontWeight: 600,
                            color: "var(--text-muted)",
                          }}
                        >
                          其他可用模型
                        </div>
                        {modelGroups.others.slice(0, 12).map((m) => (
                          <DropdownMenu.Item
                            key={m.id}
                            className="radix-menu-item mono"
                            onSelect={() => void onSwitchModel(m.id)}
                          >
                            <span style={{ overflow: "hidden", textOverflow: "ellipsis" }}>{m.label}</span>
                            {m.id === session.model && <Check size={12} color="var(--accent-primary)" />}
                          </DropdownMenu.Item>
                        ))}
                      </>
                    )}

                    <div
                      style={{
                        padding: "6px 6px 4px",
                        marginTop: 4,
                        borderTop: "1px solid var(--border-hairline)",
                        display: "flex",
                        gap: 4,
                      }}
                      onKeyDown={(e) => e.stopPropagation()}
                    >
                      <input
                        className="ui-input mono"
                        style={{ height: 26, fontSize: 11.5, padding: "2px 7px" }}
                        value={customModelInput}
                        onChange={(e) => setCustomModelInput(e.target.value)}
                        placeholder="自定义模型名..."
                      />
                      <button
                        type="button"
                        className="ui-btn ui-btn-primary ui-btn-xs"
                        onClick={() => void onSwitchModel(customModelInput)}
                      >
                        切换
                      </button>
                    </div>
                  </DropdownMenu.Content>
                </DropdownMenu.Portal>
              </DropdownMenu.Root>

              {/* Effort Selector */}
              <DropdownMenu.Root>
                <DropdownMenu.Trigger asChild>
                  <button
                    type="button"
                    className="ui-btn ui-btn-ghost ui-btn-xs"
                    title="推理强度 Effort"
                    style={{ flexShrink: 0 }}
                  >
                    <span className="mono">{session.effort}</span>
                    <ChevronDown size={11} />
                  </button>
                </DropdownMenu.Trigger>
                <DropdownMenu.Portal>
                  <DropdownMenu.Content className="radix-menu" side="top" align="start" sideOffset={6}>
                    {(["low", "medium", "high", "xhigh"] as const).map((eff) => (
                      <DropdownMenu.Item
                        key={eff}
                        className="radix-menu-item mono"
                        onSelect={() => void onSwitchModel(session.model, eff)}
                      >
                        <span>{eff}</span>
                        {eff === session.effort && <Check size={12} color="var(--accent-primary)" />}
                      </DropdownMenu.Item>
                    ))}
                  </DropdownMenu.Content>
                </DropdownMenu.Portal>
              </DropdownMenu.Root>

              {/* Permission Selector — Plan B 2-state respecting bot.permissionPolicy ceiling (P1-07) */}
              <DropdownMenu.Root>
                <DropdownMenu.Trigger asChild>
                  <button
                    type="button"
                    className="ui-btn ui-btn-ghost ui-btn-xs mono"
                    title={`本次发送权限档位（当前 Bot 上限：${botPermissionBadgeShortLabel}）`}
                    style={{ flexShrink: 0 }}
                  >
                    <span>{permissionLevel === "L0" ? "L0" : "L1"}</span>
                    <ChevronDown size={11} />
                  </button>
                </DropdownMenu.Trigger>
                <DropdownMenu.Portal>
                  <DropdownMenu.Content className="radix-menu" side="top" align="start" sideOffset={6}>
                    {(
                      [
                        ["L0", "L0 · 只读（禁止写文件/执行命令）"],
                        ["L1", "L1 · 可读写（高危操作强制审批）"],
                      ] as const
                    ).map(([lvl, label]) => {
                      const exceedsCeiling = PERMISSION_RANK[lvl] > botPermissionCeiling;
                      return (
                        <DropdownMenu.Item
                          key={lvl}
                          disabled={exceedsCeiling}
                          className="radix-menu-item"
                          style={exceedsCeiling ? { opacity: 0.45, cursor: "not-allowed" } : undefined}
                          onSelect={() => {
                            if (!exceedsCeiling) setPermissionLevel(lvl);
                          }}
                        >
                          <span>
                            {label}
                            {exceedsCeiling && (
                              <span style={{ fontSize: 10.5, color: "var(--text-muted)", marginLeft: 6 }}>
                                (超出 Bot 上限 {botPermissionBadgeShortLabel})
                              </span>
                            )}
                          </span>
                          {lvl === permissionLevel && <Check size={12} color="var(--accent-primary)" />}
                        </DropdownMenu.Item>
                      );
                    })}
                  </DropdownMenu.Content>
                </DropdownMenu.Portal>
              </DropdownMenu.Root>
            </div>

            <div
              className="nous-composer-actions"
              style={{ display: "flex", alignItems: "center", gap: 6, flexShrink: 0, whiteSpace: "nowrap" }}
            >
              {/* Configurable Send Shortcut Toggle Pill (Enter vs Cmd/Ctrl+Enter) */}
              <DropdownMenu.Root>
                <DropdownMenu.Trigger asChild>
                  <button
                    type="button"
                    data-testid="send-shortcut-toggle"
                    data-send-shortcut={activeSendShortcut}
                    className="ui-btn ui-btn-ghost ui-btn-xs"
                    title={`发送快捷键设置：${shortcutLabels.hintText}`}
                    style={{
                      flexShrink: 0,
                      color: "var(--text-muted)",
                      fontSize: 11,
                      gap: 3,
                    }}
                  >
                    <CornerDownLeft size={11} style={{ flexShrink: 0 }} />
                    <span className="mono">{shortcutLabels.compactPillLabel}</span>
                    <ChevronDown size={10} style={{ flexShrink: 0 }} />
                  </button>
                </DropdownMenu.Trigger>
                <DropdownMenu.Portal>
                  <DropdownMenu.Content className="radix-menu" side="top" align="end" sideOffset={6}>
                    <div
                      style={{
                        padding: "4px 8px",
                        fontSize: 10.5,
                        fontWeight: 600,
                        color: "var(--text-muted)",
                      }}
                    >
                      发送快捷键偏好
                    </div>
                    <DropdownMenu.Item
                      data-testid="send-shortcut-opt-enter"
                      className="radix-menu-item"
                      onSelect={() => handleSelectSendShortcut("enter")}
                    >
                      <span>{shortcutLabels.enterOptionLabel}</span>
                      {activeSendShortcut === "enter" && (
                        <Check size={12} color="var(--accent-primary)" />
                      )}
                    </DropdownMenu.Item>
                    <DropdownMenu.Item
                      data-testid="send-shortcut-opt-mod-enter"
                      className="radix-menu-item"
                      onSelect={() => handleSelectSendShortcut("mod_enter")}
                    >
                      <span>{shortcutLabels.modEnterOptionLabel}</span>
                      {activeSendShortcut === "mod_enter" && (
                        <Check size={12} color="var(--accent-primary)" />
                      )}
                    </DropdownMenu.Item>
                  </DropdownMenu.Content>
                </DropdownMenu.Portal>
              </DropdownMenu.Root>

              {isRunning && (
                <button
                  type="button"
                  className="ui-btn ui-btn-danger ui-btn-sm nous-touch-target"
                  onClick={() => void onCancel()}
                  title="原子中止当前会话及子任务"
                  style={{ whiteSpace: "nowrap" }}
                >
                  <OctagonX size={14} />
                  <span>停止</span>
                </button>
              )}

              <button
                id="send-turn-btn"
                type="button"
                className="ui-btn ui-btn-primary ui-btn-sm nous-touch-target"
                disabled={
                  isViewingOlderSegment ||
                  sending ||
                  (isRollbackEdit && (isRunning || rollingBackTurn !== null)) ||
                  (!prompt.trim() && attachments.length === 0)
                }
                onClick={() => void onSendOrSteer()}
                title={
                  isRollbackEdit
                    ? `回退并重发 (${shortcutLabels.sendComboLabel})`
                    : isRunning
                      ? `中途纠偏 (${shortcutLabels.sendComboLabel})`
                      : `发送 (${shortcutLabels.sendComboLabel})`
                }
                style={{ whiteSpace: "nowrap" }}
              >
                {isRollbackEdit ? (
                  <RotateCcw size={13} />
                ) : isRunning ? (
                  <Zap size={13} />
                ) : (
                  <ArrowUp size={14} />
                )}
                <span>{isRollbackEdit ? "回退并重发" : isRunning ? "中途纠偏" : "发送"}</span>
              </button>
            </div>
          </div>
        </div>
      </div>
    </div>
  );
}

export interface RollbackOnlyConfirmDialogProps {
  plan: RollbackOnlyPlan | null;
  backfillChecked: boolean;
  onChangeBackfillChecked: (checked: boolean) => void;
  rollingBack: boolean;
  onClose: () => void;
  onConfirm: () => Promise<void>;
}

/**
 * Controlled Radix Dialog for Rollback-Only ("从此轮回滚" / "仅回退") with a default-checked
 * "同时将撤回消息回填至输入框" option so users can immediately inspect or refine recalled prompts.
 */
export function RollbackOnlyConfirmDialog({
  plan,
  backfillChecked,
  onChangeBackfillChecked,
  rollingBack,
  onClose,
  onConfirm,
}: RollbackOnlyConfirmDialogProps) {
  const cancelBtnRef = useRef<HTMLButtonElement | null>(null);
  return (
    <Dialog.Root
      open={Boolean(plan)}
      onOpenChange={(open) => {
        if (!open && !rollingBack) onClose();
      }}
    >
      <Dialog.Portal>
        <Dialog.Overlay className="radix-overlay" style={{ zIndex: 90 }} />
        <Dialog.Content
          className="radix-content"
          data-testid="rollback-only-dialog"
          style={{ zIndex: 91, width: "min(450px, calc(100vw - 24px))", padding: 20 }}
          onOpenAutoFocus={(e) => {
            e.preventDefault();
            cancelBtnRef.current?.focus();
          }}
          onCloseAutoFocus={(e) => e.preventDefault()}
        >
          {plan && (
            <div style={{ display: "flex", flexDirection: "column", gap: 14 }}>
              <div style={{ display: "flex", alignItems: "flex-start", justifyContent: "space-between", gap: 10 }}>
                <div style={{ display: "flex", alignItems: "center", gap: 10, minWidth: 0 }}>
                  <div
                    style={{
                      width: 32,
                      height: 32,
                      borderRadius: "var(--radius-md)",
                      flexShrink: 0,
                      display: "flex",
                      alignItems: "center",
                      justifyContent: "center",
                      background: "var(--status-danger-bg)",
                      color: "var(--status-danger)",
                    }}
                  >
                    <AlertTriangle size={17} />
                  </div>
                  <Dialog.Title style={{ margin: 0, fontSize: 15, fontWeight: 650, lineHeight: 1.35 }}>
                    {plan.confirm.title}
                  </Dialog.Title>
                </div>
                <Dialog.Close asChild>
                  <button
                    type="button"
                    className="ui-btn ui-btn-ghost ui-btn-xs"
                    aria-label="关闭回滚确认框"
                  >
                    <X size={15} />
                  </button>
                </Dialog.Close>
              </div>

              <Dialog.Description
                style={{
                  margin: 0,
                  fontSize: 13,
                  lineHeight: 1.6,
                  color: "var(--text-secondary)",
                  whiteSpace: "pre-line",
                }}
              >
                {plan.confirm.description}
              </Dialog.Description>

              {plan.confirm.detail && (
                <div
                  className="mono"
                  style={{
                    padding: "8px 10px",
                    borderRadius: "var(--radius-sm)",
                    border: "1px solid var(--border-hairline)",
                    background: "var(--bg-subtle)",
                    fontSize: 12,
                    color: "var(--text-primary)",
                    wordBreak: "break-all",
                  }}
                >
                  {plan.confirm.detail}
                </div>
              )}

              {plan.recalledTurn && (
                <label
                  style={{
                    display: "flex",
                    flexDirection: "column",
                    gap: 5,
                    padding: "9px 11px",
                    borderRadius: "var(--radius-sm)",
                    border: "1px solid var(--border-hairline)",
                    background: "var(--bg-subtle)",
                    cursor: "pointer",
                    fontSize: 12.5,
                  }}
                >
                  <span style={{ display: "inline-flex", alignItems: "center", gap: 8, fontWeight: 500 }}>
                    <input
                      type="checkbox"
                      data-testid="rollback-backfill-checkbox"
                      checked={backfillChecked}
                      onChange={(e) => onChangeBackfillChecked(e.target.checked)}
                    />
                    <span>同时将撤回消息回填至输入框</span>
                  </span>
                  <span
                    style={{
                      fontSize: 11.5,
                      color: "var(--text-muted)",
                      paddingLeft: 22,
                      overflow: "hidden",
                      textOverflow: "ellipsis",
                      whiteSpace: "nowrap",
                    }}
                  >
                    第 {plan.recalledTurn.turnIndex} 轮：
                    {plan.recalledTurn.text.slice(0, 80) || "（含附件）"}
                    {plan.recalledTurn.artifacts.length > 0
                      ? ` · ${plan.recalledTurn.artifacts.length} 个附件`
                      : ""}
                  </span>
                </label>
              )}

              <div style={{ display: "flex", justifyContent: "flex-end", gap: 8, marginTop: 4 }}>
                <button
                  ref={cancelBtnRef}
                  type="button"
                  autoFocus
                  className="ui-btn ui-btn-sm"
                  disabled={rollingBack}
                  onClick={onClose}
                >
                  取消
                </button>
                <button
                  type="button"
                  data-testid="confirm-rollback-only-btn"
                  className="ui-btn ui-btn-sm ui-btn-danger-solid"
                  disabled={rollingBack}
                  onClick={() => void onConfirm()}
                >
                  {rollingBack ? "回滚中..." : plan.confirm.confirmLabel}
                </button>
              </div>
            </div>
          )}
        </Dialog.Content>
      </Dialog.Portal>
    </Dialog.Root>
  );
}
