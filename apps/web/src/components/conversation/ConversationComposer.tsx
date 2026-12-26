import type { ClipboardEvent, Dispatch, RefObject, SetStateAction } from "react";
import * as DropdownMenu from "@radix-ui/react-dropdown-menu";
import {
  ArrowUp,
  Check,
  ChevronDown,
  OctagonX,
  Paperclip,
  X,
  Zap,
} from "lucide-react";
import type { PermissionCapability, SessionSummary } from "../../lib/api.js";
import { useImeCompositionGuard } from "../../lib/ime.js";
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
  onCancel,
  onSendOrSteer,
}: ConversationComposerProps) {
  const composerIme = useImeCompositionGuard();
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

        <div
          style={{
            border: "1px solid var(--border-strong)",
            borderRadius: 14,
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
              if (e.key === "Enter" && !e.shiftKey) {
                e.preventDefault();
                void onSendOrSteer();
              }
            }}
            placeholder={
              isViewingOlderSegment
                ? "当前为只读历史分段，请点击上方「回到最新段」继续对话..."
                : session.status === "awaiting_approval"
                  ? "等待高危操作审批中 · 可在上方审批、点击停止或输入实时纠偏..."
                  : isRunning
                    ? "任务运行中 · 输入内容回车可直接中途插话纠偏 (Live Steer)..."
                    : `输入指令、${pasteShortcutLabel} 粘贴截图或拖拽文件（Enter 发送，Shift+Enter 换行）...`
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
                  (!prompt.trim() && attachments.length === 0)
                }
                onClick={() => void onSendOrSteer()}
                style={{ whiteSpace: "nowrap" }}
              >
                {isRunning ? <Zap size={13} /> : <ArrowUp size={14} />}
                <span>{isRunning ? "中途纠偏" : "发送"}</span>
              </button>
            </div>
          </div>
        </div>
      </div>
    </div>
  );
}
