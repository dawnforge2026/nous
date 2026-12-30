import { existsSync, readdirSync, readFileSync, statSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { describe, expect, it } from "vitest";
import { ErrorBoundary } from "./components/ErrorBoundary.js";
import { resolveThemeMetaColor } from "./hooks/useThemeAndViewport.js";
import { collectLocalWebPrefs, WEB_PREFS_BRIDGE_KEYS } from "./lib/tauri-bridge.js";
import { DesktopCuaView } from "./views/DesktopCuaView.js";
import { WorkstreamSessionsTab } from "./views/workstream/WorkstreamSessionsTab.js";

const SRC_ROOT = dirname(fileURLToPath(import.meta.url));

function readSrc(...parts: string[]): string {
  return readFileSync(join(SRC_ROOT, ...parts), "utf8");
}

function listNonTestSourceFiles(dir: string): string[] {
  const out: string[] = [];
  for (const entry of readdirSync(dir)) {
    const full = join(dir, entry);
    const st = statSync(full);
    if (st.isDirectory()) {
      out.push(...listNonTestSourceFiles(full));
    } else if (
      /\.(ts|tsx|css)$/.test(entry) &&
      !/\.test\.(ts|tsx)$/.test(entry)
    ) {
      out.push(full);
    }
  }
  return out;
}

describe("Wave 0A: Web & Desktop Tauri P0 Bug, Layout, Z-Index, IME & Hot-Reload State Fixes", () => {
  it("eliminates nonexistent .radix-dialog-* classes and undefined CSS variables across all Web source files", () => {
    const sourceFiles = listNonTestSourceFiles(SRC_ROOT);
    expect(sourceFiles.length).toBeGreaterThan(20);

    for (const filePath of sourceFiles) {
      const content = readFileSync(filePath, "utf8");
      expect(content, `${filePath} must not use nonexistent .radix-dialog-*`).not.toMatch(
        /radix-dialog-(overlay|content)/,
      );
      expect(content, `${filePath} must not use undefined --border-default`).not.toContain(
        "var(--border-default",
      );
      expect(content, `${filePath} must not use undefined --border-subtle`).not.toContain(
        "var(--border-subtle",
      );
      expect(content, `${filePath} must not use undefined --shadow-color`).not.toContain(
        "var(--shadow-color",
      );
      expect(content, `${filePath} must not use undefined --shadow-lg`).not.toContain(
        "var(--shadow-lg",
      );
      expect(content, `${filePath} must not use undefined .v2-view-root`).not.toContain(
        "v2-view-root",
      );
    }

    const sidebarSrc = readSrc("components", "layout", "CockpitSidebar.tsx");
    expect(sidebarSrc).toContain('<Dialog.Overlay className="radix-overlay" />');
    expect(sidebarSrc).toContain('className="radix-content"');

    const spotlightSrc = readSrc("views", "SpotlightHudView.tsx");
    expect(spotlightSrc).toContain("var(--border-strong)");
    expect(spotlightSrc).toContain("var(--border-hairline)");

    const bulkSrc = readSrc("components", "layout", "SessionBulkActionBar.tsx");
    expect(bulkSrc).toContain('borderTop: "1px solid var(--border-hairline)"');
    expect(bulkSrc).toContain('boxShadow: "var(--shadow-md)"');

    const convCss = readSrc("styles", "conversation-v2.css");
    expect(convCss).toContain("box-shadow: var(--shadow-float);");
  });

  it("uses explicit responsive 2-column / 1-column grid in DesktopCuaView without span-2 overflow", () => {
    const cuaSrc = readSrc("views", "DesktopCuaView.tsx");
    expect(cuaSrc).not.toContain('gridColumn: "span 2"');
    expect(cuaSrc).not.toContain("repeat(auto-fit");
    expect(cuaSrc).toContain('className="v2-cua-root"');
    expect(cuaSrc).toContain('className="v2-cua-deck"');

    const viewsCss = readSrc("styles", "views-v2.css");
    expect(viewsCss).toContain(".v2-cua-deck");
    expect(viewsCss).toContain("grid-template-columns: minmax(280px, 340px) minmax(0, 1fr);");
    expect(viewsCss).toContain("@media (max-width: 960px)");

    const html = renderToStaticMarkup(
      createElement(DesktopCuaView, {
        hubUrl: "http://127.0.0.1:8787",
        nodes: [],
        initialCapabilities: null,
      }),
    );
    expect(html).toContain('class="v2-cua-root"');
    expect(html).toContain('class="v2-cua-deck"');
    expect(html).not.toContain("grid-column:span 2");
  });

  it("fixes InspectorFilesPane recent-file chip inner ellipsis span, soft active style, and zoomed image margin:auto scrolling", () => {
    const filesSrc = readSrc("components", "inspector", "InspectorFilesPane.tsx");

    // Recent files chip inside Popover: block-truncated text + soft .ui-btn-selected active primitive (zero harsh ui-btn-primary)
    const recentBlockStart = filesSrc.indexOf('data-testid="recent-preview-files"');
    expect(recentBlockStart).toBeGreaterThan(-1);
    const recentBlock = filesSrc.slice(recentBlockStart, recentBlockStart + 2600);
    expect(recentBlock).toContain('data-testid="recent-preview-file-chip"');
    expect(recentBlock).not.toContain("ui-btn-primary");
    expect(recentBlock).toContain("ui-btn-selected");
    expect(recentBlock).toContain('display: "block"');
    expect(recentBlock).toContain('textOverflow: "ellipsis"');
    expect(recentBlock).toContain('whiteSpace: "nowrap"');

    const indexCss = readSrc("styles", "index.css");
    expect(indexCss).toMatch(/\.ui-btn-selected\s*\{[^}]*background:\s*var\(--accent-soft\)[^}]*color:\s*var\(--accent-primary\)/s);

    // Zoomed image container: flex-start alignment + margin: auto on <img>
    const imgContainerStart = filesSrc.indexOf('data-testid="file-preview-image-container"');
    expect(imgContainerStart).toBeGreaterThan(-1);
    const imgContainerEnd = filesSrc.indexOf("}}", imgContainerStart);
    expect(imgContainerEnd).toBeGreaterThan(imgContainerStart);
    const imgContainerHeader = filesSrc.slice(imgContainerStart, imgContainerEnd + 2);
    expect(imgContainerHeader).toContain('alignItems: "flex-start"');
    expect(imgContainerHeader).toContain('justifyContent: "flex-start"');
    expect(imgContainerHeader).not.toContain('alignItems: "center"');
    expect(imgContainerHeader).not.toContain('justifyContent: "center"');
    const imgContainerBlock = filesSrc.slice(imgContainerStart, imgContainerStart + 2200);
    expect(imgContainerBlock).toContain('margin: "auto"');
  });

  it("enforces canonical --z-* z-index scale in ArtifactGallery, ConversationComposer, and conversation-v2.css", () => {
    const gallerySrc = readSrc("components", "conversation", "ArtifactGallery.tsx");
    expect(gallerySrc).not.toContain("zIndex: 120");
    expect(gallerySrc).toContain('zIndex: "var(--z-lightbox, 1200)"');

    const composerSrc = readSrc("components", "conversation", "ConversationComposer.tsx");
    expect(composerSrc).not.toContain("zIndex: 90");
    expect(composerSrc).not.toContain("zIndex: 91");

    const convCss = readSrc("styles", "conversation-v2.css");
    expect(convCss).toContain("z-index: var(--z-modal-overlay, 60);");
    expect(convCss).toContain("z-index: var(--z-lightbox, 1200);");
    expect(convCss).toContain("z-index: calc(var(--z-lightbox, 1200) + 1);");
  });

  it("wires useImeCompositionGuard to QueuedTurnsTray edit input and ConversationComposer custom model input", () => {
    const queueSrc = readSrc("components", "conversation", "QueuedTurnsTray.tsx");
    expect(queueSrc).toContain("useImeCompositionGuard");
    expect(queueSrc).toContain("editIme.compositionProps");
    expect(queueSrc).toContain("editIme.isImeEnterOrComposing(e)");

    const composerSrc = readSrc("components", "conversation", "ConversationComposer.tsx");
    const customInputIdx = composerSrc.indexOf('data-testid="composer-custom-model-input"');
    expect(customInputIdx).toBeGreaterThan(-1);
    const customInputSnippet = composerSrc.slice(customInputIdx, customInputIdx + 700);
    expect(customInputSnippet).toContain("customModelIme.compositionProps");
    expect(customInputSnippet).toContain("customModelIme.isImeEnterOrComposing(e)");
  });

  it("renders each logical session once in WorkstreamSessionsTab while preserving rollover folding and approval badges", () => {
    const now = Date.now();
    const html = renderToStaticMarkup(
      createElement(WorkstreamSessionsTab, {
        hubUrl: "http://127.0.0.1:8787",
        workstreamId: "ws_1",
        coordinatorBotId: "bot_1",
        isArchived: false,
        bots: [
          {
            id: "bot_1",
            name: "Dev Bot",
            slug: "dev-bot",
            defaultNodeId: "node_1",
            defaultProvider: "codex-acp",
            defaultModel: "gpt-5-codex",
            defaultEffort: "medium",
            permissionPolicy: "L1",
            homeDir: "/workspace",
          },
        ],
        nodes: [],
        projects: [],
        sessions: [
          {
            id: "sess_chain_1",
            botId: "bot_1",
            nodeId: "node_1",
            provider: "codex-acp",
            model: "gpt-5-codex",
            effort: "medium",
            generation: 1,
            title: "Wave 0A Design",
            stageTag: "方案",
            status: "idle",
            turnCount: 3,
            totalInputTokens: 800,
            totalCachedTokens: 0,
            totalOutputTokens: 400,
            createdAt: now - 120_000,
            updatedAt: now - 60_000,
            workstreamId: "ws_1",
            rolledOverTo: "sess_chain_2",
          },
          {
            id: "sess_chain_2",
            botId: "bot_1",
            nodeId: "node_1",
            parentSessionId: "sess_chain_1",
            edgeKind: "rollover",
            provider: "codex-acp",
            model: "gpt-5-codex",
            effort: "medium",
            generation: 1,
            title: "Wave 0A Implementation",
            stageTag: "开发",
            status: "running",
            turnCount: 4,
            totalInputTokens: 2000,
            totalCachedTokens: 0,
            totalOutputTokens: 1400,
            createdAt: now - 55_000,
            updatedAt: now - 5_000,
            workstreamId: "ws_1",
          },
          {
            id: "sess_solo",
            botId: "bot_1",
            nodeId: "node_1",
            provider: "codex-acp",
            model: "gpt-5-codex",
            effort: "medium",
            generation: 1,
            title: "Independent QA Pass",
            stageTag: "测试",
            status: "idle",
            turnCount: 2,
            totalInputTokens: 600,
            totalCachedTokens: 0,
            totalOutputTokens: 300,
            createdAt: now - 30_000,
            updatedAt: now - 10_000,
            workstreamId: "ws_1",
          },
        ],
        worktrees: [],
        pendingApprovals: [
          {
            approvalId: "appr_1",
            sessionId: "sess_chain_2",
            botId: "bot_1",
            nodeId: "node_1",
            sessionTitle: "Wave 0A Implementation",
            toolName: "shell",
            summary: "Run verification",
            level: "L2",
            createdAt: now - 2_000,
          },
        ],
        onOpenSession: () => {},
        onRefresh: () => {},
      }),
    );

    // Exactly 2 logical sessions total (chain folded + solo), each rendered ONCE
    const chainMatches = html.match(/data-testid="workstream-logical-session-sess_chain_1"/g) ?? [];
    const soloMatches = html.match(/data-testid="workstream-logical-session-sess_solo"/g) ?? [];
    expect(chainMatches).toHaveLength(1);
    expect(soloMatches).toHaveLength(1);
    expect(html).toContain("Wave 0A Implementation");
    expect(html).toContain("2 段");
    expect(html).toContain("待你审批 (1)");
    expect(html).toContain('data-testid="workstream-sessions-view-cards"');
    expect(html).toContain('data-testid="workstream-sessions-view-list"');
  });

  it("removes dead duplicate handleUnbindChannel, retires unused terminal files, and isolates RightInspector panes in ErrorBoundary", () => {
    const infoPaneSrc = readSrc("components", "inspector", "InspectorInfoPane.tsx");
    const unbindDecls = infoPaneSrc.match(/async function handleUnbindChannel\(/g) ?? [];
    expect(unbindDecls).toHaveLength(1);

    expect(existsSync(join(SRC_ROOT, "views", "TerminalView.tsx"))).toBe(false);
    expect(
      existsSync(join(SRC_ROOT, "components", "inspector", "InspectorTerminalPane.tsx")),
    ).toBe(false);

    const inspectorSrc = readSrc("components", "RightInspector.tsx");
    expect(inspectorSrc).toContain("key={effectiveActiveTab}");
    expect(inspectorSrc).toContain('testId="inspector-pane-error-boundary-fallback"');

    // Verify ErrorBoundary state derivation & fallback rendering isolates pane errors
    const boundary = new ErrorBoundary({
      scope: "panel",
      testId: "inspector-pane-error-boundary-fallback",
      title: "检视器面板渲染异常",
      children: createElement("div", null, "ok"),
    });
    boundary.state = ErrorBoundary.getDerivedStateFromError(new Error("Simulated inspector crash"));
    const fallbackHtml = renderToStaticMarkup(boundary.render() as React.ReactElement);
    expect(fallbackHtml).toContain('data-testid="inspector-pane-error-boundary-fallback"');
    expect(fallbackHtml).toContain("检视器面板渲染异常");
  });

  it("bridges all 14 extended non-secret localStorage keys and aligns meta theme-color with Obsidian / Warm surfaces", () => {
    const extendedKeys = [
      "nous.composer.drafts.v1",
      "nous.composer.sendShortcut",
      "nous.turn.bookmarks.v1",
      "nous.session.readState.v1",
      "nous.split.sessionId.v1",
      "nous.split.panelRatio.v1",
      "nous.ui.linkOpenPolicy",
      "nous.ui.nodeSshHostAliases",
      "nous.globalSearch.recentQueries",
      "nous.spotlight.lastBotId",
      "nous.observatory.pricingRates.v1",
      "nous.quotaPopover.selectedNodeId",
      "nous.voice.dictationLang",
      "nous:composer-busy-mode",
    ];

    for (const key of extendedKeys) {
      expect(WEB_PREFS_BRIDGE_KEYS, `${key} must be in WEB_PREFS_BRIDGE_KEYS`).toContain(key);
    }

    const store = new Map<string, string>();
    for (const [idx, key] of extendedKeys.entries()) {
      store.set(key, `v_${idx}`);
    }
    store.set("nous_hub_api_token", "secret_must_not_bridge");

    const g = globalThis as unknown as { window?: { localStorage?: Storage } };
    const prevWindow = g.window;
    g.window = {
      localStorage: {
        getItem: (k: string) => store.get(k) ?? null,
      } as unknown as Storage,
    };
    try {
      const collected = collectLocalWebPrefs();
      for (const [idx, key] of extendedKeys.entries()) {
        expect(collected[key]).toBe(`v_${idx}`);
      }
      expect(collected).not.toHaveProperty("nous_hub_api_token");
    } finally {
      if (prevWindow === undefined) {
        delete g.window;
      } else {
        g.window = prevWindow;
      }
    }

    expect(resolveThemeMetaColor("dark")).toBe("#090a0d");
    expect(resolveThemeMetaColor("light")).toBe("#f8f8fa");
  });
});
