import { readFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { describe, expect, it } from "vitest";
import type { BotSummary, NodeSummary, SessionSummary } from "./lib/api.js";
import {
  buildVscodeRemoteSshUri,
  decideLinkOpenTarget,
  getNodeSshHostAlias,
  inferIsLocalNode,
  LINK_OPEN_POLICY_STORAGE_KEY,
  loadLinkOpenPolicy,
  parseHubProxyUrlMeta,
  resolveAgentLinkUrl,
  resolveWebPreviewLoadUrl,
  saveLinkOpenPolicy,
  saveNodeSshHostAlias,
  stripProxyTicketFromUrl,
} from "./lib/link-policy.js";
import { classifyCockpitShortcut } from "./hooks/useCockpitShortcuts.js";
import { parseOpenInspectorTabDetail } from "./hooks/useAppShellEvents.js";
import { CommandPalette } from "./components/CommandPalette.js";
import { LinkAndPreviewPrefsCard } from "./components/LinkAndPreviewPrefsCard.js";
import { buildMarkdownLinkTooltip, MarkdownRenderer } from "./components/MarkdownRenderer.js";
import { RightInspector } from "./components/RightInspector.js";
import {
  InspectorFilesPane,
  resolveFileLocality,
  resolveTreeCollapsedForFileLink,
} from "./components/inspector/InspectorFilesPane.js";
import { InspectorWebPreviewPane } from "./components/inspector/InspectorWebPreviewPane.js";
import { NeedsYouDrawer } from "./components/layout/NeedsYouDrawer.js";
import { buildShortcutGroups } from "./components/ui/ShortcutCheatSheetModal.js";

const SRC_ROOT = dirname(fileURLToPath(import.meta.url));

function makeMockStorage(initial: Record<string, string> = {}) {
  const store = new Map<string, string>(Object.entries(initial));
  return {
    getItem(key: string) {
      return store.has(key) ? store.get(key)! : null;
    },
    setItem(key: string, value: string) {
      store.set(key, String(value));
    },
    removeItem(key: string) {
      store.delete(key);
    },
  };
}

function makeBot(overrides: Partial<BotSummary> = {}): BotSummary {
  return {
    id: "bot_w3c_1",
    slug: "cloud-coder",
    name: "Cloud Coder",
    defaultNodeId: "node_remote_linux",
    defaultProvider: "claude-code",
    defaultModel: "claude-sonnet-4",
    defaultEffort: "medium",
    permissionPolicy: "L1",
    homeDir: "/workspace/bots/cloud-coder",
    ...overrides,
  };
}

function makeNode(overrides: Partial<NodeSummary> = {}): NodeSummary {
  return {
    id: "node_remote_linux",
    name: "gpu-linux-01",
    platform: "linux",
    arch: "x64",
    status: "online",
    lastHeartbeat: 1_750_000_000_000,
    capabilities: {
      acpProviders: ["claude-code"],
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
    id: "sess_w3c_1",
    botId: "bot_w3c_1",
    nodeId: "node_remote_linux",
    title: "Wave 3C Cloud Session",
    provider: "claude-code",
    model: "claude-sonnet-4",
    effort: "medium",
    generation: 1,
    status: "idle",
    turnCount: 1,
    totalInputTokens: 1000,
    totalCachedTokens: 0,
    totalOutputTokens: 200,
    createdAt: 1_750_000_000_000,
    updatedAt: 1_750_000_010_000,
    ...overrides,
  };
}

describe("UI v2 Wave 3C: No Terminal UI + Cloud Links & Focus-First File Preview", () => {
  it("removes Terminal UI cleanly from RightInspector (4 tabs + Info), shortcuts, CommandPalette, ShortcutsHelp, and NeedsYouDrawer", () => {
    const bot = makeBot();
    const node = makeNode();
    const session = makeSession();

    const html = renderToStaticMarkup(
      createElement(RightInspector, {
        hubUrl: "http://127.0.0.1:8787",
        theme: "light",
        tab: "diff",
        onChangeTab: () => undefined,
        maximized: false,
        onToggleMaximize: () => undefined,
        onClose: () => undefined,
        session,
        bot,
        node,
        nodes: [node],
        bots: [bot],
        childSessions: [],
        activeChildSessionId: null,
        onSelectChildSession: () => undefined,
        onPromoteChildToMain: () => undefined,
        onEditBotKnowledge: () => undefined,
        onRefresh: () => undefined,
      }),
    );

    // Exactly 5 fixed primary tabs + more menu trigger; zero terminal tab
    expect(html).toContain('data-testid="inspector-tab-files"');
    expect(html).toContain('data-testid="inspector-tab-web"');
    expect(html).toContain('data-testid="inspector-tab-diff"');
    expect(html).toContain('data-testid="inspector-tab-sidechat"');
    expect(html).toContain('data-testid="inspector-tab-deliverables"');
    expect(html).toContain('data-testid="inspector-more-tabs-trigger"');
    expect(html).not.toContain('data-testid="inspector-tab-terminal"');
    expect(html).not.toContain(">终端<");

    // Legacy tab="terminal" falls back cleanly to Info without crashing
    const legacyHtml = renderToStaticMarkup(
      createElement(RightInspector, {
        hubUrl: "http://127.0.0.1:8787",
        theme: "light",
        tab: "terminal",
        onChangeTab: () => undefined,
        maximized: false,
        onToggleMaximize: () => undefined,
        onClose: () => undefined,
        session,
        bot,
        node,
        nodes: [node],
        bots: [bot],
        childSessions: [],
        activeChildSessionId: null,
        onSelectChildSession: () => undefined,
        onPromoteChildToMain: () => undefined,
        onEditBotKnowledge: () => undefined,
        onRefresh: () => undefined,
      }),
    );
    expect(legacyHtml).toContain('data-testid="inspector-more-tabs-trigger" data-active="true"');
    expect(legacyHtml).toContain('data-testid="inspector-session-context-card"');
    expect(legacyHtml).not.toContain('data-testid="inspector-tab-terminal"');

    // Cmd/Ctrl+J no longer maps to open_terminal; legacy nous:open-inspector-tab "terminal" is a no-op
    expect(
      classifyCockpitShortcut(
        { key: "j", metaKey: true },
        { inspectorOpen: false, hasModalOpen: false, isEditable: false, isTauri: false, isMac: true },
      ),
    ).toBeNull();
    expect(parseOpenInspectorTabDetail("terminal")).toBeNull();
    expect(parseOpenInspectorTabDetail({ tab: "terminal", toggle: true })).toBeNull();

    // ShortcutsHelp has zero terminal entries
    const allShortcutLabels = buildShortcutGroups(true).flatMap((g) => g.items.map((i) => i.label));
    expect(allShortcutLabels.some((l) => l.includes("终端"))).toBe(false);

    // CommandPalette has zero terminal entries
    const paletteHtml = renderToStaticMarkup(
      createElement(CommandPalette, {
        open: true,
        onOpenChange: () => undefined,
        hubUrl: "http://127.0.0.1:8787",
        bots: [bot],
        projects: [],
        sessions: [session],
        workstreams: [],
        theme: "light",
        inboxCount: 0,
        onSelectSession: () => undefined,
        onSelectBot: () => undefined,
        onSelectProject: () => undefined,
        onNavigate: () => undefined,
        onToggleTheme: () => undefined,
      }),
    );
    expect(paletteHtml).not.toContain("打开交互终端");

    // NeedsYouDrawer never surfaces dead "跳入终端" jump button even when onOpenTerminal prop is provided
    const drawerHtml = renderToStaticMarkup(
      createElement(NeedsYouDrawer, {
        open: true,
        onClose: () => undefined,
        onExpandFullView: () => undefined,
        hubUrl: "http://127.0.0.1:8787",
        bots: [bot],
        nodes: [node],
        onOpenSession: () => undefined,
        onOpenTerminal: () => undefined,
        inbox: {
          generatedAt: 1_750_000_000_000,
          totalCount: 1,
          pendingApprovals: [],
          pendingDecisions: [],
          pendingTakeovers: [],
          pendingDrafts: [],
          offlineNodes: [],
          failedJobs: [],
          pendingTerminalAttention: [
            {
              id: "ta_1",
              nodeId: node.id,
              nodeName: node.name,
              terminalName: "term-1",
              terminalAddress: "term-1",
              state: "waiting_input",
              fingerprint: "fp_1",
              status: "open",
              firstSeenAt: 1_750_000_000_000,
              lastSeenAt: 1_750_000_000_000,
            },
          ],
        },
      }),
    );
    expect(drawerHtml).not.toContain("跳入终端");
  });

  it("defaults link-policy to system_browser, resolves remote-node localhost URLs to Hub proxy, and manages SSH host aliases", () => {
    const storage = makeMockStorage();
    expect(loadLinkOpenPolicy(storage)).toBe("system_browser");

    // Default policy routes ALL URLs to system_browser
    expect(decideLinkOpenTarget("https://docs.example.com", "system_browser")).toBe("system_browser");
    expect(decideLinkOpenTarget("http://localhost:5173/app", "system_browser")).toBe("system_browser");

    // Switching to builtin_for_dev_preview routes localhost/proxied dev URLs to builtin_preview and keeps external in system_browser
    saveLinkOpenPolicy("builtin_for_dev_preview", storage, { dispatch: false });
    expect(storage.getItem(LINK_OPEN_POLICY_STORAGE_KEY)).toBe("builtin_for_dev_preview");
    expect(loadLinkOpenPolicy(storage)).toBe("builtin_for_dev_preview");
    expect(decideLinkOpenTarget("http://localhost:5173/app", "builtin_for_dev_preview")).toBe("builtin_preview");
    expect(decideLinkOpenTarget("https://docs.example.com", "builtin_for_dev_preview")).toBe("system_browser");

    // Remote-node localhost URL rewrites to Hub proxy URL (with optional ticket)
    const remoteResolved = resolveAgentLinkUrl("http://localhost:5173/dashboard?tab=1#top", {
      hubUrl: "https://hub.example.com",
      activeNodeId: "node_remote_linux",
      activeNodeName: "gpu-linux-01",
      isLocalNode: false,
      proxyTicket: "tkt_abc",
    });
    expect(remoteResolved.isRemoteProxied).toBe(true);
    expect(remoteResolved.proxyPort).toBe(5173);
    expect(remoteResolved.targetUrl).toBe(
      "https://hub.example.com/api/v1/nodes/node_remote_linux/proxy/5173/dashboard?tab=1&__nous_proxy_ticket=tkt_abc#top",
    );

    const parsedMeta = parseHubProxyUrlMeta(remoteResolved.targetUrl);
    expect(parsedMeta).toEqual({
      nodeId: "node_remote_linux",
      port: 5173,
      subPath: "/dashboard",
      hasTicket: true,
    });

    // Local-node localhost URL stays direct
    const localResolved = resolveAgentLinkUrl("http://127.0.0.1:3000/test", {
      hubUrl: "http://127.0.0.1:8787",
      activeNodeId: "node_local",
      isLocalNode: true,
    });
    expect(localResolved.isRemoteProxied).toBe(false);
    expect(localResolved.targetUrl).toBe("http://127.0.0.1:3000/test");

    // Privileged port (<1024) is NOT rewritten to proxy
    const privResolved = resolveAgentLinkUrl("http://localhost:80/", {
      hubUrl: "https://hub.example.com",
      activeNodeId: "node_remote_linux",
      isLocalNode: false,
    });
    expect(privResolved.isRemoteProxied).toBe(false);

    // Local vs remote node inference
    expect(
      inferIsLocalNode(makeNode({ id: "mac-local", name: "My-MacBook", platform: "darwin" }), {
        desktopInfo: { platform: "macos", hostname: "my-macbook.local" },
      }),
    ).toBe(true);
    expect(
      inferIsLocalNode(makeNode({ id: "node_remote_linux", name: "gpu-linux-01", platform: "linux" }), {
        desktopInfo: { platform: "macos", hostname: "my-macbook.local" },
      }),
    ).toBe(false);

    // Per-node SSH Host alias persistence + VS Code Remote-SSH URI builder
    saveNodeSshHostAlias("node_remote_linux", "dev-gpu-01", storage, { dispatch: false });
    expect(getNodeSshHostAlias("node_remote_linux", storage)).toBe("dev-gpu-01");
    expect(buildVscodeRemoteSshUri("dev-gpu-01", "/workspace/app/src/main.ts", 42)).toBe(
      "vscode://vscode-remote/ssh-remote+dev-gpu-01/workspace/app/src/main.ts:42",
    );

    // Settings card renders policy options and SSH host alias controls
    const prefsHtml = renderToStaticMarkup(
      createElement(LinkAndPreviewPrefsCard, { nodes: [makeNode()] }),
    );
    expect(prefsHtml).toContain('data-testid="link-and-preview-prefs-card"');
    expect(prefsHtml).toContain('data-testid="link-policy-system-browser"');
    expect(prefsHtml).toContain('data-testid="link-policy-builtin-dev-preview"');
    expect(prefsHtml).toContain('data-testid="node-ssh-alias-row-node_remote_linux"');
  });

  it("renders clean Markdown links in prose and tables without jumping hover pills or Alt+Click inversion, and resolves remote dev links", () => {
    const md = [
      "查看 [远端开发服](http://localhost:5173/app) 和 [文档](https://docs.example.com/guide)。",
      "",
      "| 服务 | 地址 |",
      "| --- | --- |",
      "| API | [http://127.0.0.1:4000/health](http://127.0.0.1:4000/health) |",
    ].join("\n");

    const remoteCtx = {
      hubUrl: "https://hub.example.com",
      activeNodeId: "node_remote_linux",
      activeNodeName: "gpu-linux-01",
      isLocalNode: false,
    };

    const html = renderToStaticMarkup(
      createElement(MarkdownRenderer, {
        content: md,
        eventId: "evt_w3c_links",
        onWebPreviewClick: () => undefined,
        linkContext: remoteCtx,
        linkOpenPolicy: "system_browser",
      }),
    );

    // Zero jumping hover pills or Alt+Click inversion copy
    expect(html).not.toContain("nous-md-link-hover-pill");
    expect(html).not.toContain('data-testid="md-open-external-btn"');
    expect(html).not.toContain('data-testid="md-web-preview-btn"');
    expect(html).not.toContain("Alt+点击");

    // Remote localhost URLs in both prose and table resolve cleanly to Hub proxy hrefs
    expect(html).toContain(
      'href="https://hub.example.com/api/v1/nodes/node_remote_linux/proxy/5173/app"',
    );
    expect(html).toContain(
      'href="https://hub.example.com/api/v1/nodes/node_remote_linux/proxy/4000/health"',
    );
    expect(html).toContain('data-remote-proxy="true"');
    expect(html).toContain("通过 Hub 代理在浏览器打开远端服务 (gpu-linux-01:5173)");
    expect(html).toContain("在系统浏览器打开 (https://docs.example.com/guide)");

    expect(
      buildMarkdownLinkTooltip("http://localhost:5173/app", remoteCtx, "builtin_for_dev_preview"),
    ).toContain("通过 Hub 代理在右侧内置预览打开远端服务 (gpu-linux-01:5173)");

    // Context menu offers system browser, builtin preview, and copy link
    const mdSrc = readFileSync(join(SRC_ROOT, "components", "MarkdownRenderer.tsx"), "utf8");
    expect(mdSrc).toContain('data-testid="md-link-context-menu"');
    expect(mdSrc).toContain("在系统浏览器打开");
    expect(mdSrc).toContain("在右侧内置预览打开");
    expect(mdSrc).toContain("复制链接");
    expect(mdSrc).not.toContain("e.altKey");
  });

  it("supports inline remote proxy badge in InspectorWebPreviewPane and streamlined 40px focus-first preview in InspectorFilesPane", () => {
    const webPreviewSrc = readFileSync(
      join(SRC_ROOT, "components", "inspector", "InspectorWebPreviewPane.tsx"),
      "utf8",
    );
    expect(webPreviewSrc).toContain('data-testid="web-preview-remote-proxy-badge"');
    expect(webPreviewSrc).toContain("已通过 Hub 代理连接远端节点");
    expect(webPreviewSrc).toContain('data-testid="web-preview-open-external-btn"');
    expect(webPreviewSrc).toContain('data-testid="web-preview-viewport-switcher"');
    expect(webPreviewSrc).not.toContain('data-testid="web-preview-remote-proxy-banner"');

    const previewPaneHtml = renderToStaticMarkup(
      createElement(InspectorWebPreviewPane, {
        active: true,
        requestedUrl: null,
        onConsumedRequestedUrl: () => undefined,
        hubUrl: "https://hub.example.com",
        node: makeNode(),
        nodes: [makeNode()],
        isLocalNode: false,
      }),
    );
    expect(previewPaneHtml).toContain('data-testid="inspector-web-preview-pane"');
    expect(previewPaneHtml).toContain('data-testid="web-preview-viewport-switcher"');

    // Focus-first file link defaults to collapsed directory tree
    expect(resolveTreeCollapsedForFileLink(true)).toBe(true);
    expect(resolveTreeCollapsedForFileLink(false)).toBe(false);

    // Explicit file locality badges
    expect(resolveFileLocality({ node: makeNode(), isLocalNode: true })).toEqual({
      isLocal: true,
      badgeLabel: "本机",
      nodeName: "gpu-linux-01",
    });
    expect(resolveFileLocality({ node: makeNode(), isLocalNode: false })).toEqual({
      isLocal: false,
      badgeLabel: "远端 · gpu-linux-01",
      nodeName: "gpu-linux-01",
    });

    // Source invariants for InspectorFilesPane focus-first, single 40px header, floating image pill & remote open actions
    const filesPaneSrc = readFileSync(
      join(SRC_ROOT, "components", "inspector", "InspectorFilesPane.tsx"),
      "utf8",
    );
    expect(filesPaneSrc).toContain("setTreeCollapsed(resolveTreeCollapsedForFileLink(true))");
    expect(filesPaneSrc).toContain('data-testid="files-toggle-tree-btn"');
    expect(filesPaneSrc).toContain('data-testid="files-recent-popover-trigger"');
    expect(filesPaneSrc).toContain('data-testid="file-image-floating-toolbar"');
    expect(filesPaneSrc).not.toContain('data-testid="files-toggle-maximize-btn"');
    expect(filesPaneSrc).toContain('data-testid="file-locality-badge"');
    expect(filesPaneSrc).toContain('data-testid="file-open-vscode-remote-ssh"');
    expect(filesPaneSrc).toContain("在 VS Code Remote-SSH 中打开");
    expect(filesPaneSrc).toContain('data-testid="file-download-readonly-temp-copy"');
    expect(filesPaneSrc).toContain("下载临时只读副本到本地打开");
    expect(filesPaneSrc).toContain("仅本地只读快照，修改不会同步回远端节点");

    // Renders single 40px header with tree toggle and recent-files popover (no duplicate maximize button)
    const filesHtml = renderToStaticMarkup(
      createElement(InspectorFilesPane, {
        hubUrl: "https://hub.example.com",
        sessionId: "sess_w3c_1",
        nodeId: "node_remote_linux",
        node: makeNode(),
        isLocalNode: false,
        cwd: "/workspace/repo",
        maximized: false,
        onToggleMaximize: () => undefined,
        active: true,
        requestedFilePath: "README.md",
        onConsumedRequestedFilePath: () => undefined,
      }),
    );
    expect(filesHtml).toContain('data-testid="file-preview-header"');
    expect(filesHtml).toContain('data-testid="files-recent-popover-trigger"');
    expect(filesHtml).not.toContain('data-testid="files-toggle-maximize-btn"');
  });

  it("prevents double-proxy wrapping on local Hub, mints proxy tickets for embedded WebPreview, detects Linux x86_64 browsers, and prevents 1280x800 header clipping", async () => {
    // 1. [P0] resolveAgentLinkUrl MUST NOT double-wrap an already-proxied local Hub URL
    const alreadyProxied = "http://127.0.0.1:34437/api/v1/nodes/node-remote-mac/proxy/34419/app?x=1#sec";
    const idempotent = resolveAgentLinkUrl(alreadyProxied, {
      hubUrl: "http://127.0.0.1:34437",
      activeNodeId: "node-remote-mac",
      activeNodeName: "Remote-Mac-Studio",
      isLocalNode: false,
    });
    expect(idempotent.isRemoteProxied).toBe(true);
    expect(idempotent.proxyPort).toBe(34419);
    expect(idempotent.proxyNodeId).toBe("node-remote-mac");
    expect(idempotent.proxyNodeName).toBe("Remote-Mac-Studio");
    expect(idempotent.targetUrl).toBe(alreadyProxied);

    // 2. [P1] resolveWebPreviewLoadUrl attaches scoped proxy ticket for Hub proxy URLs and leaves external URLs clean
    const ticketed = await resolveWebPreviewLoadUrl(
      alreadyProxied,
      "http://127.0.0.1:34437",
      async (_hubUrl, nodeId, port) => {
        expect(nodeId).toBe("node-remote-mac");
        expect(port).toBe(34419);
        return { ticket: "v1.signed.ticket", expiresAt: Date.now() + 60_000 };
      },
    );
    expect(ticketed).toBe(
      "http://127.0.0.1:34437/api/v1/nodes/node-remote-mac/proxy/34419/app?x=1&__nous_proxy_ticket=v1.signed.ticket#sec",
    );
    expect(stripProxyTicketFromUrl(ticketed)).toBe(alreadyProxied);
    expect(
      await resolveWebPreviewLoadUrl("https://docs.example.com/guide", "http://127.0.0.1:34437"),
    ).toBe("https://docs.example.com/guide");

    const webPreviewSrc = readFileSync(
      join(SRC_ROOT, "components", "inspector", "InspectorWebPreviewPane.tsx"),
      "utf8",
    );
    expect(webPreviewSrc).toContain("resolveWebPreviewLoadUrl(activeUrl, hubUrl)");
    expect(webPreviewSrc).toContain("stripProxyTicketFromUrl");

    // 3. [P1] Linux browser navigator.platform ("Linux x86_64") detects remote macOS/Windows nodes accurately
    expect(
      inferIsLocalNode(makeNode({ id: "node-remote-mac", name: "Mac-Studio", platform: "darwin" }), {
        hubUrl: "http://127.0.0.1:8787",
        browserPlatform: "Linux x86_64",
      }),
    ).toBe(false);
    expect(
      inferIsLocalNode(makeNode({ id: "node-remote-win", name: "Win-Dev", platform: "win32" }), {
        hubUrl: "http://127.0.0.1:8787",
        browserPlatform: "Linux x86_64",
      }),
    ).toBe(false);
    expect(
      inferIsLocalNode(makeNode({ id: "node-local-linux", name: "Ubuntu-Box", platform: "linux" }), {
        hubUrl: "http://127.0.0.1:8787",
        browserPlatform: "Linux x86_64",
      }),
    ).toBe(true);

    // 4. [P2] Craft 3.0 InspectorFilesPane keeps a single 40px non-wrapping header row (no multi-row chrome bloat)
    const filesPaneSrc = readFileSync(
      join(SRC_ROOT, "components", "inspector", "InspectorFilesPane.tsx"),
      "utf8",
    ).replace(/\r\n/g, "\n");
    const headerBlockMatch = /data-testid="file-preview-header"[\s\S]{0,800}?\}\}\s*>/.exec(
      filesPaneSrc,
    );
    expect(headerBlockMatch?.[0]).toContain('height: "var(--inspector-subbar-height, 40px)"');
    expect(headerBlockMatch?.[0]).toContain('flexWrap: "nowrap"');
    const actionsBlockMatch = /data-testid="file-preview-header-actions"[\s\S]{0,500}?\}\}\s*>/.exec(
      filesPaneSrc,
    );
    expect(actionsBlockMatch?.[0]).toContain('maxWidth: "100%"');
    expect(actionsBlockMatch?.[0]).toContain('flexWrap: "nowrap"');
  });
});
