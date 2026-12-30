import { readFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { describe, expect, it } from "vitest";
import {
  buildInvariantDraftMarkdown,
  buildQuickCapturePrefillFromApproval,
  buildQuickCapturePrefillFromChatMessage,
  inferInitialCaptureState,
  INVARIANT_ID_PATTERN,
  measureUtf8Bytes,
  MEMORY_CONTENT_MAX_UTF8_BYTES,
  MEMORY_KEY_PATTERN,
  MEMORY_SUMMARY_MAX_CHARS,
  suggestAsciiSlug,
} from "./components/QuickKnowledgeCaptureModal.js";
import { StructuredApprovalCard } from "./components/conversation/StructuredApprovalCard.js";

const srcRoot = dirname(fileURLToPath(import.meta.url));

describe("Wave 2B Web: QuickKnowledgeCaptureModal formatting, IME safety & entry points", () => {
  it("measures UTF-8 bytes accurately and suggests valid ASCII keys/IDs even for CJK input", () => {
    expect(measureUtf8Bytes("hello")).toBe(5);
    expect(measureUtf8Bytes("硬红线")).toBe(9);
    expect(measureUtf8Bytes("a".repeat(2048))).toBe(MEMORY_CONTENT_MAX_UTF8_BYTES);

    const asciiMem = suggestAsciiSlug("git_push_dangerous", "mem", new Date("2026-12-28T00:00:00Z"));
    expect(asciiMem).toBe("mem-git_push_dangerous");
    expect(MEMORY_KEY_PATTERN.test(asciiMem)).toBe(true);

    const cjkInv = suggestAsciiSlug("禁止绕过 git 钩子检查", "inv", new Date("2026-12-28T00:00:00Z"));
    expect(cjkInv).toBe("inv-git");
    expect(INVARIANT_ID_PATTERN.test(cjkInv)).toBe(true);

    const pureCjk = suggestAsciiSlug("不要编辑生产配置", "inv", new Date("2026-12-28T00:00:00Z"));
    expect(pureCjk).toBe("inv-note-20261228");
    expect(INVARIANT_ID_PATTERN.test(pureCjk)).toBe(true);
  });

  it("formats INVARIANTS.md draft lines with optional declarative guard tags", () => {
    expect(
      buildInvariantDraftMarkdown({
        id: "inv-no-skip-hooks",
        verifiedAt: "2026-12-28",
        rule: "Never bypass git hooks.",
        guardPreset: "none",
        guardPattern: "",
      }),
    ).toBe("- [inv-no-skip-hooks] (verified_at: 2026-12-28) Never bypass git hooks.");

    expect(
      buildInvariantDraftMarkdown({
        id: "inv-no-skip-hooks",
        verifiedAt: "2026-12-28",
        rule: "Never bypass\ngit hooks.",
        guardPreset: "deny:cmd",
        guardPattern: "--no-verify",
      }),
    ).toBe("- [inv-no-skip-hooks] (verified_at: 2026-12-28) Never bypass git hooks. [guard:deny:cmd=--no-verify]");

    expect(
      buildInvariantDraftMarkdown({
        id: "inv-protected-etc",
        verifiedAt: "2026-12-28",
        rule: "Confirm before editing /etc/.",
        guardPreset: "escalate_l2:path",
        guardPattern: "/etc/",
      }),
    ).toBe(
      "- [inv-protected-etc] (verified_at: 2026-12-28) Confirm before editing /etc/. [guard:escalate_l2:path=/etc/]",
    );
  });

  it("pre-fills approval reject and chat message captures with sensible scope, category, byte bounds, and guard presets", () => {
    const fixedNow = new Date("2026-12-28T00:00:00Z");

    const shellRejectPrefill = buildQuickCapturePrefillFromApproval(
      {
        toolName: "execute",
        summary: "Run git commit",
        commandPreview: "git commit -m wip --no-verify",
        matchedRule: "git_no_verify",
        sessionId: "sess_1",
        botId: "bot_dev",
      },
      { rejected: true, projectId: "proj_1" },
    );
    expect(shellRejectPrefill.source).toBe("approval_reject");
    expect(shellRejectPrefill.defaultCategory).toBe("pitfall");

    const shellState = inferInitialCaptureState(shellRejectPrefill, fixedNow);
    expect(shellState.scope).toBe("bot");
    expect(shellState.botId).toBe("bot_dev");
    expect(shellState.category).toBe("pitfall");
    expect(shellState.guardPreset).toBe("deny:cmd");
    expect(shellState.guardPattern).toBe("git commit -m wip --no-verify");
    expect(shellState.summary.length).toBeLessThanOrEqual(MEMORY_SUMMARY_MAX_CHARS);
    expect(measureUtf8Bytes(shellState.content)).toBeLessThanOrEqual(MEMORY_CONTENT_MAX_UTF8_BYTES);

    const fileEditPrefill = buildQuickCapturePrefillFromApproval(
      {
        toolName: "edit_file",
        summary: "Edit /etc/hosts",
        commandPreview: "/etc/hosts",
        sessionId: "sess_2",
      },
      { rejected: false },
    );
    const fileState = inferInitialCaptureState(fileEditPrefill, fixedNow);
    expect(fileState.scope).toBe("global");
    expect(fileState.guardPreset).toBe("escalate_l2:path");
    expect(fileState.guardPattern).toBe("/etc/hosts");

    const longCjk = "这是一个非常重要的经验教训，需要安全截断到 2048 字节以内。".repeat(120);
    const chatPrefill = buildQuickCapturePrefillFromChatMessage({
      text: longCjk,
      role: "assistant",
      sessionId: "sess_3",
      botId: "bot_qa",
    });
    const chatState = inferInitialCaptureState(chatPrefill, fixedNow);
    expect(chatState.category).toBe("preference");
    expect(chatState.guardPreset).toBe("none");
    expect(chatState.summary.length).toBeLessThanOrEqual(MEMORY_SUMMARY_MAX_CHARS);
    expect(measureUtf8Bytes(chatState.content)).toBeLessThanOrEqual(MEMORY_CONTENT_MAX_UTF8_BYTES);
  });

  it("renders Quick Capture triggers on StructuredApprovalCard for both pending and rejected states", () => {
    const pendingHtml = renderToStaticMarkup(
      createElement(StructuredApprovalCard, {
        approval: {
          approvalId: "appr_1",
          toolName: "execute",
          summary: "Push branch",
          commandPreview: "git push --force",
          matchedRule: "git_push_dangerous",
          denyAllowSession: true,
          riskTier: "hard_l2",
          level: "L2",
          createdAt: Date.now(),
        },
        isCancelled: false,
        onResolve: () => undefined,
        onQuickCapture: () => undefined,
      }),
    );
    expect(pendingHtml).toContain('data-testid="approval-quick-capture-btn"');
    expect(pendingHtml).toContain("沉淀规则 / 记忆");

    const rejectedHtml = renderToStaticMarkup(
      createElement(StructuredApprovalCard, {
        approval: {
          approvalId: "appr_2",
          toolName: "execute",
          summary: "Push branch",
          commandPreview: "git push --force",
          level: "L2",
          createdAt: Date.now(),
          resolvedDecision: "reject",
        },
        isCancelled: false,
        onResolve: () => undefined,
        onQuickCapture: () => undefined,
      }),
    );
    expect(rejectedHtml).toContain('data-testid="approval-post-reject-capture-btn"');
  });

  it("enforces CJK IME composition safety and wires all required API endpoints and entry points", () => {
    const modalSrc = readFileSync(join(srcRoot, "components/QuickKnowledgeCaptureModal.tsx"), "utf-8");
    expect(modalSrc).toContain("useImeCompositionGuard");
    expect(modalSrc).toContain("ime.isImeEnterOrComposing");
    expect(modalSrc).toContain("ime.isRecentlyComposing");
    expect(modalSrc).toContain("ime.compositionProps");
    expect(modalSrc).toContain("ime.blockPostCompositionFormEnter");
    expect(modalSrc).toContain("upsertMemoryCard");
    expect(modalSrc).toContain("/api/v1/knowledge/drafts");
    expect(modalSrc).toContain('kind: "invariant"');

    const dockSrc = readFileSync(join(srcRoot, "components/conversation/SessionActionDock.tsx"), "utf-8");
    expect(dockSrc).toContain("QuickKnowledgeCaptureModal");
    expect(dockSrc).toContain("onQuickCapture");

    const drawerSrc = readFileSync(join(srcRoot, "components/layout/NeedsYouDrawer.tsx"), "utf-8");
    expect(drawerSrc).toContain("QuickKnowledgeCaptureModal");
    expect(drawerSrc).toContain("onQuickCapture");

    const viewSrc = readFileSync(join(srcRoot, "views/NeedsYouView.tsx"), "utf-8");
    expect(viewSrc).toContain("QuickKnowledgeCaptureModal");
    const engineSrc = readFileSync(join(srcRoot, "components/needs-you/NeedsYouTriageEngine.tsx"), "utf-8");
    expect(engineSrc).toContain('data-testid="approval-quick-capture-btn"');

    const turnSrc = readFileSync(join(srcRoot, "components/conversation/TurnBlock.tsx"), "utf-8");
    expect(turnSrc).toContain('data-testid="user-quick-capture-btn"');
    expect(turnSrc).toContain('data-testid="assistant-quick-capture-btn"');
    expect(turnSrc).toContain("onQuickCapture");

    const stageSrc = readFileSync(join(srcRoot, "components/ConversationStage.tsx"), "utf-8");
    expect(stageSrc).toContain("QuickKnowledgeCaptureModal");
  });
});
