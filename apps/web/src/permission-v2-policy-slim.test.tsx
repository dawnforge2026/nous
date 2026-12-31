import { createRef } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { describe, expect, it, vi } from "vitest";
import {
  resolveBotPermissionMode,
  resolveSessionEffectivePermissionMode,
  type BotSummary,
  type InboxPayload,
  type NodeSummary,
  type PendingApprovalRecord,
  type SessionSummary,
} from "./lib/api.js";
import {
  buildBotSettingsPatchPayload,
  createBotConfigDraft,
  isBotConfigDirty,
} from "./views/bot-hub/helpers.js";
import { BotPermissionsGuardrailsSection } from "./views/bot-hub/BotPermissionsGuardrailsSection.js";
import { BotRuntimeConfigSection } from "./views/bot-hub/BotRuntimeConfigSection.js";
import { SecurityGovernancePanel } from "./components/SecurityGovernancePanel.js";
import { InspectorInfoPane } from "./components/inspector/InspectorInfoPane.js";
import { ConversationComposer } from "./components/conversation/ConversationComposer.js";
import { StructuredApprovalCard } from "./components/conversation/StructuredApprovalCard.js";
import { NeedsYouTriageEngine } from "./components/needs-you/NeedsYouTriageEngine.js";
import {
  classifyDesktopCuaAppPolicy,
  classifyDesktopCuaBanner,
} from "./lib/desktop-cua-geometry.js";

function makeBot(overrides: Partial<BotSummary> = {}): BotSummary {
  return {
    id: "bot_1",
    slug: "coder",
    name: "Coder Bot",
    defaultNodeId: "node_1",
    defaultProvider: "claude-acp",
    defaultModel: "claude-sonnet-4-5",
    defaultEffort: "medium",
    permissionPolicy: "L1",
    permissionMode: "full_access",
    allowLifecycleTools: false,
    homeDir: "/workspace/coder",
    ...overrides,
  };
}

function makeNode(overrides: Partial<NodeSummary> = {}): NodeSummary {
  return {
    id: "node_1",
    name: "Local Dev",
    platform: "linux",
    arch: "x64",
    status: "online",
    lastHeartbeat: 1_760_000_000_000,
    allowedRoots: ["/workspace"],
    capabilities: {
      acpProviders: ["claude-acp"],
      herdrCore: true,
      agentBrowser: false,
      osSandbox: "bwrap",
      cow: "reflink",
    },
    ...overrides,
  };
}

function makeSession(overrides: Partial<SessionSummary> = {}): SessionSummary {
  return {
    id: "sess_1",
    botId: "bot_1",
    nodeId: "node_1",
    title: "Permission V2 Test",
    provider: "claude-acp",
    model: "claude-sonnet-4-5",
    effort: "medium",
    status: "idle",
    generation: 1,
    permissionMode: "full_access",
    ownerLockedReadonly: false,
    turnCount: 1,
    stepCount: 1,
    totalInputTokens: 1000,
    totalCachedTokens: 200,
    totalOutputTokens: 400,
    createdAt: 1_760_000_000_000,
    updatedAt: 1_760_000_000_000,
    ...overrides,
  };
}

describe("Permission V2 Policy Slim UI", () => {
  it("renders BotPermissionsGuardrailsSection with 4-mode selector and BotRuntimeConfigSection with default-10 + allowLifecycleTools toggle", () => {
    const bot = makeBot({ permissionMode: "auto_edit", allowLifecycleTools: false });
    const draft = createBotConfigDraft(bot);
    expect(draft.permissionMode).toBe("auto_edit");
    expect(draft.allowLifecycleTools).toBe(false);
    expect(isBotConfigDirty(bot, draft)).toBe(false);

    const updatedDraft = { ...draft, permissionMode: "ask" as const, allowLifecycleTools: true };
    expect(isBotConfigDirty(bot, updatedDraft)).toBe(true);
    const patch = buildBotSettingsPatchPayload(bot, updatedDraft, 10_000_000);
    expect(patch.permissionMode).toBe("ask");
    expect(patch.allowLifecycleTools).toBe(true);
    expect(patch).not.toHaveProperty("approvalRules");
    expect(patch).not.toHaveProperty("acpPermissionPolicy");
    expect(patch).not.toHaveProperty("toolGroups");

    const permHtml = renderToStaticMarkup(
      <BotPermissionsGuardrailsSection
        bot={bot}
        permissionMode="full_access"
        onPermissionModeChange={vi.fn()}
        maxDelegationDepth="3"
        onMaxDelegationDepthChange={vi.fn()}
        tokenBudgetPerRoot="10000000"
        onTokenBudgetPerRootChange={vi.fn()}
        budgetPreview={{ label: "10,000,000 ≈ 10M", isError: false }}
      />,
    );
    expect(permHtml).toContain('data-testid="bot-permission-mode-select"');
    expect(permHtml).toContain("Full Access");
    expect(permHtml).toContain("Auto Edit");
    expect(permHtml).toContain("Ask");
    expect(permHtml).toContain("Read Only");
    expect(permHtml).not.toContain("approvalRules");
    expect(permHtml).not.toContain("acpPermissionPolicy");
    expect(permHtml).not.toContain("safeCleanRoots");

    const runtimeHtml = renderToStaticMarkup(
      <BotRuntimeConfigSection
        hubUrl="http://127.0.0.1:8787"
        bot={bot}
        nodes={[makeNode()]}
        projects={[]}
        isConfigDirty={false}
        name={bot.name}
        onNameChange={vi.fn()}
        description=""
        onDescriptionChange={vi.fn()}
        descTextareaRef={createRef<HTMLTextAreaElement>()}
        defaultNodeId={bot.defaultNodeId}
        onDefaultNodeIdChange={vi.fn()}
        homeDir={bot.homeDir}
        onHomeDirChange={vi.fn()}
        defaultProjectId=""
        onDefaultProjectIdChange={vi.fn()}
        providerCatalog={[]}
        providerOptions={[{ id: "claude-acp", label: "Claude" }]}
        modelOptions={[{ id: "claude-sonnet-4-5", label: "Claude Sonnet 4.5" }]}
        defaultProvider={bot.defaultProvider}
        onDefaultProviderChange={vi.fn()}
        defaultModel={bot.defaultModel}
        onDefaultModelChange={vi.fn()}
        customModelMode={false}
        onToggleCustomModelMode={vi.fn()}
        defaultEffort={bot.defaultEffort}
        onDefaultEffortChange={vi.fn()}
        availableSkills={[]}
        compiledSkillsSnapshot={[]}
        enabledSkillsList={[]}
        onEnabledSkillsChange={vi.fn()}
        onAddEnabledSkill={vi.fn()}
        onToggleEnabledSkill={vi.fn()}
        skillInputDraft=""
        onSkillInputDraftChange={vi.fn()}
        filteredSkillSuggestions={[]}
        skillPacksList={[]}
        onSkillPacksChange={vi.fn()}
        onAddSkillPack={vi.fn()}
        onToggleSkillPack={vi.fn()}
        packInputDraft=""
        onPackInputDraftChange={vi.fn()}
        filteredPackSuggestions={[]}
        allowLifecycleTools={false}
        onAllowLifecycleToolsChange={vi.fn()}
        failoverEnabled={false}
        onFailoverEnabledChange={vi.fn()}
        failoverMaxAttempts="2"
        onFailoverMaxAttemptsChange={vi.fn()}
        failoverFailureThreshold="3"
        onFailoverFailureThresholdChange={vi.fn()}
        failoverCooldownSec="60"
        onFailoverCooldownSecChange={vi.fn()}
        fallbackProvidersList={[]}
        onFallbackProvidersChange={vi.fn()}
        fallbackAddRow={null}
        providerHealthEntries={[]}
        loadingProviderHealth={false}
        onReloadProviderHealth={vi.fn().mockResolvedValue(undefined)}
      />,
    );
    expect(runtimeHtml).toContain("All 10 standard MCP tool groups enabled by default");
    expect(runtimeHtml).toContain('data-testid="bot-allow-lifecycle-toggle"');
    expect(runtimeHtml).toContain("nous_lifecycle_manage");
    expect(runtimeHtml).not.toContain("tool-group-chip-");
  });

  it("renders 4-mode permission selector in ConversationComposer and locked indicator for non-owner guest sessions", () => {
    const baseProps = {
      hubUrl: "http://127.0.0.1:8787",
      isRunning: false,
      sending: false,
      isViewingOlderSegment: false,
      prompt: "",
      setPromptState: vi.fn(),
      setPromptProgrammatically: vi.fn(),
      syncTextareaHeight: vi.fn(),
      textareaRef: createRef<HTMLTextAreaElement>(),
      fileInputRef: createRef<HTMLInputElement>(),
      attachments: [],
      onRemoveAttachment: vi.fn(),
      onUploadFiles: vi.fn().mockResolvedValue(undefined),
      onPaste: vi.fn(),
      matchedSlashCommands: [],
      showSlashHints: false,
      slashActiveIdx: 0,
      setSlashActiveIdx: vi.fn(),
      executeSlashCommand: vi.fn().mockReturnValue(false),
      modelGroups: { primary: [{ id: "claude-sonnet-4-5", label: "Claude Sonnet 4.5" }], others: [] },
      customModelInput: "",
      setCustomModelInput: vi.fn(),
      onSwitchModel: vi.fn().mockResolvedValue(undefined),
      pasteShortcutLabel: "Ctrl+V",
      onCancel: vi.fn().mockResolvedValue(undefined),
      onSendOrSteer: vi.fn().mockResolvedValue(undefined),
    };

    const ownerHtml = renderToStaticMarkup(
      <ConversationComposer
        {...baseProps}
        session={makeSession({ permissionMode: "full_access", ownerLockedReadonly: false })}
        permissionMode="full_access"
        onChangePermissionMode={vi.fn()}
        isNonOwnerLocked={false}
      />,
    );
    expect(ownerHtml).toContain('data-testid="session-permission-mode-select"');
    expect(ownerHtml).toContain('data-permission-mode="full_access"');
    expect(ownerHtml).toContain("Full Access");
    expect(ownerHtml).toContain("Auto Edit");
    expect(ownerHtml).toContain("Ask");
    expect(ownerHtml).toContain("Read Only");
    expect(ownerHtml).not.toContain('data-testid="session-permission-locked-readonly"');

    const guestHtml = renderToStaticMarkup(
      <ConversationComposer
        {...baseProps}
        session={makeSession({ permissionMode: "read_only", ownerLockedReadonly: true })}
        permissionMode="read_only"
        onChangePermissionMode={vi.fn()}
        isNonOwnerLocked={true}
      />,
    );
    expect(guestHtml).toContain('data-testid="session-permission-locked-readonly"');
    expect(guestHtml).toContain("Read Only");
    expect(guestHtml).not.toContain('data-testid="session-permission-mode-select"');

    // Legacy fallback resolution helper
    expect(resolveBotPermissionMode(makeBot({ permissionMode: undefined, permissionPolicy: "L0" }))).toBe("read_only");
    expect(
      resolveBotPermissionMode(
        makeBot({ permissionMode: undefined, permissionPolicy: "L1", acpPermissionPolicy: "strict_ask" }),
      ),
    ).toBe("ask");
    expect(
      resolveSessionEffectivePermissionMode(
        makeSession({ permissionMode: "full_access", ownerLockedReadonly: true }),
        makeBot({ permissionMode: "full_access" }),
      ),
    ).toBe("read_only");
  });

  it("renders Security Redlines Overview without grants/simulator and removes ActiveApprovalGrantsCard from InspectorInfoPane", () => {
    const overviewHtml = renderToStaticMarkup(
      <SecurityGovernancePanel hubUrl="http://127.0.0.1:8787" bots={[makeBot()]} />,
    );
    expect(overviewHtml).toContain('data-testid="security-redlines-overview"');
    expect(overviewHtml).toContain("nous_channel_send");
    expect(overviewHtml).toContain("protectedDevices");
    expect(overviewHtml).toContain("APP_DENYLISTED");
    expect(overviewHtml).toContain("before_tool_call");
    expect(overviewHtml).toContain('href="#lifecycle-hooks-studio"');

    const inspectorHtml = renderToStaticMarkup(
      <InspectorInfoPane
        active={true}
        hubUrl="http://127.0.0.1:8787"
        theme="light"
        session={makeSession()}
        bot={makeBot()}
        node={makeNode()}
        project={null}
        onOpenFile={vi.fn()}
        onEditBotKnowledge={vi.fn()}
      />,
    );
    expect(inspectorHtml).toContain('data-testid="inspector-info-pane"');
    expect(inspectorHtml).not.toContain("active-approval-grants-card");
  });

  it("simplifies StructuredApprovalCard and NeedsYouTriageEngine to denyAllowSession-only gating", () => {
    const cacheableHtml = renderToStaticMarkup(
      <StructuredApprovalCard
        approval={{
          approvalId: "appr_ask_1",
          toolName: "run_command",
          summary: "Run unit tests",
          commandPreview: "pnpm test",
          denyAllowSession: false,
          level: "L2",
          createdAt: 1_760_000_000_000,
        }}
        isCancelled={false}
        onResolve={vi.fn()}
      />,
    );
    expect(cacheableHtml).toContain('data-testid="approval-allow-once-btn"');
    expect(cacheableHtml).toContain('data-testid="approval-allow-session-btn"');
    expect(cacheableHtml).toContain('data-testid="approval-deny-btn"');
    expect(cacheableHtml).not.toContain('data-testid="approval-allow-tree-btn"');
    expect(cacheableHtml).not.toContain('data-testid="approval-risk-tier"');
    expect(cacheableHtml).not.toContain('data-testid="approval-scope-hint"');
    expect(cacheableHtml).not.toContain("高危必审");
    expect(cacheableHtml).not.toContain("常规审批");

    const nonCacheableApproval: PendingApprovalRecord = {
      approvalId: "appr_im_1",
      sessionId: "sess_1",
      botId: "bot_1",
      nodeId: "node_1",
      sessionTitle: "Release",
      toolName: "nous_channel_send",
      summary: "Send IM alert",
      matchedRule: "nous_channel_send",
      denyAllowSession: true,
      level: "L2",
      createdAt: 1_760_000_000_000,
    };
    const inbox: InboxPayload = {
      generatedAt: 1_760_000_000_000,
      pendingApprovals: [nonCacheableApproval],
      pendingDecisions: [],
      pendingTakeovers: [],
      pendingDrafts: [],
      pendingTerminalAttention: [],
      offlineNodes: [],
      failedJobs: [],
      totalCount: 1,
    };
    const triageHtml = renderToStaticMarkup(
      <NeedsYouTriageEngine
        mode="full"
        hubUrl="http://127.0.0.1:8787"
        inbox={inbox}
        bots={[makeBot()]}
        nodes={[makeNode()]}
        onOpenSession={vi.fn()}
        onOpenNodes={vi.fn()}
        onRefresh={vi.fn()}
      />,
    );
    expect(triageHtml).toContain('data-testid="approval-allow-once-btn"');
    expect(triageHtml).toContain('data-testid="approval-deny-btn"');
    expect(triageHtml).not.toContain('data-testid="approval-allow-session-btn"');
    expect(triageHtml).not.toContain('data-testid="approval-allow-tree-btn"');
    expect(triageHtml).not.toContain('data-testid="approval-risk-tier"');
    expect(triageHtml).not.toContain('data-testid="approval-scope-hint"');
  });

  it("removes obsolete Desktop CUA allowlist hints while preserving APP_DENYLISTED lockout", () => {
    const normalPolicy = classifyDesktopCuaAppPolicy({ sensitiveCategory: "none" });
    expect(normalPolicy.blocked).toBe(false);
    expect(normalPolicy.label).not.toContain("白名单");

    const denyPolicy = classifyDesktopCuaAppPolicy({ sensitiveCategory: "password_manager" });
    expect(denyPolicy.blocked).toBe(true);
    expect(denyPolicy.label).toContain("APP_DENYLISTED");

    const disabledBanner = classifyDesktopCuaBanner({
      errorCode: "DESKTOP_CUA_DISABLED",
      nodePlatform: "darwin",
      nodeOnline: true,
    });
    expect(disabledBanner?.description).not.toContain("白名单");
  });
});
