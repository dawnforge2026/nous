import { useEffect, useState } from "react";
import * as Dialog from "@radix-ui/react-dialog";
import { Keyboard, X } from "lucide-react";
import { formatShortcut, inspectorShortcutLabel, isMacOS, sidechatShortcutLabel } from "../../lib/platform.js";

export const TOGGLE_SHORTCUT_CHEATSHEET_EVENT = "nous:toggle-shortcut-cheatsheet";

export interface ShortcutItem {
  label: string;
  keys: string[];
}

export interface ShortcutGroup {
  id: string;
  title: string;
  items: ShortcutItem[];
}

export function buildShortcutGroups(isMacOverride?: boolean): ShortcutGroup[] {
  const isMac = isMacOverride ?? isMacOS();
  const fmt = (key: string, opts?: { shift?: boolean; alt?: boolean }) =>
    formatShortcut(key, { ...opts, isMac });
  const inspectorKey = inspectorShortcutLabel(isMac);

  return [
    {
      id: "navigation",
      title: "导航 Navigation",
      items: [
        { label: "全局命令与搜索面板", keys: [fmt("K")] },
        { label: "全局全文搜索 (会话 · 需求 · 文档)", keys: [fmt("F", { shift: true })] },
        { label: "切换「待你处理」抽屉", keys: [fmt("I", { shift: true })] },
        { label: "折叠 / 展开侧边栏", keys: [fmt("B")] },
        { label: "历史会话后退 / 前进", keys: [fmt("["), fmt("]")] },
        { label: "打开系统设置", keys: [fmt(",")] },
      ],
    },
    {
      id: "conversation",
      title: "对话 Conversation",
      items: [
        { label: "新建对话", keys: [fmt("N")] },
        { label: "在当前对话 / 文件预览中查找", keys: [fmt("F")] },
        { label: "打开 / 关闭对话轮次大纲", keys: [fmt("O", { shift: true })] },
        { label: "侧边栏分屏对比打开会话", keys: [isMac ? "⌘+点击" : "Ctrl+点击"] },
        { label: "命令面板 · 筛选系统命令", keys: [">"] },
        { label: "命令面板 · 筛选 Bot 军团", keys: ["@"] },
        { label: "命令面板 · 筛选需求与项目", keys: ["#"] },
      ],
    },
    {
      id: "workspace",
      title: "工作区 Workspace",
      items: [
        { label: "打开 / 收起旁聊 (Side Chat)", keys: [sidechatShortcutLabel(isMac)] },
        { label: "切换右侧工作区 / 检查器", keys: [inspectorKey] },
        { label: "关闭分屏对比视图", keys: ["Shift+Esc"] },
        { label: "关闭右侧检查器或弹窗", keys: ["Esc"] },
        { label: "显示 / 隐藏快捷键一览", keys: ["?"] },
      ],
    },
  ];
}

export interface ShortcutCheatSheetModalProps {
  open?: boolean;
  onOpenChange?: (open: boolean) => void;
}

export function ShortcutCheatSheetModal({
  open: controlledOpen,
  onOpenChange,
}: ShortcutCheatSheetModalProps) {
  const [internalOpen, setInternalOpen] = useState(false);
  const isControlled = typeof controlledOpen === "boolean";
  const open = isControlled ? controlledOpen : internalOpen;

  const setOpen = (next: boolean | ((prev: boolean) => boolean)) => {
    const resolved = typeof next === "function" ? next(open) : next;
    if (!isControlled) setInternalOpen(resolved);
    onOpenChange?.(resolved);
  };

  useEffect(() => {
    if (typeof window === "undefined") return undefined;
    const onToggle = () => {
      setOpen((prev) => !prev);
    };
    window.addEventListener(TOGGLE_SHORTCUT_CHEATSHEET_EVENT, onToggle);
    return () => window.removeEventListener(TOGGLE_SHORTCUT_CHEATSHEET_EVENT, onToggle);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [open, isControlled]);

  const groups = buildShortcutGroups();

  return (
    <Dialog.Root open={open} onOpenChange={(next) => setOpen(next)}>
      <Dialog.Portal>
        <Dialog.Overlay className="radix-overlay" />
        <Dialog.Content
          className="radix-content"
          data-testid="shortcut-cheatsheet-modal"
          style={{ maxWidth: 560, padding: 20, display: "flex", flexDirection: "column", gap: 16 }}
        >
          <div style={{ display: "flex", alignItems: "center", justifyContent: "space-between", gap: 10 }}>
            <div style={{ display: "flex", alignItems: "center", gap: 8 }}>
              <Keyboard size={16} style={{ color: "var(--text-secondary)" }} />
              <Dialog.Title style={{ margin: 0, fontSize: 15, fontWeight: 650 }}>
                键盘快捷键一览
              </Dialog.Title>
            </div>
            <Dialog.Close asChild>
              <button type="button" className="nous-icon-btn" aria-label="关闭快捷键面板">
                <X size={15} />
              </button>
            </Dialog.Close>
          </div>

          <Dialog.Description style={{ margin: 0, fontSize: 12, color: "var(--text-muted)" }}>
            在非输入焦点下按 <kbd className="nous-kbd">?</kbd> 可随时打开或关闭此面板。
          </Dialog.Description>

          <div style={{ display: "flex", flexDirection: "column", gap: 14 }}>
            {groups.map((group) => (
              <section key={group.id} style={{ display: "flex", flexDirection: "column", gap: 6 }}>
                <div
                  style={{
                    fontSize: "var(--font-size-xs)",
                    fontWeight: 600,
                    color: "var(--text-muted)",
                    letterSpacing: "0.03em",
                  }}
                >
                  {group.title}
                </div>
                <div
                  className="nous-card"
                  style={{
                    padding: "4px 10px",
                    display: "flex",
                    flexDirection: "column",
                  }}
                >
                  {group.items.map((item, idx) => (
                    <div
                      key={item.label}
                      style={{
                        display: "flex",
                        alignItems: "center",
                        justifyContent: "space-between",
                        gap: 12,
                        padding: "7px 2px",
                        borderTop: idx > 0 ? "1px solid var(--border-hairline)" : undefined,
                      }}
                    >
                      <span style={{ fontSize: "var(--font-size-base)", color: "var(--text-primary)" }}>
                        {item.label}
                      </span>
                      <span style={{ display: "inline-flex", alignItems: "center", gap: 4, flexShrink: 0 }}>
                        {item.keys.map((k) => (
                          <kbd key={k} className="nous-kbd">
                            {k}
                          </kbd>
                        ))}
                      </span>
                    </div>
                  ))}
                </div>
              </section>
            ))}
          </div>
        </Dialog.Content>
      </Dialog.Portal>
    </Dialog.Root>
  );
}
