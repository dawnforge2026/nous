import { useState } from "react";
import { toast } from "sonner";
import { Loader2, Radio, Send } from "lucide-react";
import { followupRace, type SessionRaceRecord } from "../../lib/api.js";
import { useImeCompositionGuard } from "../../lib/ime.js";
import { isMacOS } from "../../lib/platform.js";

export interface RaceBroadcastComposerProps {
  hubUrl: string;
  race: SessionRaceRecord;
  onAfterBroadcast: () => Promise<void>;
}

export function RaceBroadcastComposer({
  hubUrl,
  race,
  onAfterBroadcast,
}: RaceBroadcastComposerProps) {
  const [expanded, setExpanded] = useState(true);
  const [prompt, setPrompt] = useState("");
  const [sending, setSending] = useState(false);
  const ime = useImeCompositionGuard();
  const modKey = isMacOS() ? "⌘" : "Ctrl";

  const activeLanes = race.lanes.filter((l) => l.status !== "eliminated");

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
      style={{
        borderTop: "1px solid var(--border-hairline)",
        background: "color-mix(in srgb, var(--accent-primary) 3%, var(--bg-surface))",
        padding: expanded ? "8px 12px" : "4px 12px",
        flexShrink: 0,
      }}
    >
      <div
        style={{
          display: "flex",
          alignItems: "center",
          justifyContent: "space-between",
          gap: 8,
          marginBottom: expanded ? 6 : 0,
        }}
      >
        <div style={{ display: "inline-flex", alignItems: "center", gap: 6, fontSize: 12, fontWeight: 600 }}>
          <Radio size={12} color="var(--accent-primary)" />
          <span>竞技场广播追问</span>
          <span className="ui-badge" style={{ fontSize: 10 }}>
            同步发送到全部 {activeLanes.length} 条活跃赛道
          </span>
        </div>
        <button
          type="button"
          data-testid="race-broadcast-mode-toggle"
          className="ui-btn ui-btn-ghost ui-btn-xs"
          onClick={() => setExpanded((v) => !v)}
        >
          {expanded ? "收起（仅单栏回复）" : "展开广播追问栏"}
        </button>
      </div>

      {expanded && (
        <div style={{ display: "flex", alignItems: "flex-end", gap: 8 }}>
          <textarea
            data-testid="race-broadcast-input"
            className="ui-textarea"
            rows={2}
            placeholder={`向全部 ${activeLanes.length} 条未淘汰赛道同步广播追问（${modKey}+Enter 发送）...`}
            value={prompt}
            onChange={(e) => setPrompt(e.target.value)}
            {...ime.compositionProps}
            onKeyDown={(e) => {
              if (ime.isImeEnterOrComposing(e)) return;
              if (e.key === "Enter" && (e.metaKey || e.ctrlKey) && !e.altKey) {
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
