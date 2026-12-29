import { renderToStaticMarkup } from "react-dom/server";
import { describe, expect, it, vi } from "vitest";
import { DecisionCard, formatGrantBundleTtl } from "./components/DecisionCard.js";
import type { DurableEventRecord } from "./lib/api.js";
import { buildConversationTimeline } from "./lib/chat-stream.js";

describe("Web DecisionCard grantBundle transparency & chat-stream parsing", () => {
  it("formats grantBundle TTL values compactly", () => {
    expect(formatGrantBundleTtl(undefined)).toBe("24h");
    expect(formatGrantBundleTtl(30 * 60_000)).toBe("30m");
    expect(formatGrantBundleTtl(4 * 3_600_000)).toBe("4h");
    expect(formatGrantBundleTtl(24 * 3_600_000)).toBe("24h");
    expect(formatGrantBundleTtl(2 * 3_600_000 + 30 * 60_000)).toBe("2h 30m");
  });

  it("renders bundled Soft L2 grants, rule labels, scopes, TTL badges, and skipGrantBundle opt-out toggle before clicking", () => {
    const html = renderToStaticMarkup(
      <DecisionCard
        decision={{
          id: "dec_gate1",
          sessionId: "sess_lead",
          title: "Gate 1 Plan & Contract",
          question: "Approve plan and grant Soft L2 delivery capabilities?",
          options: [
            {
              id: "approve",
              label: "Approve & Execute",
              description: "Proceed with parallel worker bots",
              recommended: true,
              grantBundle: [
                {
                  matchedRule: "git_push_feature",
                  targetScope: "feat/gate1",
                  ttlMs: 24 * 3_600_000,
                  label: "Push feature branch",
                },
                {
                  matchedRule: "rm_recursive_force",
                  targetScope: "*",
                  ttlMs: 4 * 3_600_000,
                },
              ],
            },
            {
              id: "hold",
              label: "Hold for Review",
            },
          ],
          multiSelect: false,
          allowCustomText: true,
          status: "pending",
          createdAt: Date.now() - 5_000,
        }}
        onAnswer={vi.fn()}
        onDismiss={vi.fn()}
      />,
    );

    expect(html).toContain('data-testid="decision-option-grant-bundle-approve"');
    expect(html).not.toContain('data-testid="decision-option-grant-bundle-hold"');
    expect(html).toContain("Push feature branch");
    expect(html).toContain("git_push_feature");
    expect(html).toContain("[feat/gate1]");
    expect(html).toContain("24h");
    expect(html).toContain("rm_recursive_force");
    expect(html).toContain("4h");
    expect(html).toContain('data-testid="decision-skip-grant-bundle-toggle"');
  });

  it("does not render grantBundle preview or skip toggle for standard decisions without grantBundle", () => {
    const html = renderToStaticMarkup(
      <DecisionCard
        decision={{
          id: "dec_plain",
          sessionId: "sess_lead",
          title: "Simple Choice",
          question: "Pick one?",
          options: [
            { id: "a", label: "Option A" },
            { id: "b", label: "Option B" },
          ],
          multiSelect: false,
          allowCustomText: true,
          status: "pending",
          createdAt: Date.now() - 5_000,
        }}
        onAnswer={vi.fn()}
        onDismiss={vi.fn()}
      />,
    );

    expect(html).not.toContain("decision-option-grant-bundle-");
    expect(html).not.toContain('data-testid="decision-skip-grant-bundle-toggle"');
  });

  it("preserves option grantBundle when building conversation timeline from decision_requested events", () => {
    const events: DurableEventRecord[] = [
      {
        seq: 1,
        eventId: "evt_u1",
        sessionId: "sess_lead",
        turnIndex: 1,
        generation: 1,
        kind: "user_msg",
        payload: { text: "Draft Gate 1 plan" },
        createdAt: 1_766_900_000_000,
      },
      {
        seq: 2,
        eventId: "evt_dec1",
        sessionId: "sess_lead",
        turnIndex: 1,
        generation: 1,
        kind: "decision_requested",
        payload: {
          decisionId: "dec_timeline_1",
          title: "Gate 1 Plan",
          question: "Proceed?",
          options: [
            {
              id: "approve",
              label: "Approve",
              grantBundle: [
                {
                  matchedRule: "git_push_feature",
                  targetScope: "feat/ws-grant",
                  ttlMs: 86_400_000,
                  label: "Push feature branch",
                },
              ],
            },
            { id: "cancel", label: "Cancel" },
          ],
          multiSelect: false,
          allowCustomText: true,
        },
        createdAt: 1_766_900_005_000,
      },
    ];

    const turns = buildConversationTimeline(events);
    expect(turns).toHaveLength(1);
    expect(turns[0]?.decisions).toHaveLength(1);
    expect(turns[0]?.decisions[0]?.options[0]?.grantBundle).toEqual([
      {
        matchedRule: "git_push_feature",
        targetScope: "feat/ws-grant",
        ttlMs: 86_400_000,
        label: "Push feature branch",
      },
    ]);
  });
});
