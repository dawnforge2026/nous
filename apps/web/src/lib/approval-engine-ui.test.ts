import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { describe, expect, it } from "vitest";
import { StructuredApprovalCard } from "../components/conversation/StructuredApprovalCard.js";
import { buildConversationTimeline } from "./chat-stream.js";

describe("Wave A1 Web UI: 4-Tier StructuredApprovalCard & Timeline Metadata", () => {
  it("preserves denyAllowSession, riskTier, and grantScopeHint from durable approval_req events", () => {
    const turns = buildConversationTimeline([
      {
        seq: 1,
        eventId: "ev_1",
        sessionId: "sess_1",
        turnIndex: 1,
        generation: 1,
        kind: "user_msg",
        payload: { text: "Push feature branch" },
        createdAt: 1000,
      },
      {
        seq: 2,
        eventId: "ev_2",
        sessionId: "sess_1",
        turnIndex: 1,
        generation: 1,
        kind: "approval_req",
        payload: {
          approvalId: "appr_soft_1",
          toolName: "execute",
          summary: "git push origin fix/a1",
          commandPreview: "git push origin fix/a1",
          matchedRule: "git_push_feature",
          matchedSnippet: "git push origin fix/a1",
          denyAllowSession: false,
          riskTier: "soft_l2",
          grantScopeHint: "rule:git_push_feature:fix/a1",
          level: "L2",
        },
        createdAt: 1001,
      },
      {
        seq: 3,
        eventId: "ev_3",
        sessionId: "sess_1",
        turnIndex: 1,
        generation: 1,
        kind: "approval_req",
        payload: {
          approvalId: "appr_hard_1",
          toolName: "execute",
          summary: "git push --force origin main",
          commandPreview: "git push --force origin main",
          matchedRule: "git_push_dangerous",
          matchedSnippet: "git push --force origin main",
          denyAllowSession: true,
          riskTier: "hard_l2",
          grantScopeHint: "rule:git_push_dangerous",
          level: "L2",
        },
        createdAt: 1002,
      },
    ]);

    expect(turns).toHaveLength(1);
    expect(turns[0]!.approvals[0]).toMatchObject({
      approvalId: "appr_soft_1",
      matchedRule: "git_push_feature",
      denyAllowSession: false,
      riskTier: "soft_l2",
      grantScopeHint: "rule:git_push_feature:fix/a1",
    });
    expect(turns[0]!.approvals[1]).toMatchObject({
      approvalId: "appr_hard_1",
      matchedRule: "git_push_dangerous",
      denyAllowSession: true,
      riskTier: "hard_l2",
    });
  });

  it("renders Soft L2 approval card with all 4 decision buttons and Hard L2 card without session/tree buttons", () => {
    const softHtml = renderToStaticMarkup(
      createElement(StructuredApprovalCard, {
        approval: {
          approvalId: "appr_soft",
          toolName: "execute",
          summary: "Push feature branch",
          commandPreview: "git push origin fix/a1",
          matchedRule: "git_push_feature",
          matchedSnippet: "git push origin fix/a1",
          denyAllowSession: false,
          riskTier: "soft_l2",
          grantScopeHint: "rule:git_push_feature:fix/a1",
          level: "L2",
          createdAt: 1000,
        },
        isCancelled: false,
        onResolve: () => undefined,
      }),
    );
    expect(softHtml).toContain("常规审批");
    expect(softHtml).toContain("git_push_feature");
    expect(softHtml).toContain("rule:git_push_feature:fix/a1");
    expect(softHtml).toContain("仅本次允许");
    expect(softHtml).toContain("本会话允许同类（git_push_feature）");
    expect(softHtml).toContain("本任务树允许");
    expect(softHtml).toContain("拒绝");

    const hardHtml = renderToStaticMarkup(
      createElement(StructuredApprovalCard, {
        approval: {
          approvalId: "appr_hard",
          toolName: "execute",
          summary: "Force push main",
          commandPreview: "git push --force origin main",
          matchedRule: "git_push_dangerous",
          matchedSnippet: "git push --force origin main",
          denyAllowSession: true,
          riskTier: "hard_l2",
          grantScopeHint: "rule:git_push_dangerous",
          level: "L2",
          createdAt: 1000,
        },
        isCancelled: false,
        onResolve: () => undefined,
      }),
    );
    expect(hardHtml).toContain("高危必审");
    expect(hardHtml).toContain("git_push_dangerous");
    expect(hardHtml).toContain("仅本次允许");
    expect(hardHtml).toContain("拒绝");
    expect(hardHtml).not.toContain("本会话允许同类");
    expect(hardHtml).not.toContain("本任务树允许");
  });
});
