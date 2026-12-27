import { readFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { describe, expect, it } from "vitest";
import { parseChannelMessage, type ConversationTurn } from "./lib/chat-stream.js";
import {
  isSyntheticSystemTurn,
  parseSystemTurnEnvelope,
} from "./lib/system-turn-envelopes.js";
import {
  appendVideoFirstFrameFragment,
  ArtifactGallery,
} from "./components/conversation/ArtifactGallery.js";
import { ConversationComposer } from "./components/conversation/ConversationComposer.js";
import { SystemEventCard } from "./components/conversation/SystemEventCard.js";
import {
  extractLatestThinkingFragment,
  ThinkingBlock,
} from "./components/conversation/ToolTimelineGroup.js";
import { ConversationTurnBlock } from "./components/conversation/TurnBlock.js";
import { resolveRetainedLiveBuffers } from "./components/conversation/useConversationStream.js";
import type { SessionSummary, UploadedArtifactRef } from "./lib/api.js";
import type { PendingAttachment } from "./components/conversation/helpers.js";

const SRC_ROOT = dirname(fileURLToPath(import.meta.url));

function makeSession(overrides: Partial<SessionSummary> = {}): SessionSummary {
  return {
    id: "sess_w33",
    botId: "bot_1",
    nodeId: "node_1",
    status: "idle",
    generation: 1,
    provider: "codex-acp",
    model: "gpt-5.4",
    effort: "high",
    turnCount: 1,
    totalInputTokens: 100,
    totalCachedTokens: 0,
    totalOutputTokens: 50,
    createdAt: 1_700_000_000_000,
    updatedAt: 1_700_000_010_000,
    ...overrides,
  };
}

describe("UI v2 Wave 3.3 — ThinkingBlock, SystemEventCard, Unified Rail, Artifact Resilience & Media Polish", () => {
  // =========================================================================
  // 1. Unified ThinkingBlock Visual Shell & Zero-Jitter Stream Handoff
  // =========================================================================

  it("extractLatestThinkingFragment picks last non-empty cleaned line and ThinkingBlock shares one 34px header shell", () => {
    expect(
      extractLatestThinkingFragment("First line\n\n### **Step 2:** checking `turn-lifecycle.ts`\n   "),
    ).toBe("Step 2: checking turn-lifecycle.ts");

    const liveHtml = renderToStaticMarkup(
      createElement(ThinkingBlock, {
        text: "Step 1: inspect files\nStep 2: verify layout bounds",
        live: true,
      }),
    );
    const doneHtml = renderToStaticMarkup(
      createElement(ThinkingBlock, {
        text: "Step 1: inspect files\nStep 2: verify layout bounds",
        durationMs: 4_200,
        live: false,
      }),
    );

    expect(liveHtml).toContain("nous-thinking-block");
    expect(liveHtml).toContain("nous-thinking-header");
    expect(liveHtml).toContain('data-live="true"');
    expect(liveHtml).toContain("Step 2: verify layout bounds");
    expect(liveHtml).not.toContain("nous-thinking-live-viewport");

    expect(doneHtml).toContain("nous-thinking-block");
    expect(doneHtml).toContain("nous-thinking-header");
    expect(doneHtml).toContain('data-live="false"');
    expect(doneHtml).toContain("已深度思考 · 4.2s");
    expect(doneHtml).not.toContain("nous-thinking-disclosure");

    // Verify CSS enforces identical 34px height for collapsed live/done header and 30px for SessionPlanBar
    const css = readFileSync(join(SRC_ROOT, "styles", "conversation-v2.css"), "utf8").replace(
      /\r\n/g,
      "\n",
    );
    expect(css).toMatch(/\.nous-thinking-header\s*\{[^}]*height:\s*34px;[^}]*min-height:\s*34px;/);
    expect(css).toMatch(
      /\.nous-plan-bar\.nous-plan-pill-complete\s+\.nous-plan-bar-header\s*\{[^}]*height:\s*30px;[^}]*min-height:\s*30px;/,
    );
  });

  it("resolveRetainedLiveBuffers prevents 1-frame empty collapse between WS clear and durable assistantFinal arrival", () => {
    const retained = {
      sessionId: "sess_w33",
      turnIndex: 3,
      text: "Final streamed answer text",
      thinking: "Streamed thinking summary",
    };

    // During WS clear -> fetchSessionEvents gap (turn 3 still has no assistantFinal)
    const bridged = resolveRetainedLiveBuffers({
      activeStreamSessionId: "sess_w33",
      lastTurn: { turnIndex: 3, assistantFinal: undefined, error: undefined, cancelled: false },
      hasOptimisticMsg: false,
      liveText: "",
      liveThinking: "",
      retained,
    });
    expect(bridged.effectiveLiveText).toBe("Final streamed answer text");
    expect(bridged.effectiveLiveThinking).toBe("Streamed thinking summary");
    expect(bridged.shouldClearRetained).toBe(false);

    // Once durable assistantFinal arrives on turn 3 -> clears retained cleanly
    const settled = resolveRetainedLiveBuffers({
      activeStreamSessionId: "sess_w33",
      lastTurn: {
        turnIndex: 3,
        assistantFinal: { eventId: "evt_f3", seq: 10, finalText: "Final streamed answer text", createdAt: 100 },
        error: undefined,
        cancelled: false,
      },
      hasOptimisticMsg: false,
      liveText: "",
      liveThinking: "",
      retained,
    });
    expect(settled.effectiveLiveText).toBe("");
    expect(settled.effectiveLiveThinking).toBe("");
    expect(settled.shouldClearRetained).toBe(true);

    // Switching sessions clears retained immediately
    const switched = resolveRetainedLiveBuffers({
      activeStreamSessionId: "sess_other",
      lastTurn: null,
      hasOptimisticMsg: false,
      liveText: "",
      liveThinking: "",
      retained,
    });
    expect(switched.effectiveLiveText).toBe("");
    expect(switched.shouldClearRetained).toBe(true);
  });

  // =========================================================================
  // 2. Built-In Synthetic System Turn Cards & Channel-Bridge Cleanup
  // =========================================================================

  it("parses and renders all built-in synthetic system turn envelopes as calm SystemEventCards (never human bubbles)", () => {
    const lifecycleRaw = [
      "[LIFECYCLE_REPORT operationId=op_123 action=upgrade status=succeeded]",
      "Profile: oss",
      "Version transition: 0.9.1 -> 0.10.0 (targetRef=v0.10.0, sourceKind=release)",
      "Rollback status: none",
      "Online nodes (2/2):",
      "- mac-studio (darwin/arm64)",
      "- dev-linux (linux/x64)",
      "",
      "Lifecycle summary:",
      "Upgrade verified cleanly across both nodes.",
      "",
      "Log excerpt (/var/log/nous/op_123.log):",
      "```text",
      "[ok] healthcheck passed",
      "```",
      "",
      "Verify the running version, node status, and lifecycle outcome above, then report the verified result to the owner.",
    ].join("\n");

    const wakeupRaw = [
      '[SCHEDULED_WAKEUP id=cron_wk_1 title="检查夜间构建结果" scheduledAt=2026-12-28T01:00:00.000Z firedAt=2026-12-28T01:00:02.000Z]',
      "检查最新 CI 流水线状态并汇总失败用例。",
    ].join("\n");

    const decisionRaw = [
      "[DECISION_ANSWERED decisionId=dec_9]",
      "Title: 选择发布策略",
      "Question: 本次发布是否先灰度 10%？",
      "Selected option(s):",
      "- 先灰度 10% (opt_canary)",
      "Custom answer: 观察 30 分钟无异常再全量",
      "Answered by: owner",
      "",
      "Continue execution using the owner's decision above.",
    ].join("\n");

    const takeoverCompletedRaw = [
      "[BROWSER_TAKEOVER_COMPLETED takeoverId=tk_1 nodeId=node_mac profileId=work leaseId=lease_42]",
      "The human user has completed the browser takeover and handed control back to you.",
      "- Takeover ID: tk_1",
      "- Node / Profile: node_mac / work",
      "- Lease ID: lease_42 (re-acquired automatically after reconnect with persistent profile cookies)",
      "- Resolved URL: https://console.example.com/dashboard",
      "- SSO Status: healthy",
      "- Resolution Note: 登录完成",
      "Continue your task from where you paused.",
    ].join("\n");

    const takeoverCancelledRaw = [
      "[BROWSER_TAKEOVER_CANCELLED takeoverId=tk_2 nodeId=node_mac profileId=work leaseId=none]",
      "The human user cancelled the browser takeover request.",
      "- Resolution Note: 暂不需要登录",
    ].join("\n");

    const extDelegationRaw = [
      "[EXTERNAL_DELEGATION_UPDATE]",
      'External delegation "Run QA Gate" on "Remote Hub" (bot=qa-bot, remoteSession=sess_remote_1) finished with status "completed".',
      "- externalDelegationId: ext_1",
      "- status: completed",
      "- stepCount: 6",
      "- branch: integration/v010-ui-redesign",
      "- summary:",
      "All 6 E2E checks passed.",
    ].join("\n");

    const lc = parseSystemTurnEnvelope(lifecycleRaw);
    expect(lc?.kind).toBe("lifecycle_report");
    if (lc?.kind === "lifecycle_report") {
      expect(lc.profile).toBe("oss");
      expect(lc.fromVersion).toBe("0.9.1");
      expect(lc.toVersion).toBe("0.10.0");
      expect(lc.targetRef).toBe("v0.10.0");
      expect(lc.onlineNodesCount).toBe(2);
      expect(lc.totalNodesCount).toBe(2);
      expect(lc.logExcerpt).toContain("healthcheck passed");
    }

    const wk = parseSystemTurnEnvelope(wakeupRaw);
    expect(wk?.kind).toBe("scheduled_wakeup");
    if (wk?.kind === "scheduled_wakeup") {
      expect(wk.title).toBe("检查夜间构建结果");
      expect(wk.prompt).toContain("检查最新 CI 流水线状态");
    }

    const dec = parseSystemTurnEnvelope(decisionRaw);
    expect(dec?.kind).toBe("decision_answered");
    if (dec?.kind === "decision_answered") {
      expect(dec.title).toBe("选择发布策略");
      expect(dec.selectedOptions).toEqual([{ label: "先灰度 10%", id: "opt_canary" }]);
      expect(dec.customAnswer).toBe("观察 30 分钟无异常再全量");
      expect(dec.answeredBy).toBe("owner");
    }

    const tkDone = parseSystemTurnEnvelope(takeoverCompletedRaw);
    expect(tkDone?.kind).toBe("browser_takeover");
    if (tkDone?.kind === "browser_takeover") {
      expect(tkDone.outcome).toBe("completed");
      expect(tkDone.reacquiredLease).toBe(true);
      expect(tkDone.resolvedUrl).toBe("https://console.example.com/dashboard");
      expect(tkDone.ssoStatus).toBe("healthy");
      expect(tkDone.resolutionNote).toBe("登录完成");
    }

    const tkCancel = parseSystemTurnEnvelope(takeoverCancelledRaw);
    expect(tkCancel?.kind).toBe("browser_takeover");
    if (tkCancel?.kind === "browser_takeover") {
      expect(tkCancel.outcome).toBe("cancelled");
      expect(tkCancel.resolutionNote).toBe("暂不需要登录");
    }

    const ext = parseSystemTurnEnvelope(extDelegationRaw);
    expect(ext?.kind).toBe("external_delegation_update");
    expect(isSyntheticSystemTurn("[TIER:fast] [LIFECYCLE_REPORT operationId=1 action=restart status=succeeded]")).toBe(
      true,
    );
    expect(isSyntheticSystemTurn("普通人类提问")).toBe(false);

    // Render inside ConversationTurnBlock: MUST render SystemEventCard, NEVER user-message-bubble or edit/rollback buttons
    for (const [idx, raw] of [
      lifecycleRaw,
      wakeupRaw,
      decisionRaw,
      takeoverCompletedRaw,
      extDelegationRaw,
    ].entries()) {
      const turn: ConversationTurn = {
        turnIndex: idx + 1,
        userEvent: {
          eventId: `evt_u_${idx}`,
          text: raw,
          permissionLevel: "L1",
          artifacts: [],
          createdAt: 1_700_000_000_000,
        },
        childReports: [],
        steers: [],
        tools: [],
        failovers: [],
        acpExtensions: [],
        approvals: [],
        takeovers: [],
        decisions: [],
        delegations: [],
      };
      const html = renderToStaticMarkup(
        createElement(ConversationTurnBlock, {
          turn,
          turnEvents: [],
          segmentSessionId: "sess_w33",
          readOnly: false,
          isCurrentSegment: true,
          hubUrl: "http://127.0.0.1:8787",
          theme: "light",
          session: makeSession(),
          bot: null,
          bots: [],
          botById: new Map(),
          nodeById: new Map(),
          childSessionById: new Map(),
          activeStreamSessionId: "sess_w33",
          flashedTurn: null,
          liveAttachesToLastTurn: false,
          lastTurnIndex: 1,
          latestFinalTurnIndex: null,
          isRunning: false,
          sending: false,
          rollingBackTurn: null,
          runningElapsedMs: 0,
          liveText: "",
          liveThinking: "",
          copiedKey: null,
          cancellingTakeoverId: null,
          busyDecisionId: null,
          liveTakeoverStatusById: new Map(),
          liveDecisionById: new Map(),
          resolveBotIdForChildReport: () => undefined,
          onOpenInspector: () => undefined,
          onOpenFile: () => undefined,
          onCopyText: async () => undefined,
          onQuickReply: async () => undefined,
          onResolveApproval: async () => undefined,
          onCancelTakeover: async () => undefined,
          onAnswerDecision: async () => undefined,
          onDismissDecision: async () => undefined,
          onInlineRollback: async () => undefined,
          onRollbackAndResend: async () => undefined,
        }),
      );
      expect(html).toContain('data-testid="system-event-card"');
      expect(html).not.toContain('data-testid="user-message-bubble"');
      expect(html).not.toContain('data-testid="edit-resend-turn-btn"');
      expect(html).not.toContain('data-testid="rollback-only-turn-btn"');
    }

    // Direct SystemEventCard labels verification
    const lcHtml = renderToStaticMarkup(
      createElement(SystemEventCard, {
        envelope: lc!,
        turnIndex: 1,
        createdAt: 1_700_000_000_000,
        eventId: "e_lc",
        theme: "light",
        copyKey: "k1",
        copiedKey: null,
        onCopyText: async () => undefined,
      }),
    );
    expect(lcHtml).toContain("系统自升级完成");
    expect(lcHtml).toContain("在线节点 2/2");
    expect(lcHtml).toContain("查看执行日志与原始回执");
  });

  it("parseChannelMessage strips [turn:...] & [TIER:*], separates quoted <card> preambles cleanly, and surfaces user reply first", () => {
    const bridgedWithCardQuote = [
      "【来自主人飞书私聊 · Owner】",
      "[TIER:standard] [turn:9f8e7d6c]",
      "【主人引用的上一条消息】",
      '<card title="发布检查清单" subtitle="v0.10.0">',
      "第 1 项：构建通过",
      "第 2 项：单测通过",
      "第 3 项：E2E 通过",
      "第 4 项：灰度发布",
      "</card>",
      "---",
      "帮我把第 4 项改成先观察 30 分钟",
      "（执行说明：完成后通过飞书回复主人）",
    ].join("\n");

    const parsed = parseChannelMessage(bridgedWithCardQuote);
    expect(parsed.isWrapped).toBe(true);
    expect(parsed.channelLabel).toBe("飞书私聊");
    expect(parsed.body).toBe("帮我把第 4 项改成先观察 30 分钟");
    expect(parsed.body).not.toContain("[turn:");
    expect(parsed.body).not.toContain("[TIER:");
    expect(parsed.body).not.toContain("<card");
    expect(parsed.quotedMessage?.title).toBe("发布检查清单");
    expect(parsed.quotedMessage?.subtitle).toBe("v0.10.0");
    expect(parsed.quotedMessage?.body).toContain("第 1 项：构建通过");
    expect(parsed.quotedMessage?.body).not.toContain("<card");
    expect(parsed.bridgeContext).toContain("[turn:9f8e7d6c]");
    expect(parsed.bridgeContext).toContain("【来自主人飞书私聊 · Owner】");
    expect(parsed.bridgeContext).toContain("执行说明");

    // Standalone [turn:<hex>] prefix without channel header
    const turnOnly = parseChannelMessage("[turn:deadbeef1234] 看下最新报错");
    expect(turnOnly.body).toBe("看下最新报错");
    expect(turnOnly.bridgeContext).toContain("[turn:deadbeef1234]");
  });

  // =========================================================================
  // 3. CenterStage Preserved Mounted When Inspector Maximizes (App.tsx)
  // =========================================================================

  it("App.tsx keeps CenterStage mounted when inspectorMaximized toggles (no conditional unmount)", () => {
    const appSrc = readFileSync(join(SRC_ROOT, "App.tsx"), "utf8").replace(/\r\n/g, "\n");
    expect(appSrc).not.toContain("{!nav.inspectorMaximized && (\n                <Panel id=\"center\"");
    expect(appSrc).toContain('data-testid="inspector-maximized-layer"');
    expect(appSrc).toContain('visibility: nav.inspectorMaximized ? "hidden" : "visible"');
  });

  // =========================================================================
  // 4. Media Presentation Polish (Gallery & Composer Visual Video Cards)
  // =========================================================================

  it("ArtifactGallery aligns left in user bubbles, uses #t=0.001 for videos, and Composer renders 116x68 visual video cards", () => {
    expect(appendVideoFirstFrameFragment("http://127.0.0.1:8787/api/v1/artifacts/a1?token=t")).toBe(
      "http://127.0.0.1:8787/api/v1/artifacts/a1?token=t#t=0.001",
    );
    expect(appendVideoFirstFrameFragment("blob:http://localhost/abc#t=1")).toBe(
      "blob:http://localhost/abc#t=1",
    );

    const artifacts: UploadedArtifactRef[] = [
      {
        artifactId: "art_img_1",
        mime: "image/png",
        byteSize: 120_000,
        sha256: "a".repeat(64),
        filename: "shot.png",
        downloadUrl: "/api/v1/artifacts/art_img_1?token=tok1",
      },
      {
        artifactId: "art_vid_1",
        mime: "video/mp4",
        byteSize: 2_400_000,
        sha256: "b".repeat(64),
        filename: "demo.mp4",
        downloadUrl: "/api/v1/artifacts/art_vid_1?token=tok2",
      },
    ];

    const galleryHtml = renderToStaticMarkup(
      createElement(ArtifactGallery, {
        artifacts,
        hubUrl: "http://127.0.0.1:8787",
        align: "start",
      }),
    );
    expect(galleryHtml).toContain("justify-content:flex-start");
    expect(galleryHtml).toContain("nous-gallery-zoom-badge");
    expect(galleryHtml).toContain("/api/v1/artifacts/art_vid_1?token=tok2#t=0.001");

    const videoAtt: PendingAttachment = {
      id: "att_v1",
      kind: "artifact",
      label: "capture.mp4",
      mimeType: "video/mp4",
      byteSize: 3_500_000,
      previewUrl: "blob:http://localhost/video-1",
      status: "ready",
      artifact: artifacts[1],
    };

    const composerHtml = renderToStaticMarkup(
      createElement(ConversationComposer, {
        hubUrl: "http://127.0.0.1:8787",
        session: makeSession(),
        isRunning: false,
        sending: false,
        isViewingOlderSegment: false,
        prompt: "",
        setPromptState: () => undefined,
        setPromptProgrammatically: () => undefined,
        syncTextareaHeight: () => undefined,
        textareaRef: { current: null },
        fileInputRef: { current: null },
        attachments: [videoAtt],
        onRemoveAttachment: () => undefined,
        onUploadFiles: async () => undefined,
        onPaste: () => undefined,
        matchedSlashCommands: [],
        showSlashHints: false,
        slashActiveIdx: 0,
        setSlashActiveIdx: () => undefined,
        executeSlashCommand: () => false,
        modelGroups: { primary: [{ id: "gpt-5.4", label: "gpt-5.4" }], others: [] },
        customModelInput: "gpt-5.4",
        setCustomModelInput: () => undefined,
        onSwitchModel: async () => undefined,
        permissionLevel: "L1",
        setPermissionLevel: () => undefined,
        botPermissionCeiling: 1,
        botPermissionBadgeShortLabel: "L1",
        pasteShortcutLabel: "⌘V",
        onCancel: async () => undefined,
        onSendOrSteer: async () => undefined,
      }),
    );
    expect(composerHtml).toContain('data-testid="composer-video-card"');
    expect(composerHtml).toContain("nous-composer-video-card");
    expect(composerHtml).toContain("blob:http://localhost/video-1#t=0.001");
    expect(composerHtml).toContain("nous-composer-video-play-badge");
    expect(composerHtml).toContain("nous-composer-video-scrim");
    expect(composerHtml).not.toContain('data-testid="composer-file-chip"');
  });
});
