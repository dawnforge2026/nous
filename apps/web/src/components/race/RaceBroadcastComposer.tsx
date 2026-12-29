import { useMemo, useState } from "react";
import { toast } from "sonner";
import { Columns2, Loader2, Radio, Send } from "lucide-react";
import { followupRace, type SessionRaceRecord } from "../../lib/api.js";
import {
  formatSendShortcutLabels,
  shouldTriggerComposerSend,
  useComposerSendShortcut,
  useImeCompositionGuard,
} from "../../lib/ime.js";

export type RaceComposerMode = "broadcast" | "per_pane";

export interface RaceBroadcastComposerProps {
  hubUrl: string;
  race: SessionRaceRecord;
  composerMode?: RaceComposerMode;
  onChangeComposerMode?: (next: RaceComposerMode) => void;
  onAfterBroadcast: () => Promise<void>;
}

export function RaceBroadcastComposer({
  hubUrl,
  race,
  composerMode: controlledMode,
  onChangeComposerMode,
  onAfterBroadcast,
}: RaceBroadcastComposerProps) {
  const [internalMode, setInternalMode] = useState<RaceComposerMode>("broadcast");
  const mode: RaceComposerMode = controlledMode ?? internalMode;
  const setMode = (next: RaceComposerMode) => {
    if (onChangeComposerMode) {
      onChangeComposerMode(next);
    } else {
      setInternalMode(next);
    }
  };

  const [prompt, setPrompt] = useState("");
  const [sending, setSending] = useState(false);
  const ime = useImeCompositionGuard();
  const sendShortcut = useComposerSendShortcut();
  const sendShortcutLabels = useMemo(() => formatSendShortcutLabels(sendShortcut), [sendShortcut]);

  const activeLanes = race.lanes.filter((l) => l.status !== "eliminated");
  const isBroadcastMode = mode === "broadcast";

  async function handleSend() {
    const clean = prompt.trim();
    if (!clean || sending || activeLanes.length === 0) return;
    if (ime.isRecentlyComposing()) return;
    setSending(true);
    try {
      const res = await followupRace(hubUrl, race.id, { prompt: clean });
      setPrompt("");
      toast.success(`已向 ${res.dispatched.length} 条活跃赛道同步广播追问`, {
        ...(res.skipped.length > 0
          ? { description: `已自动跳过 ${res.skipped.length} 条已淘汰/不可用赛道` }
          : {}),
      });
      await onAfterBroadcast();
    } catch (err) {
      toast.error(err instanceof Error ? err.message : "广播追问失败");
    } finally {
      setSending(false);
    }
  }

  return (
    <div
      data-testid="race-broadcast-composer"
      data-composer-mode={mode}
      style={{
        borderTop: "1px solid var(--border-hairline)",
        background: "color-mix(in srgb, var(--accent-primary) 3%, var(--bg-surface))",
        padding: isBroadcastMode ? "8px 14px 10px" : "5px 14px",
        flexShrink: 0,
      }}
    >
      <div
        style={{
          display: "flex",
          alignItems: "center",
          justifyContent: "space-between",
          gap: 8,
          marginBottom: isBroadcastMode ? 7 : 0,
          flexWrap: "wrap",
        }}
      >
        <div style={{ display: "inline-flex", alignItems: "center", gap: 6, fontSize: 12, fontWeight: 600 }}>
          <Radio size={12} color="var(--accent-primary)" />
          <span>同步广播追问</span>
          <span className="ui-badge" style={{ fontSize: 10 }}>
            {isBroadcastMode
              ? `同时发往 ${activeLanes.length} 条活跃赛道`
              : "当前为单栏独立输入模式"}
          </span>
        </div>

        {/* Mutually Exclusive Mode Switcher: Broadcast (N lanes) <-> Per-Pane */}
        <div
          style={{
            display: "inline-flex",
            padding: 2,
            borderRadius: "var(--radius-sm)",
            background: "var(--bg-subtle)",
            border: "1px solid var(--border-hairline)",
            gap: 2,
          }}
        >
          <button
            type="button"
            data-testid="race-composer-mode-broadcast"
            aria-pressed={isBroadcastMode}
            className={`ui-btn ui-btn-xs ${isBroadcastMode ? "ui-btn-primary" : "ui-btn-ghost"}`}
            onClick={() => setMode("broadcast")}
          >
            <Radio size={11} />
            <span>同步广播 ({activeLanes.length} 路)</span>
          </button>
          <button
            type="button"
            data-testid="race-composer-mode-per-pane"
            aria-pressed={!isBroadcastMode}
            className={`ui-btn ui-btn-xs ${!isBroadcastMode ? "ui-btn-primary" : "ui-btn-ghost"}`}
            onClick={() => setMode("per_pane")}
          >
            <Columns2 size={11} />
            <span>单栏独立回复</span>
          </button>
        </div>
      </div>

      {isBroadcastMode && (
        <div style={{ display: "flex", alignItems: "flex-end", gap: 8 }}>
          <textarea
            data-testid="race-broadcast-input"
            data-send-shortcut={sendShortcut}
            className="ui-textarea"
            rows={2}
            placeholder={`向全部 ${activeLanes.length} 条未淘汰赛道同步广播追问（${sendShortcutLabels.sendComboLabel} 发送）...`}
            value={prompt}
            onChange={(e) => setPrompt(e.target.value)}
            {...ime.compositionProps}
            onKeyDown={(e) => {
              if (ime.isImeEnterOrComposing(e)) return;
              if (shouldTriggerComposerSend(e, sendShortcut)) {
                e.preventDefault();
                void handleSend();
              }
            }}
            style={{ flex: 1, resize: "none", minHeight: 46, maxHeight: 110 }}
          />
          <button
            type="button"
            data-testid="race-broadcast-send-btn"
            className="ui-btn ui-btn-primary ui-btn-sm"
            disabled={sending || !prompt.trim() || activeLanes.length === 0}
            onClick={() => void handleSend()}
            style={{ height: 40, flexShrink: 0 }}
          >
            {sending ? <Loader2 size={13} className="animate-spin" /> : <Send size={13} />}
            <span>广播 ({activeLanes.length})</span>
          </button>
        </div>
      )}
    </div>
  );
}
