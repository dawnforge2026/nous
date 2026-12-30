import { readFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { createElement, createRef } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { afterEach, describe, expect, it } from "vitest";
import type {
  BotSummary,
  NodeSummary,
  ProjectSummary,
  SessionSummary,
  WorkstreamSummary,
} from "./lib/api.js";
import { splitUnifiedDiffByFile, type NativeSubagentLane } from "./lib/chat-stream.js";
import type { PromptTemplateRecord } from "./lib/prompt-templates.js";
import { computeContextWaterLevel } from "./lib/rollover-chains.js";
import { clearInspectorPaneStates } from "./lib/ui-prefs.js";
import { ConversationComposer } from "./components/conversation/ConversationComposer.js";
import { ConversationHeader } from "./components/conversation/ConversationHeader.js";
import { SubagentDetailDrawer } from "./components/conversation/SubagentDetailDrawer.js";
import { ConfirmProvider } from "./components/ConfirmDialog.js";
import { DiffViewerPanel } from "./components/DiffViewerPanel.js";
import {
  buildDiffFileTree,
  collectAllDiffTreeFolderIds,
  filterDiffFileEntries,
  getDiffPathBaseName,
  resolveDiffFileStatus,
  type DiffFileTreeEntry,
  type DiffFileTreeFolderNode,
} from "./components/inspector/diff-file-tree.js";
import {
  clearAllSidechatTabDrafts,
  computeSidechatTextareaHeight,
  InspectorSidechatPane,
  setSidechatTabDraft,
  SIDECHAT_TEXTAREA_MAX_HEIGHT_PX,
  SIDECHAT_TEXTAREA_MIN_HEIGHT_PX,
  syncSidechatTextareaHeight,
} from "./components/inspector/InspectorSidechatPane.js";
import {
  ProviderBrandIcon,
  resolveProviderBrandKind,
} from "./components/ui/ProviderBrandIcon.js";

const SRC_ROOT = dirname(fileURLToPath(import.meta.url));

function readSrc(relPath: string): string {
  return readFileSync(join(SRC_ROOT, relPath), "utf8");
}

function makeSession(overrides: Partial<SessionSummary> = {}): SessionSummary {
  return {
    id: "sess_w4p5_1",
    botId: "bot_1",
    nodeId: "node_1",
    title: "Wave 4.5 Polish Session",
    provider: "agy-acp",
    model: "gemini-3-pro",
    effort: "xhigh",
    generation: 1,
    status: "idle",
    turnCount: 2,
    totalInputTokens: 1200,
    totalCachedTokens: 400,
    totalOutputTokens: 300,
    createdAt: 1_750_000_000_000,
    updatedAt: 1_750_000_050_000,
    ...overrides,
  };
}

function makeBot(overrides: Partial<BotSummary> = {}): BotSummary {
  return {
    id: "bot_1",
    slug: "polish-bot",
    name: "Polish Bot",
    defaultNodeId: "node_1",
    defaultProvider: "agy-acp",
    defaultModel: "gemini-3-pro",
    defaultEffort: "xhigh",
    permissionPolicy: "L1",
    homeDir: "/workspace/nous",
    ...overrides,
  };
}

function makeNode(overrides: Partial<NodeSummary> = {}): NodeSummary {
  return {
    id: "node_1",
    name: "dev-node",
    platform: "linux",
    arch: "x64",
    status: "online",
    lastHeartbeat: 1_750_000_050_000,
    capabilities: {
      acpProviders: ["agy-acp", "codex-acp", "claude-acp", "pi-acp"],
      herdrCore: false,
      agentBrowser: false,
      osSandbox: "none",
      cow: "none",
    },
    ...overrides,
  };
}

function makeProject(): ProjectSummary {
  return {
    id: "proj_1",
    name: "nous",
    nodeId: "node_1",
    repoPath: "/workspace/nous",
    defaultBranch: "main",
    createdAt: 1_750_000_000_000,
    updatedAt: 1_750_000_050_000,
  };
}

function makeWorkstream(): WorkstreamSummary {
  return {
    id: "ws_1",
    title: "Craft Polish",
    status: "active",
    briefMd: "Polish craft items",
    tags: [],
    activeSessionCount: 1,
    totalSessionCount: 1,
    activeWorktreeCount: 1,
    docCount: 0,
    createdAt: 1_750_000_000_000,
    updatedAt: 1_750_000_050_000,
  };
}

const SAMPLE_TEMPLATES: PromptTemplateRecord[] = [
  {
    name: "code-review",
    title: "Code Review",
    description: "Inspect changes carefully",
    category: "review",
    variables: [],
    body: "Please review the diff carefully.",
    source: "builtin",
  },
];

afterEach(() => {
  clearAllSidechatTabDrafts();
  clearInspectorPaneStates();
});

describe("Wave 4.5 — Item 1: Direct 1-Click + File Upload & / Slash Trigger", () => {
  it("renders direct 1-click + upload buttons (no intermediate dropdown) and opens / template picker on typing in Main & SideChat", () => {
    const mainHtml = renderToStaticMarkup(
      createElement(ConversationComposer, {
        session: makeSession(),
        isRunning: false,
        sending: false,
        isViewingOlderSegment: false,
        prompt: "please run /code",
        setPromptState: () => undefined,
        setPromptProgrammatically: () => undefined,
        syncTextareaHeight: () => undefined,
        textareaRef: createRef<HTMLTextAreaElement>(),
        fileInputRef: createRef<HTMLInputElement>(),
        attachments: [],
        onRemoveAttachment: () => undefined,
        onUploadFiles: async () => undefined,
        onPaste: () => undefined,
        matchedSlashCommands: [],
        showSlashHints: false,
        slashActiveIdx: 0,
        setSlashActiveIdx: () => undefined,
        executeSlashCommand: () => false,
        modelGroups: {
          primary: [{ id: "gemini-3-pro", label: "Gemini 3 Pro" }],
          others: [],
        },
        customModelInput: "",
        setCustomModelInput: () => undefined,
        onSwitchModel: async () => undefined,
        permissionLevel: "L1",
        setPermissionLevel: () => undefined,
        botPermissionCeiling: 1,
        botPermissionBadgeShortLabel: "L1",
        pasteShortcutLabel: "Cmd+V",
        promptTemplates: SAMPLE_TEMPLATES,
        onCancel: async () => undefined,
        onSendOrSteer: async () => undefined,
      }),
    );

    // Direct 1-click upload button: clean tooltip, zero dropdown popover attributes
    const mainAttachBtn =
      /<button[^>]*data-testid="composer-attach-btn"[^>]*>[\s\S]*?<\/button>/.exec(mainHtml)?.[0] ??
      "";
    expect(mainAttachBtn).toContain('title="添加文件或图片"');
    expect(mainAttachBtn).toContain('aria-label="添加文件或图片"');
    expect(mainAttachBtn).not.toContain('aria-haspopup="menu"');
    expect(mainHtml).not.toContain('data-testid="composer-plus-menu"');
    expect(mainHtml).not.toContain('data-testid="composer-menu-templates-btn"');
    // Mid-draft `/` opens PromptTemplatePicker directly in slash mode
    expect(mainHtml).toContain('data-testid="prompt-template-picker"');
    expect(mainHtml).toContain('data-picker-mode="slash"');
    expect(mainHtml).toContain("/code-review");

    // Source verification: clicking + invokes fileInputRef.current?.click() directly in BOTH composers
    const composerSrc = readSrc("components/conversation/ConversationComposer.tsx");
    expect(composerSrc).toContain('data-testid="composer-attach-btn"');
    expect(composerSrc).toContain("onClick={() => fileInputRef.current?.click()}");
    expect(composerSrc).not.toContain('data-testid="composer-plus-menu"');

    const sidechatSrc = readSrc("components/inspector/InspectorSidechatPane.tsx");
    expect(sidechatSrc).toContain('data-testid="sidechat-plus-menu-btn"');
    expect(sidechatSrc).toContain("onClick={() => fileInputRef.current?.click()}");
    expect(sidechatSrc).not.toContain('data-testid="sidechat-plus-menu"');

    // SideChat SSR check: direct + upload button with no dropdown menu
    setSidechatTabDraft("sess_w4p5_1", "__draft__", "check /code");
    const sidechatHtml = renderToStaticMarkup(
      createElement(InspectorSidechatPane, {
        active: true,
        hubUrl: "http://127.0.0.1:8787",
        theme: "light",
        session: makeSession(),
        bot: makeBot(),
        node: makeNode(),
        bots: [makeBot()],
      }),
    );
    const scAttachBtn =
      /<button[^>]*data-testid="sidechat-plus-menu-btn"[^>]*>[\s\S]*?<\/button>/.exec(
        sidechatHtml,
      )?.[0] ?? "";
    expect(scAttachBtn).toContain('title="添加文件或图片"');
    expect(scAttachBtn).toContain('aria-label="添加文件或图片"');
    expect(scAttachBtn).not.toContain('aria-haspopup="menu"');
    expect(sidechatHtml).not.toContain('data-testid="sidechat-plus-menu"');
  });
});

describe("Wave 4.5 — Item 2: Eliminate Duplicate SideChat Entry in Topbar", () => {
  it("hides header-sidechat-toggle when inspectorOpen=true and shows it when inspectorOpen=false", () => {
    const sess = makeSession();
    const baseHeaderProps = {
      session: sess,
      bot: makeBot(),
      node: makeNode(),
      project: makeProject(),
      activeStreamSessionId: sess.id,
      topBarLeftInset: 14,
      isMacOverlay: false,
      editingTitle: false,
      setEditingTitle: () => undefined,
      titleDraft: sess.title ?? "",
      setTitleDraft: () => undefined,
      onSaveTitle: async () => undefined,
      linkedWorkstream: makeWorkstream(),
      selectableWorkstreams: [makeWorkstream()],
      delegationChildCount: 0,
      workstreamModalOpen: false,
      setWorkstreamModalOpen: () => undefined,
      wsDraftId: "ws_1",
      setWsDraftId: () => undefined,
      wsDraftStageTag: "开发",
      setWsDraftStageTag: () => undefined,
      wsDraftContextMode: "standard" as const,
      setWsDraftContextMode: () => undefined,
      wsIncludeSubtree: true,
      setWsIncludeSubtree: () => undefined,
      savingWsLink: false,
      onOpenWorkstreamModal: () => undefined,
      onSaveWorkstreamLink: async () => undefined,
      onDetachWorkstream: async () => undefined,
      contextWaterLevel: computeContextWaterLevel(50_000, 200_000),
      rolloverChainInfo: {
        segments: [sess],
        currentIdx: 0,
        latestSegment: sess,
        isViewingOlderSegment: false,
        targetLatestSessionId: sess.id,
      },
      effectiveRolloverCount: 0,
      rolloverBadgeLabel: null,
      onOpenInspector: () => undefined,
    };

    const openInspectorHtml = renderToStaticMarkup(
      createElement(ConversationHeader, { ...baseHeaderProps, inspectorOpen: true }),
    );
    expect(openInspectorHtml).not.toContain('data-testid="header-sidechat-toggle"');

    const closedInspectorHtml = renderToStaticMarkup(
      createElement(ConversationHeader, { ...baseHeaderProps, inspectorOpen: false }),
    );
    expect(closedInspectorHtml).toContain('data-testid="header-sidechat-toggle"');

    // SideChat sessions never show header-sidechat-toggle even if inspector is closed
    const sidechatSessionHtml = renderToStaticMarkup(
      createElement(ConversationHeader, {
        ...baseHeaderProps,
        session: makeSession({ edgeKind: "sidechat" }),
        inspectorOpen: false,
      }),
    );
    expect(sidechatSessionHtml).not.toContain('data-testid="header-sidechat-toggle"');
  });
});

describe("Wave 4.5 — Item 3: Non-Modal Docked SubagentDetailDrawer (Zero Blur/Scrim)", () => {
  it("renders non-modal docked panel with zero backdrop blur/scrim, pass-through pointer-events, and Esc+IME guard", () => {
    const lane: NativeSubagentLane = {
      subagentId: "sub_w4p5",
      role: "Code Researcher",
      status: "done",
      prompt: "Inspect routing",
      finalReport: "All routes clean.",
      tools: [],
      stepCount: 2,
      errorCount: 0,
      startedAt: 1_750_000_000_000,
    };

    const html = renderToStaticMarkup(
      createElement(SubagentDetailDrawer, {
        lane,
        cleanRole: "Code Researcher",
        onClose: () => undefined,
      }),
    );

    expect(html).toContain('data-testid="subagent-detail-backdrop"');
    expect(html).toContain('data-non-modal="true"');
    expect(html).toContain('data-testid="subagent-detail-drawer"');
    expect(html).toContain('data-state="open"');
    expect(html).toContain('data-docked="true"');
    expect(html).toContain('aria-modal="false"');

    // CSS invariants: zero dark scrim, zero backdrop-filter blur, pointer-events pass-through on outer layer
    const convCss = readSrc("styles/conversation-v2.css");
    const backdropBlock =
      /\.nous-subagent-drawer-backdrop\s*\{([^}]*)\}/.exec(convCss)?.[1] ?? "";
    expect(backdropBlock).toContain("background: transparent");
    expect(backdropBlock).toContain("backdrop-filter: none");
    expect(backdropBlock).toContain("pointer-events: none");
    expect(backdropBlock).not.toContain("blur(");
    expect(backdropBlock).not.toContain("rgba(15, 23, 42");

    const drawerBlock = /\.nous-subagent-drawer\s*\{([^}]*)\}/.exec(convCss)?.[1] ?? "";
    expect(drawerBlock).toContain("pointer-events: auto");
    expect(drawerBlock).toContain("border-left: 1px solid var(--border-hairline)");
    expect(drawerBlock).toContain("box-shadow: var(--shadow-float)");

    // Esc + IME guard preserved
    const drawerSrc = readSrc("components/conversation/SubagentDetailDrawer.tsx");
    expect(drawerSrc).toContain("if (e.isComposing || e.keyCode === 229) return;");
    expect(drawerSrc).toContain("e.stopPropagation();");
  });
});

describe("Wave 4.5 — Item 4: Diff Studio Left-Right Split Layout & Hierarchical Directory Tree", () => {
  it("compacts single-child folder chains, sorts folders before files, aggregates counts, and detects M/A/D/R statuses", () => {
    const entries: DiffFileTreeEntry[] = [
      {
        key: "apps/desktop-tauri/src-tauri/src/main.rs",
        fileName: "apps/desktop-tauri/src-tauri/src/main.rs",
        baseName: getDiffPathBaseName("apps/desktop-tauri/src-tauri/src/main.rs"),
        status: "M",
        additions: 12,
        deletions: 4,
      },
      {
        key: "apps/desktop-tauri/src-tauri/src/lib.rs",
        fileName: "apps/desktop-tauri/src-tauri/src/lib.rs",
        baseName: getDiffPathBaseName("apps/desktop-tauri/src-tauri/src/lib.rs"),
        status: "A",
        additions: 30,
        deletions: 0,
      },
      {
        key: "README.md",
        fileName: "README.md",
        baseName: "README.md",
        status: "M",
        additions: 2,
        deletions: 1,
      },
      {
        key: "packages/core/old.ts",
        fileName: "packages/core/old.ts",
        baseName: "old.ts",
        status: "D",
        additions: 0,
        deletions: 18,
      },
    ];

    const tree = buildDiffFileTree(entries);
    // Folders first (alphabetical), then root file README.md
    expect(tree.map((n) => n.kind)).toEqual(["folder", "folder", "file"]);

    const tauriFolder = tree[0] as DiffFileTreeFolderNode;
    // Smart single-child folder compaction: 4 levels collapsed into 1 readable path
    expect(tauriFolder.name).toBe("apps/desktop-tauri/src-tauri/src");
    expect(tauriFolder.fullPath).toBe("apps/desktop-tauri/src-tauri/src");
    expect(tauriFolder.fileCount).toBe(2);
    expect(tauriFolder.additions).toBe(42);
    expect(tauriFolder.deletions).toBe(4);
    expect(tauriFolder.children.map((c) => c.name)).toEqual(["lib.rs", "main.rs"]);

    const pkgFolder = tree[1] as DiffFileTreeFolderNode;
    expect(pkgFolder.name).toBe("packages/core");
    expect(pkgFolder.fileCount).toBe(1);

    expect(collectAllDiffTreeFolderIds(tree)).toEqual([
      "dir:apps/desktop-tauri/src-tauri/src",
      "dir:packages/core",
    ]);

    expect(filterDiffFileEntries(entries, "main.rs").map((e) => e.baseName)).toEqual(["main.rs"]);
    expect(filterDiffFileEntries(entries, "PACKAGES").map((e) => e.baseName)).toEqual(["old.ts"]);

    // Status detection from splitUnifiedDiffByFile (M, A, D, R)
    const rawMultiStatusDiff = [
      "diff --git a/apps/web/src/new.ts b/apps/web/src/new.ts",
      "new file mode 100644",
      "--- /dev/null",
      "+++ b/apps/web/src/new.ts",
      "@@ -0,0 +1,2 @@",
      "+export const a = 1;",
      "+export const b = 2;",
      "diff --git a/apps/web/src/gone.ts b/apps/web/src/gone.ts",
      "deleted file mode 100644",
      "--- a/apps/web/src/gone.ts",
      "+++ /dev/null",
      "@@ -1,1 +0,0 @@",
      "-export const old = true;",
      "diff --git a/apps/web/src/old-name.ts b/apps/web/src/new-name.ts",
      "rename from apps/web/src/old-name.ts",
      "rename to apps/web/src/new-name.ts",
      "--- a/apps/web/src/old-name.ts",
      "+++ b/apps/web/src/new-name.ts",
      "@@ -1,1 +1,1 @@",
      "-export const n = 1;",
      "+export const n = 2;",
      "diff --git a/apps/web/src/mod.ts b/apps/web/src/mod.ts",
      "--- a/apps/web/src/mod.ts",
      "+++ b/apps/web/src/mod.ts",
      "@@ -1,1 +1,1 @@",
      "-const x = 1;",
      "+const x = 2;",
    ].join("\n");

    const parsed = splitUnifiedDiffByFile(rawMultiStatusDiff);
    expect(parsed.map((f) => resolveDiffFileStatus(f))).toEqual(["A", "D", "R", "M"]);

    // Render DiffViewerPanel with >= 6 files -> shows Left-Right split layout, tree view default,
    // tree/flat toggle, and filename filter input!
    const sixFilesDiff = Array.from({ length: 6 }, (_, i) =>
      [
        `diff --git a/apps/web/src/feature/file_${i}.ts b/apps/web/src/feature/file_${i}.ts`,
        `--- a/apps/web/src/feature/file_${i}.ts`,
        `+++ b/apps/web/src/feature/file_${i}.ts`,
        "@@ -1,1 +1,2 @@",
        `-const v = ${i};`,
        `+const v = ${i + 1};`,
        `+export const k${i} = v;`,
      ].join("\n"),
    ).join("\n");

    const diffHtml = renderToStaticMarkup(
      createElement(
        ConfirmProvider,
        null,
        createElement(DiffViewerPanel, {
          rawDiff: sixFilesDiff,
          theme: "light",
        }),
      ),
    );

    expect(diffHtml).toContain('data-testid="diff-split-layout"');
    expect(diffHtml).toContain('data-testid="diff-file-sidebar"');
    expect(diffHtml).toContain('data-view-mode="tree"');
    expect(diffHtml).toContain('data-testid="diff-file-view-mode-toggle"');
    expect(diffHtml).toContain("目录树");
    expect(diffHtml).toContain('data-testid="diff-file-filter-input"');
    expect(diffHtml).toContain('data-testid="diff-tree-folder"');
    expect(diffHtml).toContain("apps/web/src/feature");
    expect(diffHtml).toContain('data-testid="diff-tree-file"');
    expect(diffHtml).toContain('data-testid="diff-canvas"');

    // Container query responsive rule < 520px present on ancestor `.nous-diff-studio-root` (never self-querying `.nous-diff-split-body`)
    const diffStudioCss = readSrc("styles/diff-studio.css");
    const rootBlock = /\.nous-diff-studio-root\s*\{([^}]*)\}/.exec(diffStudioCss)?.[1] ?? "";
    expect(rootBlock).toContain("container-name: diff-studio");
    expect(diffStudioCss).toContain("@container diff-studio (max-width: 519px)");
    expect(diffHtml).toContain('class="nous-diff-studio-root"');
  });
});

describe("Wave 4.5 — Item 5: Unified Model Picker Trigger & Bespoke CLI Brand Icons", () => {
  it("renders distinct bespoke SVG marks for agy-acp, codex-acp, claude-acp, pi-acp, and fallback", () => {
    expect(resolveProviderBrandKind("agy-acp")).toBe("agy");
    expect(resolveProviderBrandKind("codex-acp")).toBe("codex");
    expect(resolveProviderBrandKind("claude-acp")).toBe("claude");
    expect(resolveProviderBrandKind("claude-code-acp")).toBe("claude");
    expect(resolveProviderBrandKind("pi-acp")).toBe("pi");
    expect(resolveProviderBrandKind("custom-provider")).toBe("generic");

    const rendered = (["agy-acp", "codex-acp", "claude-acp", "pi-acp", "other"] as const).map(
      (provider) => renderToStaticMarkup(createElement(ProviderBrandIcon, { provider })),
    );

    expect(rendered[0]).toContain('data-provider-brand="agy"');
    expect(rendered[1]).toContain('data-provider-brand="codex"');
    expect(rendered[2]).toContain('data-provider-brand="claude"');
    expect(rendered[3]).toContain('data-provider-brand="pi"');
    expect(rendered[4]).toContain('data-provider-brand="generic"');

    // Crisp 24x24 viewBox tuned for 13.5-14px rendering; AGY uses arch-"A"/delta-prism (NOT generic 4-point star)
    for (const svg of rendered) {
      expect(svg).toContain('viewBox="0 0 24 24"');
    }
    expect(rendered[0]).toContain("M12 2.4C13.5 2.4");
    expect(rendered[0]).not.toContain("M8 1.25C8.58 4.88");
    // OpenAI official 6-petal interlaced hexagonal blossom knot
    expect(rendered[1]).toContain("M22.2819 9.8211");
    // Anthropic Claude official sunburst spark mark
    expect(rendered[2]).toContain("M4.709 15.955");
    // Pi geometric π mark
    expect(rendered[3]).toContain("M3.4 7.8");

    // Every brand icon renders a distinct SVG path signature
    expect(new Set(rendered).size).toBe(5);
  });

  it("renders icon-only selected harness triggers (no redundant AGY/Claude/Codex/Pi text) while preserving provider tabs & accessibility tooltips", () => {
    const sess = makeSession({
      provider: "agy-acp",
      model: "gemini-3-pro",
      effort: "xhigh",
    });

    const mainHtml = renderToStaticMarkup(
      createElement(ConversationComposer, {
        session: sess,
        isRunning: false,
        sending: false,
        isViewingOlderSegment: false,
        prompt: "",
        setPromptState: () => undefined,
        setPromptProgrammatically: () => undefined,
        syncTextareaHeight: () => undefined,
        textareaRef: createRef<HTMLTextAreaElement>(),
        fileInputRef: createRef<HTMLInputElement>(),
        attachments: [],
        onRemoveAttachment: () => undefined,
        onUploadFiles: async () => undefined,
        onPaste: () => undefined,
        matchedSlashCommands: [],
        showSlashHints: false,
        slashActiveIdx: 0,
        setSlashActiveIdx: () => undefined,
        executeSlashCommand: () => false,
        modelGroups: {
          primary: [{ id: "gemini-3-pro", label: "Gemini 3 Pro" }],
          others: [],
          byProvider: [
            {
              providerId: "agy-acp",
              providerLabel: "Antigravity (ACP)",
              isCurrent: true,
              availableEfforts: ["low", "medium", "high", "xhigh"],
              supportsEffort: true,
              models: [{ id: "gemini-3-pro", label: "Gemini 3 Pro" }],
            },
          ],
        },
        customModelInput: "",
        setCustomModelInput: () => undefined,
        onSwitchModel: async () => undefined,
        permissionLevel: "L1",
        setPermissionLevel: () => undefined,
        botPermissionCeiling: 1,
        botPermissionBadgeShortLabel: "L1",
        pasteShortcutLabel: "Cmd+V",
        onCancel: async () => undefined,
        onSendOrSteer: async () => undefined,
      }),
    );

    const sidechatHtml = renderToStaticMarkup(
      createElement(InspectorSidechatPane, {
        active: true,
        hubUrl: "http://127.0.0.1:8787",
        theme: "light",
        session: sess,
        bot: makeBot(),
        node: makeNode(),
        bots: [makeBot()],
      }),
    );

    const mainTrigger =
      /<button[^>]*data-testid="composer-model-effort-trigger"[^>]*>[\s\S]*?<\/button>/.exec(
        mainHtml,
      )?.[0] ?? "";
    const scTrigger =
      /<button[^>]*data-testid="sidechat-model-picker"[^>]*>[\s\S]*?<\/button>/.exec(
        sidechatHtml,
      )?.[0] ?? "";

    // Both share the unified trigger class `.nous-model-picker-trigger`
    expect(mainTrigger).toContain("nous-model-picker-trigger");
    expect(scTrigger).toContain("nous-model-picker-trigger");

    // Both render the bespoke AGY ProviderBrandIcon (no generic lucide-cpu icon in SideChat!)
    expect(mainTrigger).toContain('data-testid="provider-brand-icon"');
    expect(mainTrigger).toContain('data-provider-brand="agy"');
    expect(scTrigger).toContain('data-testid="provider-brand-icon"');
    expect(scTrigger).toContain('data-provider-brand="agy"');
    expect(scTrigger).not.toContain("lucide-cpu");

    // Icon-only trigger: NO redundant provider text badge (`AGY`) or provider separator inside the collapsed button text,
    // while keeping `data-provider`, `aria-label`, and `title` mentioning the provider name for hover/a11y clarity
    const stripTags = (html: string) => html.replace(/<[^>]+>/g, "").trim();
    const mainTriggerText = stripTags(mainTrigger);
    const scTriggerText = stripTags(scTrigger);
    expect(mainTrigger).not.toContain('data-testid="composer-provider-badge"');
    expect(mainTrigger).not.toContain("nous-composer-provider-badge");
    expect(scTrigger).not.toContain("sidechat-model-picker-provider");
    expect(mainTriggerText).not.toContain("AGY");
    expect(scTriggerText).not.toContain("AGY");
    expect(mainTriggerText).toContain("Gemini 3 Pro");
    expect(mainTriggerText).toContain("xhigh");
    expect(scTriggerText).toContain("xhigh");
    expect(scTrigger).toContain("nous-composer-effort-label");

    expect(mainTrigger).toContain('data-provider="agy-acp"');
    expect(mainTrigger).toContain('title="AGY · Gemini 3 Pro · xhigh"');
    expect(mainTrigger).toContain('aria-label="切换 Provider、模型与推理强度 (AGY · Gemini 3 Pro · xhigh)"');
    expect(scTrigger).toContain('data-provider="agy-acp"');
    expect(scTrigger).toContain('title="AGY · ');
    expect(scTrigger).toContain('aria-label="独立切换旁聊模型 (AGY · ');

    // Both popovers still wire [Brand Icon] + Short Name into Provider Switcher Tabs
    const composerSrc = readSrc("components/conversation/ConversationComposer.tsx");
    expect(composerSrc).toContain("<ProviderBrandIcon provider={group.providerId}");
    expect(composerSrc).toContain("<span>{formatProviderShortBadge(group.providerId)}</span>");
    const sidechatSrc = readSrc("components/inspector/InspectorSidechatPane.tsx");
    expect(sidechatSrc).toContain("<ProviderBrandIcon provider={prov.id}");
    expect(sidechatSrc).toContain("<span>{formatProviderShortBadge(prov.id)}</span>");

    // Empty SideChat hides `.sidechat-action-bar` completely and places unified L0/L1 shield pill in toolbar next to model picker
    expect(sidechatHtml).not.toContain('data-testid="sidechat-action-bar"');
    expect(sidechatHtml).not.toContain("sidechat-action-bar");
    expect(sidechatHtml).not.toContain('data-testid="sidechat-can-run-switch"');
    expect(sidechatHtml).toContain('data-testid="sidechat-permission-trigger"');
    expect(sidechatHtml.indexOf('data-testid="sidechat-model-picker"')).toBeLessThan(
      sidechatHtml.indexOf('data-testid="sidechat-permission-trigger"'),
    );
  });

  it("keeps empty SideChat textarea strictly compact (36px) even when wrapped placeholder scrollHeight is ~140px", () => {
    expect(SIDECHAT_TEXTAREA_MIN_HEIGHT_PX).toBe(36);
    expect(computeSidechatTextareaHeight(138, "")).toBe(36);
    expect(computeSidechatTextareaHeight(24, "hi")).toBe(36);
    expect(computeSidechatTextareaHeight(78, "line 1\nline 2\nline 3")).toBe(78);
    expect(computeSidechatTextareaHeight(240, "very long")).toBe(SIDECHAT_TEXTAREA_MAX_HEIGHT_PX);

    // Simulate collapsed/narrow drawer mount where wrapped placeholder causes scrollHeight = 136 while value === ""
    const parentStyle = { minHeight: "" };
    const mockParent = {
      style: parentStyle,
      offsetHeight: 84,
      getBoundingClientRect: () => ({ height: 84 }),
    } as unknown as HTMLElement;
    const mockTa = {
      value: "",
      scrollHeight: 136,
      style: { height: "136px" } as CSSStyleDeclaration,
      parentElement: mockParent,
    };
    expect(syncSidechatTextareaHeight(mockTa)).toBe(36);
    expect(mockTa.style.height).toBe("36px");

    // Typing multi-line content grows smoothly and restores parent minHeight after reflow
    mockTa.value = "line 1\nline 2\nline 3";
    mockTa.scrollHeight = 82;
    expect(syncSidechatTextareaHeight(mockTa)).toBe(82);
    expect(mockTa.style.height).toBe("82px");
    expect(parentStyle.minHeight).toBe("");

    // Clearing back to empty immediately snaps back to 36px without reading wrapped placeholder scrollHeight
    mockTa.value = "";
    mockTa.scrollHeight = 132;
    expect(syncSidechatTextareaHeight(mockTa)).toBe(36);
    expect(mockTa.style.height).toBe("36px");
  });
});
