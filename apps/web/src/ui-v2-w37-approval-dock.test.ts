import { readFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { describe, expect, it, vi } from "vitest";
import type {
  ApprovalDecision,
  BotSummary,
  BrowserTakeoverRecord,
  DecisionRequestRecord,
  NodeSummary,
  PendingApprovalRecord,
  SessionSummary,
  SkillDraftRecord,
} from "./lib/api.js";
import {
  collectInlineRenderedDockKeys,
  collectSessionDockItems,
  dispatchDockAnswerDecision,
  dispatchDockCancelTakeover,
  dispatchDockResolveApproval,
  dispatchDockReviewDraft,
  SessionActionDock,
} from "./components/conversation/SessionActionDock.js";
import {
  resolveApprovalCardDisplay,
  StructuredApprovalCard,
} from "./components/conversation/StructuredApprovalCard.js";

const SRC_ROOT = dirname(fileURLToPath(import.meta.url));

function makeBot(overrides: Partial<BotSummary> = {}): BotSummary {
  return {
    id: "bot_coord",
    name: "Coordinator Bot",
    slug: "coordinator",
    defaultNodeId: "node_1",
    defaultProvider: "mock-acp",
    defaultModel: "mock-model",
    defaultEffort: "medium",
    permissionPolicy: "L1",
    homeDir: "/workspace/bots/coordinator",
    ...overrides,
  };
}

function makeNode(overrides: Partial<NodeSummary> = {}): NodeSummary {
  return {
    id: "node_1",
    name: "dev-box",
    platform: "linux",
    arch: "x64",
    status: "online",
    lastHeartbeat: 1_750_000_000_000,
    capabilities: {
      acpProviders: ["mock-acp"],
      herdrCore: true,
      agentBrowser: true,
      osSandbox: "none",
      cow: "none",
    },
    ...overrides,
  };
}

function makeSession(overrides: Partial<SessionSummary> = {}): SessionSummary {
  return {
    id: "sess_root_w37",
    botId: "bot_coord",
    nodeId: "node_1",
    title: "Wave 3.7 Approval & Dock Dedup",
    provider: "mock-acp",
    model: "mock-model",
    effort: "medium",
    generation: 1,
    status: "waiting_approval",
    turnCount: 3,
    totalInputTokens: 2000,
    totalCachedTokens: 400,
    totalOutputTokens: 500,
    createdAt: 1_750_000_000_000,
    updatedAt: 1_750_000_050_000,
    ...overrides,
  };
}

function makeApproval(overrides: Partial<PendingApprovalRecord> = {}): PendingApprovalRecord {
  return {
    approvalId: "appr_w37_1",
    sessionId: "sess_root_w37",
    botId: "bot_coord",
    nodeId: "node_1",
    sessionTitle: "Wave 3.7 Approval & Dock Dedup",
    toolName: "execute",
    summary: "Run cleanup script",
    commandPreview: "rm -rf /var/app/cache",
    matchedRule: "rm_recursive_force",
    matchedSnippet: "rm -rf /var/app/cache",
    riskTier: "hard_l2",
    denyAllowSession: true,
    grantScopeHint: "rule:rm_recursive_force",
    level: "L2",
    createdAt: 1_750_000_010_000,
    ...overrides,
  };
}

function makeDecision(overrides: Partial<DecisionRequestRecord> = {}): DecisionRequestRecord {
  return {
    id: "dec_w37_1",
    sessionId: "sess_root_w37",
    botId: "bot_coord",
    botName: "Coordinator Bot",
    sessionTitle: "Wave 3.7 Approval & Dock Dedup",
    title: "Confirm deployment target",
    question: "Deploy to staging first?",
    options: [
      { id: "staging", label: "Staging first", recommended: true },
      { id: "skip", label: "Skip" },
    ],
    multiSelect: false,
    allowCustomText: true,
    status: "pending",
    requestedGeneration: 1,
    turnIndex: 3,
    createdAt: 1_750_000_020_000,
    ...overrides,
  };
}

function makeTakeover(overrides: Partial<BrowserTakeoverRecord> = {}): BrowserTakeoverRecord {
  return {
    id: "tk_w37_1",
    sessionId: "sess_root_w37",
    botId: "bot_coord",
    botName: "Coordinator Bot",
    nodeId: "node_1",
    nodeName: "dev-box",
    profileId: "default",
    origin: "bot_request",
    status: "waiting_human",
    reason: "Complete SSO verification",
    hintUrl: "https://example.org/sso",
    requestedGeneration: 1,
    createdAt: 1_750_000_030_000,
    updatedAt: 1_750_000_030_000,
    ...overrides,
  };
}

function makeDraft(overrides: Partial<SkillDraftRecord> = {}): SkillDraftRecord {
  return {
    id: "draft_w37_1",
    kind: "skill",
    sourceSession: "sess_root_w37",
    sourceBotId: "bot_coord",
    sourceBotName: "Coordinator Bot",
    title: "Release Checklist",
    contentMd: "- Verify build artifacts before tagging.",
    status: "proposed",
    createdAt: 1_750_000_040_000,
    ...overrides,
  };
}

describe("UI v2 Wave 3.7 — Zero Duplicate In-Session Dock Cards & Unified StructuredApprovalCard", () => {
  // =========================================================================
  // 1. SessionActionDock Deduplication & Scrolled-Away Jump Pill
  // =========================================================================

  it("omits direct current-session approval/decision/takeover cards already rendered inline in turns, while preserving safety fallback for unhydrated items", () => {
    const bots = [makeBot()];
    const nodes = [makeNode()];
    const rootSess = makeSession({ id: "sess_root_w37", rolledOverTo: undefined });
    const priorGenSess = makeSession({
      id: "sess_prior_gen",
      rolledOverTo: rootSess.id,
      status: "closed",
    });

    const inlineApproval = makeApproval({ approvalId: "appr_inline", sessionId: rootSess.id });
    const inlineDecision = makeDecision({ id: "dec_inline", sessionId: rootSess.id });
    const inlineTakeover = makeTakeover({ id: "tk_inline", sessionId: rootSess.id });
    const unhydratedPriorApproval = makeApproval({
      approvalId: "appr_prior_unloaded",
      sessionId: priorGenSess.id,
      toolName: "shell_exec",
    });

    const inlineKeys = collectInlineRenderedDockKeys([
      {
        approvals: [
          {
            approvalId: inlineApproval.approvalId,
            toolName: inlineApproval.toolName,
            summary: inlineApproval.summary,
            level: "L2",
            createdAt: inlineApproval.createdAt,
          },
        ],
        decisions: [
          {
            decisionId: inlineDecision.id,
            title: inlineDecision.title,
            question: inlineDecision.question,
            options: inlineDecision.options,
            multiSelect: false,
            allowCustomText: true,
            status: "pending",
            createdAt: inlineDecision.createdAt,
          },
        ],
        takeovers: [
          {
            takeoverId: inlineTakeover.id,
            nodeId: inlineTakeover.nodeId,
            profileId: inlineTakeover.profileId,
            status: inlineTakeover.status,
            reason: inlineTakeover.reason,
            createdAt: inlineTakeover.createdAt,
          },
        ],
      },
    ]);

    expect([...inlineKeys].sort()).toEqual([
      "approval:appr_inline",
      "decision:dec_inline",
      "takeover:tk_inline",
    ]);

    // Default backwards-compatible call (without excludeInlineKeys) still returns all items
    const unfiltered = collectSessionDockItems({
      session: rootSess,
      rolloverSegments: [priorGenSess, rootSess],
      bots,
      pendingApprovals: [inlineApproval, unhydratedPriorApproval],
      pendingDecisions: [inlineDecision],
      pendingTakeovers: [inlineTakeover],
    });
    expect(unfiltered).toHaveLength(4);

    // Passing excludeInlineKeys strips already-inline direct items and retains unloaded prior-gen fallback
    const filtered = collectSessionDockItems({
      session: rootSess,
      rolloverSegments: [priorGenSess, rootSess],
      bots,
      pendingApprovals: [inlineApproval, unhydratedPriorApproval],
      pendingDecisions: [inlineDecision],
      pendingTakeovers: [inlineTakeover],
      excludeInlineKeys: inlineKeys,
    });
    expect(filtered.map((i) => i.key)).toEqual(["approval:appr_prior_unloaded"]);

    // When ONLY inline direct items exist and user is at bottom -> dock renders empty (0 duplicate cards)
    const atBottomHtml = renderToStaticMarkup(
      createElement(SessionActionDock, {
        hubUrl: "http://127.0.0.1:4317",
        session: rootSess,
        bots,
        nodes,
        pendingApprovals: [inlineApproval],
        pendingDecisions: [inlineDecision],
        pendingTakeovers: [inlineTakeover],
        excludeInlineKeys: inlineKeys,
        showInlineJumpBar: false,
      }),
    );
    expect(atBottomHtml).toBe("");

    // When user scrolls far up (`showInlineJumpBar: true`), dock renders a compact 1-line jump bar — NEVER a duplicate card!
    const jumpApprovalHtml = renderToStaticMarkup(
      createElement(SessionActionDock, {
        hubUrl: "http://127.0.0.1:4317",
        session: rootSess,
        bots,
        nodes,
        pendingApprovals: [inlineApproval],
        excludeInlineKeys: inlineKeys,
        showInlineJumpBar: true,
      }),
    );
    expect(jumpApprovalHtml).toContain('data-testid="session-action-dock-jump-bar"');
    expect(jumpApprovalHtml).toContain("待你处理 (1)");
    expect(jumpApprovalHtml).toContain("跳转至审批卡");
    expect(jumpApprovalHtml).not.toContain('data-testid="approval-card"');

    const jumpDecisionHtml = renderToStaticMarkup(
      createElement(SessionActionDock, {
        hubUrl: "http://127.0.0.1:4317",
        session: rootSess,
        bots,
        nodes,
        pendingDecisions: [inlineDecision],
        excludeInlineKeys: inlineKeys,
        showInlineJumpBar: true,
      }),
    );
    expect(jumpDecisionHtml).toContain("跳转至决策卡");
    expect(jumpDecisionHtml).not.toContain('data-testid="decision-card"');

    const jumpMixedHtml = renderToStaticMarkup(
      createElement(SessionActionDock, {
        hubUrl: "http://127.0.0.1:4317",
        session: rootSess,
        bots,
        nodes,
        pendingApprovals: [inlineApproval],
        pendingDecisions: [inlineDecision],
        pendingTakeovers: [inlineTakeover],
        excludeInlineKeys: inlineKeys,
        showInlineJumpBar: true,
      }),
    );
    expect(jumpMixedHtml).toContain("待你处理 (3)");
    expect(jumpMixedHtml).toContain("跳转至待处理卡片");
    expect(jumpMixedHtml).not.toContain('data-testid="approval-card"');
    expect(jumpMixedHtml).not.toContain('data-testid="decision-card"');
    expect(jumpMixedHtml).not.toContain('data-testid="browser-takeover-card"');
  });

  it("keeps delegated child session approvals/decisions/takeovers and current-session knowledge drafts interactive in SessionActionDock", async () => {
    const bots = [
      makeBot({ id: "bot_coord", name: "Coordinator Bot" }),
      makeBot({ id: "bot_worker", name: "Worker Bot" }),
    ];
    const nodes = [makeNode()];
    const parentSess = makeSession({ id: "sess_parent", botId: "bot_coord" });
    const childSess = makeSession({
      id: "sess_child",
      botId: "bot_worker",
      parentSessionId: parentSess.id,
      rootSessionId: parentSess.id,
      edgeKind: "delegation",
      title: "Run child migration",
    });

    const parentInlineApproval = makeApproval({
      approvalId: "appr_parent_inline",
      sessionId: parentSess.id,
    });
    const childApproval = makeApproval({
      approvalId: "appr_child_1",
      sessionId: childSess.id,
      botId: "bot_worker",
      matchedRule: "git_push_feature",
      grantScopeHint: "rule:git_push_feature:feat/w37",
      riskTier: "soft_l2",
      denyAllowSession: false,
    });
    const childDecision = makeDecision({
      id: "dec_child_1",
      sessionId: childSess.id,
      botId: "bot_worker",
      botName: "Worker Bot",
      title: "Child Choice",
    });
    const childTakeover = makeTakeover({
      id: "tk_child_1",
      sessionId: childSess.id,
      botId: "bot_worker",
      botName: "Worker Bot",
    });
    const parentDraft = makeDraft({
      id: "draft_parent_1",
      sourceSession: parentSess.id,
    });

    const excludeInlineKeys = new Set<string>(["approval:appr_parent_inline"]);
    const html = renderToStaticMarkup(
      createElement(SessionActionDock, {
        hubUrl: "http://127.0.0.1:4317",
        session: parentSess,
        childSessions: [childSess],
        allSessions: [parentSess, childSess],
        bots,
        nodes,
        pendingApprovals: [parentInlineApproval, childApproval],
        pendingDecisions: [childDecision],
        pendingTakeovers: [childTakeover],
        pendingDrafts: [parentDraft],
        excludeInlineKeys,
      }),
    );

    expect(html).toContain('data-testid="session-action-dock"');
    expect(html).toContain('data-item-count="4"');
    expect(html).toContain("待你处理 (4)");
    expect(html).toContain("含 3 项子会话待处理");
    expect(html).toContain('data-approval-id="appr_child_1"');
    expect(html).not.toContain("appr_parent_inline");

    // Verify all 4 dock handlers dispatch cleanly for child & draft items
    const resolved: Array<{ id: string; sid: string; dec: ApprovalDecision }> = [];
    await dispatchDockResolveApproval({
      hubUrl: "http://127.0.0.1:4317",
      approvalId: childApproval.approvalId,
      sessionId: childApproval.sessionId,
      decision: "allow_session",
      onResolveApproval: (id, sid, dec) => {
        resolved.push({ id, sid, dec });
      },
    });
    expect(resolved).toEqual([
      { id: "appr_child_1", sid: "sess_child", dec: "allow_session" },
    ]);

    const answerSpy = vi.fn();
    await dispatchDockAnswerDecision({
      hubUrl: "http://127.0.0.1:4317",
      decisionId: childDecision.id,
      payload: { selectedOptionIds: ["staging"] },
      onAnswerDecision: answerSpy,
    });
    expect(answerSpy).toHaveBeenCalledWith("dec_child_1", { selectedOptionIds: ["staging"] });

    const cancelTkSpy = vi.fn();
    await dispatchDockCancelTakeover({
      hubUrl: "http://127.0.0.1:4317",
      takeoverId: childTakeover.id,
      onCancelTakeover: cancelTkSpy,
    });
    expect(cancelTkSpy).toHaveBeenCalledWith("tk_child_1");

    const draftSpy = vi.fn();
    await dispatchDockReviewDraft({
      hubUrl: "http://127.0.0.1:4317",
      draftId: parentDraft.id,
      approve: true,
      scope: "bot",
      onReviewDraft: draftSpy,
    });
    expect(draftSpy).toHaveBeenCalledWith("draft_parent_1", true, "bot");

    // Verify ConversationStage wires excludeInlineKeys + showInlineJumpBar + onJumpToInlineCard
    const stageSrc = readFileSync(join(SRC_ROOT, "components", "ConversationStage.tsx"), "utf8");
    expect(stageSrc).toContain("collectInlineRenderedDockKeys");
    expect(stageSrc).toContain("excludeInlineKeys={renderedInlineDockKeys}");
    expect(stageSrc).toContain("showInlineJumpBar={stream.showScrollBottomBtn}");
    expect(stageSrc).toContain("onJumpToInlineCard={handleJumpToInlineCard}");
  });

  // =========================================================================
  // 2. StructuredApprovalCard Unified Full-Script Viewer & Redundant Badge Fix
  // =========================================================================

  it("unifies truncated 400-char commandPreview with full multi-line script in summary into a single collapsible line-numbered viewer centered on matchedSnippet", () => {
    const scriptLines: string[] = [
      "#!/usr/bin/env bash",
      "set -euo pipefail",
      "echo 'STEP_01: preparing build workspace directory with verbose logging output to exceed four hundred characters'",
      "echo 'STEP_02: checking node, pnpm, and cached artifact manifests before running cleanup pipeline stage'",
      "echo 'STEP_03: verifying branch metadata and inspecting temporary staging folders across subpackages'",
      "echo 'STEP_04: validating workspace integrity and collecting diagnostics for pre-cleanup audit log'",
      "echo 'STEP_05: exporting environment metadata'",
      "echo 'STEP_06: scanning stale dist folders'",
      "echo 'STEP_07: checking lockfile checksum'",
      "echo 'STEP_08: verifying cache directory permissions'",
      "echo 'STEP_09: rotating old log files'",
      "echo 'STEP_10: pruning expired build telemetry'",
      "echo 'STEP_11: preparing destructive cleanup target'",
      "echo 'STEP_12: about to remove stale cache root'",
      "rm -rf /var/app/stale-cache-dir",
      "echo 'STEP_14: recreating empty cache root'",
      "mkdir -p /var/app/stale-cache-dir",
      "echo 'STEP_16: restoring cache permissions'",
      "echo 'STEP_17: verification pass complete'",
      "echo 'STEP_18: pipeline finished cleanly'",
    ];
    const fullScript = scriptLines.join("\n");
    const truncatedPreview = fullScript.slice(0, 400);
    expect(fullScript.length).toBeGreaterThan(400);
    expect(truncatedPreview.split("\n").length).toBeLessThan(scriptLines.length);

    const resolved = resolveApprovalCardDisplay({
      toolName: "execute",
      summary: fullScript,
      commandPreview: truncatedPreview,
      matchedSnippet: "rm -rf /var/app/stale-cache-dir",
    });

    expect(resolved.commandText).toBe(fullScript);
    expect(resolved.summaryText).toBe("请求执行敏感操作（execute），请核对下方命令后确认");
    expect(resolved.summaryText).not.toContain("STEP_05");
    expect(resolved.summaryText).not.toContain("rm -rf");

    const html = renderToStaticMarkup(
      createElement(StructuredApprovalCard, {
        approval: {
          approvalId: "appr_long_script",
          toolName: "execute",
          summary: fullScript,
          commandPreview: truncatedPreview,
          matchedRule: "rm_recursive_force",
          matchedSnippet: "rm -rf /var/app/stale-cache-dir",
          grantScopeHint: "rule:rm_recursive_force",
          riskTier: "hard_l2",
          denyAllowSession: true,
          level: "L2",
          createdAt: 1_750_000_010_000,
        },
        isCancelled: false,
        onResolve: () => undefined,
      }),
    );

    // 1. Clean 1-line summary — zero dangling script lines dumped above the viewer!
    expect(html).toContain('data-testid="approval-summary-text"');
    expect(html).toContain("请求执行敏感操作（execute），请核对下方命令后确认");
    // Lines 1..4 & 19..20 are outside the 8-line collapsed window centered on line 15 -> must NOT appear as plain text above!
    expect(html).not.toContain("STEP_01:");
    expect(html).not.toContain("STEP_18:");

    // 2. Full 20-line script is loaded into the single collapsible viewer, collapsed to 8 lines centered on matchedSnippet
    const plainText = html.replace(/<[^>]+>/g, "");
    expect(html).toContain('data-testid="approval-command-viewer"');
    expect(html).toContain('data-total-lines="20"');
    expect(html).toContain('data-expanded="false"');
    expect(html).toContain('data-matched-snippet="true"');
    expect(html).toContain("▶");
    expect(plainText).toContain("rm -rf /var/app/stale-cache-dir");
    expect(html).toContain("… 已折叠前 11 行 …");
    expect(html).toContain("展开完整命令 (共 20 行)");

    // 3. Redundant `rule:rm_recursive_force` scope badge is suppressed alongside `rm_recursive_force`
    expect(html).toContain('data-testid="approval-matched-rule"');
    expect(html).toContain("rm_recursive_force");
    expect(html).not.toContain('data-testid="approval-scope-hint"');
    expect(html).not.toContain("rule:rm_recursive_force");
  });

  it("handles shell title prefixes, human preambles, markdown fences, and missing commandPreview without duplicating scripts", () => {
    const fullScript = Array.from({ length: 14 }, (_, i) => `echo "line_${i + 1}_payload_text_here"`).join("\n");
    const truncated = fullScript.slice(0, 120);

    // Leading `Run shell:` prefix in summary
    const withShellPrefix = resolveApprovalCardDisplay({
      toolName: "execute",
      summary: `Run shell: ${fullScript}`,
      commandPreview: truncated,
      matchedSnippet: 'echo "line_10_payload_text_here"',
    });
    expect(withShellPrefix.commandText).toBe(fullScript);
    expect(withShellPrefix.summaryText).toBe("请求执行敏感操作（execute），请核对下方命令后确认");

    // Clean 1-line human preamble before full script
    const withPreamble = resolveApprovalCardDisplay({
      toolName: "run_command",
      summary: `清理旧构建产物:\n${fullScript}`,
      commandPreview: truncated,
      matchedSnippet: 'echo "line_10_payload_text_here"',
    });
    expect(withPreamble.commandText).toBe(fullScript);
    expect(withPreamble.summaryText).toBe("清理旧构建产物");

    // No commandPreview, only mid-script matchedSnippet + full script in summary
    const withoutPreview = resolveApprovalCardDisplay({
      toolName: "execute",
      summary: fullScript,
      matchedSnippet: 'echo "line_10_payload_text_here"',
    });
    expect(withoutPreview.commandText).toBe(fullScript);
    expect(withoutPreview.summaryText).toBe("请求执行敏感操作（execute），请核对下方命令后确认");

    // Clean non-overlapping summary + short command stay intact
    const cleanPair = resolveApprovalCardDisplay({
      toolName: "execute",
      summary: "Push feature branch",
      commandPreview: "git push origin fix/w37",
      matchedSnippet: "git push origin fix/w37",
    });
    expect(cleanPair).toEqual({
      summaryText: "Push feature branch",
      commandText: "git push origin fix/w37",
    });
  });

  it("renders simplified approval cards driven cleanly by denyAllowSession without risk-tier, scope-hint, or allow_tree bloat", () => {
    const cacheableHtml = renderToStaticMarkup(
      createElement(StructuredApprovalCard, {
        approval: {
          approvalId: "appr_cacheable",
          toolName: "execute",
          summary: "Push branch",
          commandPreview: "git push origin feat/w37",
          matchedRule: "git_push_feature",
          matchedSnippet: "git push origin feat/w37",
          grantScopeHint: "rule:git_push_feature:feat/w37",
          denyAllowSession: false,
          level: "L2",
          createdAt: 1_750_000_010_000,
        },
        isCancelled: false,
        onResolve: () => undefined,
      }),
    );
    expect(cacheableHtml).toContain('data-testid="approval-matched-rule"');
    expect(cacheableHtml).toContain('data-testid="approval-allow-once-btn"');
    expect(cacheableHtml).toContain('data-testid="approval-allow-session-btn"');
    expect(cacheableHtml).toContain('data-testid="approval-deny-btn"');
    expect(cacheableHtml).not.toContain('data-testid="approval-scope-hint"');
    expect(cacheableHtml).not.toContain('data-testid="approval-risk-tier"');
    expect(cacheableHtml).not.toContain('data-testid="approval-allow-tree-btn"');
    expect(cacheableHtml).not.toContain("高危必审");
    expect(cacheableHtml).not.toContain("常规审批");

    const redlineHtml = renderToStaticMarkup(
      createElement(StructuredApprovalCard, {
        approval: {
          approvalId: "appr_redline",
          toolName: "nous_channel_send",
          summary: "Send outbound IM message",
          matchedRule: "nous_channel_send",
          denyAllowSession: true,
          level: "L2",
          createdAt: 1_750_000_010_000,
        },
        isCancelled: false,
        onResolve: () => undefined,
      }),
    );
    expect(redlineHtml).toContain('data-non-cacheable="true"');
    expect(redlineHtml).toContain('data-testid="approval-allow-once-btn"');
    expect(redlineHtml).toContain('data-testid="approval-deny-btn"');
    expect(redlineHtml).not.toContain('data-testid="approval-allow-session-btn"');
    expect(redlineHtml).not.toContain('data-testid="approval-allow-tree-btn"');
  });
});
