import { ArrowDownRight, MessageSquareWarning, ShieldAlert, ShieldCheck, Webhook } from "lucide-react";
import type { BotSummary } from "../lib/api.js";

export interface SecurityGovernancePanelProps {
  hubUrl?: string;
  bots?: BotSummary[];
}

const HUB_SECURITY_REDLINES = [
  {
    id: "outbound-im-channel",
    title: "IM 外部通道消息外发单次确认",
    tag: "nous_channel_send",
    Icon: MessageSquareWarning,
    description:
      "通过 nous_channel_send 向飞书、Telegram 等外部 IM 发送消息时，一律强制要求 Owner 单次确认（denyAllowSession），永不缓存放行，避免未审外发。",
  },
  {
    id: "protected-devices-and-credentials",
    title: "个人设备保护与凭据/密码管理器硬黑名单",
    tag: "protectedDevices · APP_DENYLISTED",
    Icon: ShieldAlert,
    description:
      "个人受保护移动设备（protectedDevices）、密码管理器 / 2FA 验证器 / Keychain 等凭据敏感应用（APP_DENYLISTED）及浏览器文件上传凭据路径均受系统级硬拦截保护。",
  },
  {
    id: "hub-lifecycle-guard-hooks",
    title: "显式 Hub 生命周期守卫 Hooks（MCP 单调收紧）",
    tag: "before_tool_call",
    Icon: Webhook,
    description:
      "由管理员在下方 Lifecycle Hooks Studio 配置的 before_tool_call 守卫 Hook 仅对受控 MCP 工具生效，且仅支持单调收紧（拒绝或升级为单次人工确认），无法放宽只读限制。",
  },
] as const;

export function SecurityGovernancePanel(_props: SecurityGovernancePanelProps) {
  const handleJumpToHooks = (e: React.MouseEvent<HTMLAnchorElement>) => {
    e.preventDefault();
    if (typeof document === "undefined") return;
    const target =
      document.getElementById("lifecycle-hooks-studio") ??
      document.querySelector('[data-testid="lifecycle-hooks-studio"]');
    target?.scrollIntoView({ behavior: "smooth", block: "start" });
  };

  return (
    <section
      data-testid="security-redlines-overview"
      className="v2-settings-card nous-studio-card"
      style={{ display: "flex", flexDirection: "column", gap: 12 }}
    >
      <div className="nous-studio-section-head">
        <div style={{ display: "flex", flexDirection: "column", gap: 3 }}>
          <div className="nous-studio-section-title" style={{ fontSize: 14 }}>
            <ShieldCheck size={15} color="var(--accent-primary)" />
            <span>安全红线总览 (Security Redlines Overview)</span>
            <span className="ui-badge mono">3 条 Hub 硬红线</span>
          </div>
          <div className="nous-studio-section-desc">
            会话默认采用 4 档权限模式（Full Access / Auto Edit / Ask / Read Only）；以下 3 条 Hub 安全红线在所有模式下均持续生效且不可缓存跳过。
          </div>
        </div>
        <a
          href="#lifecycle-hooks-studio"
          data-testid="security-redlines-hooks-link"
          className="ui-btn ui-btn-subtle ui-btn-xs"
          onClick={handleJumpToHooks}
          style={{ textDecoration: "none", flexShrink: 0 }}
        >
          <span>Lifecycle Hooks Studio</span>
          <ArrowDownRight size={12} />
        </a>
      </div>

      <div style={{ display: "flex", flexDirection: "column", gap: 8 }}>
        {HUB_SECURITY_REDLINES.map((redline, idx) => {
          const Icon = redline.Icon;
          return (
            <div
              key={redline.id}
              data-testid={`security-redline-${redline.id}`}
              style={{
                display: "flex",
                alignItems: "flex-start",
                gap: 10,
                padding: "9px 11px",
                borderRadius: "var(--radius-sm)",
                border: "1px solid var(--border-hairline)",
                background: "var(--bg-subtle)",
              }}
            >
              <Icon
                size={15}
                color="var(--accent-primary)"
                style={{ flexShrink: 0, marginTop: 2 }}
              />
              <div style={{ display: "flex", flexDirection: "column", gap: 3, minWidth: 0, flex: 1 }}>
                <div style={{ display: "flex", alignItems: "center", gap: 6, flexWrap: "wrap" }}>
                  <span style={{ fontSize: 12.5, fontWeight: 650 }}>
                    {idx + 1}. {redline.title}
                  </span>
                  <code className="ui-badge mono" style={{ fontSize: 10.5 }}>
                    {redline.tag}
                  </code>
                </div>
                <div style={{ fontSize: 12, color: "var(--text-secondary)", lineHeight: 1.5 }}>
                  {redline.description}
                </div>
              </div>
            </div>
          );
        })}
      </div>
    </section>
  );
}
