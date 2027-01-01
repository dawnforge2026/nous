import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { createRequire } from "node:module";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { afterEach, describe, expect, it } from "vitest";
import { ConversationComposer } from "./components/conversation/ConversationComposer.js";
import {
  MobileBottomNav,
  MobileMoreSheet,
  MobileUnifiedHeader,
  resolveActiveMobileTab,
  resolveMobileHeaderMeta,
} from "./components/layout/MobileNavigation.js";
import {
  installGlobalPinchZoomGuard,
  resolveThemeMetaColor,
  shouldAllowNativeTouchPinchZoom,
} from "./hooks/useThemeAndViewport.js";
import type { BotSummary, SessionSummary } from "./lib/api.js";
import {
  clearSessionComposerDraft,
  hasAnyComposerDraft,
  resetComposerDraftStoreForTests,
  setSessionComposerDraft,
} from "./lib/composer-drafts.js";
import { liveStreamStore } from "./lib/live-stream-store.js";
import { shouldRegisterServiceWorker } from "./lib/pwa-sw.js";

const SRC_ROOT = dirname(fileURLToPath(import.meta.url));
const WEB_ROOT = resolve(SRC_ROOT, "..");
const REPO_ROOT = resolve(WEB_ROOT, "..", "..");
const BUDGET_SCRIPT_PATH = resolve(REPO_ROOT, "scripts", "check-web-bundle-budget.mjs");

const cleanups: Array<() => void> = [];

afterEach(() => {
  resetComposerDraftStoreForTests({ clearStorage: true });
  for (const fn of cleanups.splice(0).reverse()) {
    try {
      fn();
    } catch {
      // ignore cleanup errors
    }
  }
});

interface BundleBudgetReport {
  ok: boolean;
  totalRawBytes: number;
  totalGzipBytes: number;
  maxCriticalGzipBytes: number;
  forbiddenHits: Array<{ kind: string; ref: string; chunkName: string }>;
  missingAssets: string[];
  errors: string[];
  assets: Array<{ kind: string; ref: string; rawBytes: number; gzipBytes: number }>;
}

interface BundleBudgetModule {
  DEFAULT_MAX_CRITICAL_GZIP_BYTES: number;
  DEFAULT_FORBIDDEN_EAGER_CHUNKS: readonly string[];
  analyzeWebBundleBudget: (opts?: {
    distDir?: string;
    maxCriticalGzipBytes?: number;
    forbiddenEagerChunks?: readonly string[];
  }) => BundleBudgetReport;
}

function readPngDimensions(filePath: string): { width: number; height: number; validSignature: boolean } {
  const buf = readFileSync(filePath);
  const validSignature =
    buf.length >= 24 &&
    buf[0] === 0x89 &&
    buf[1] === 0x50 &&
    buf[2] === 0x4e &&
    buf[3] === 0x47 &&
    buf[4] === 0x0d &&
    buf[5] === 0x0a &&
    buf[6] === 0x1a &&
    buf[7] === 0x0a;
  return {
    validSignature,
    width: buf.readUInt32BE(16),
    height: buf.readUInt32BE(20),
  };
}

const SAMPLE_BOT: BotSummary = {
  id: "bot_mobile_1",
  slug: "mobile-bot",
  name: "Nous Assistant",
  defaultNodeId: "node_1",
  defaultProvider: "codex-acp",
  defaultModel: "gpt-5.4",
  defaultEffort: "medium",
  permissionPolicy: "L1",
  homeDir: "/workspace",
};

const SAMPLE_SESSION: SessionSummary = {
  id: "sess_mobile_1",
  botId: "bot_mobile_1",
  nodeId: "node_1",
  title: "Mobile PWA Session",
  provider: "codex-acp",
  model: "gpt-5.4",
  effort: "medium",
  generation: 1,
  status: "idle",
  turnCount: 1,
  stepCount: 1,
  totalInputTokens: 200,
  totalCachedTokens: 0,
  totalOutputTokens: 80,
  createdAt: 1_750_000_000_000,
  updatedAt: 1_750_000_010_000,
};

describe("Wave 4 · Mobile Web / PWA Overhaul (4A) & CI Regression Gates (4B)", () => {
  it("1. validates index.html viewport, Craft 3.0 Light/Dark theme-color, apple-touch-icon, manifest PNGs, and safe SW bypass rules", () => {
    const indexHtml = readFileSync(join(WEB_ROOT, "index.html"), "utf8").replace(/\r\n/g, "\n");
    expect(indexHtml).toContain("viewport-fit=cover");
    expect(indexHtml).toContain("interactive-widget=resizes-content");
    expect(indexHtml).toContain('name="theme-color" media="(prefers-color-scheme: light)" content="#f8f8fa"');
    expect(indexHtml).toContain('name="theme-color" media="(prefers-color-scheme: dark)" content="#090a0d"');
    expect(indexHtml).toContain('name="apple-mobile-web-app-capable" content="yes"');
    expect(indexHtml).toContain('name="apple-mobile-web-app-status-bar-style"');
    expect(indexHtml).toContain('rel="apple-touch-icon" sizes="180x180" href="/apple-touch-icon.png"');

    expect(resolveThemeMetaColor("light")).toBe("#f8f8fa");
    expect(resolveThemeMetaColor("dark")).toBe("#090a0d");

    // Verify real crisp PNG assets exist with exact dimensions
    const icon192 = readPngDimensions(join(WEB_ROOT, "public", "icon-192.png"));
    const icon512 = readPngDimensions(join(WEB_ROOT, "public", "icon-512.png"));
    const appleTouch = readPngDimensions(join(WEB_ROOT, "public", "apple-touch-icon.png"));
    expect(icon192).toEqual({ validSignature: true, width: 192, height: 192 });
    expect(icon512).toEqual({ validSignature: true, width: 512, height: 512 });
    expect(appleTouch).toEqual({ validSignature: true, width: 180, height: 180 });

    // Verify manifest.webmanifest aligns with Craft 3.0 palette and registers PNG icons
    const manifest = JSON.parse(
      readFileSync(join(WEB_ROOT, "public", "manifest.webmanifest"), "utf8"),
    ) as {
      background_color: string;
      theme_color: string;
      display: string;
      icons: Array<{ src: string; sizes: string; type: string }>;
    };
    expect(manifest.display).toBe("standalone");
    expect(manifest.background_color).toBe("#f8f8fa");
    expect(manifest.theme_color).toBe("#090a0d");
    expect(manifest.icons.some((i) => i.src === "/icon-192.png" && i.sizes === "192x192" && i.type === "image/png")).toBe(true);
    expect(manifest.icons.some((i) => i.src === "/icon-512.png" && i.sizes === "512x512" && i.type === "image/png")).toBe(true);
    expect(manifest.icons.some((i) => i.src === "/apple-touch-icon.png" && i.sizes === "180x180" && i.type === "image/png")).toBe(true);

    // Verify Service Worker strict bypass for /api/*, /ws/*, non-GET + network-first HTML + cache-first /assets/*
    const swSrc = readFileSync(join(WEB_ROOT, "public", "sw.js"), "utf8").replace(/\r\n/g, "\n");
    expect(swSrc).toContain('request.method !== "GET"');
    expect(swSrc).toContain('pathname.startsWith("/api/")');
    expect(swSrc).toContain('pathname.startsWith("/ws/")');
    expect(swSrc).toContain('request.mode === "navigate"');
    expect(swSrc).toContain('fetch(request, { cache: "no-cache" })');
    expect(swSrc).toContain('url.pathname.startsWith("/assets/")');

    // Verify SW registration strictly skips Tauri desktop and dev server
    expect(shouldRegisterServiceWorker({ isProd: true, isTauri: false, protocol: "https:", hasServiceWorker: true })).toBe(true);
    expect(shouldRegisterServiceWorker({ isProd: true, isTauri: false, protocol: "http:", hasServiceWorker: true })).toBe(true);
    expect(shouldRegisterServiceWorker({ isProd: true, isTauri: true, protocol: "https:", hasServiceWorker: true })).toBe(false);
    expect(shouldRegisterServiceWorker({ isProd: false, isTauri: false, protocol: "http:", hasServiceWorker: true })).toBe(false);
    expect(shouldRegisterServiceWorker({ isProd: true, isTauri: false, protocol: "tauri:", hasServiceWorker: true })).toBe(false);
  });

  it("2. verifies check-web-bundle-budget.mjs pass/fail behavior, package script, and single-line CI workflow wiring", async () => {
    // Load via Node's native createRequire (Node >= 22.12 supports require(esm) natively)
    // to bypass Vitest's SSR dynamic-import transform, which fails on Windows file:/// URLs
    // pointing to scripts with a `#!/usr/bin/env node` shebang.
    const nodeRequire = createRequire(import.meta.url);
    const budgetMod = nodeRequire(BUDGET_SCRIPT_PATH) as BundleBudgetModule;
    expect(budgetMod.DEFAULT_MAX_CRITICAL_GZIP_BYTES).toBe(320 * 1024);
    expect(budgetMod.DEFAULT_FORBIDDEN_EAGER_CHUNKS).toEqual([
      "vendor-markdown",
      "vendor-codemirror",
      "vendor-diff",
    ]);

    // (a) Realistic passing synthetic dist
    const okDir = mkdtempSync(join(tmpdir(), "nous-budget-ok-"));
    cleanups.push(() => rmSync(okDir, { recursive: true, force: true }));
    mkdirSync(join(okDir, "assets"), { recursive: true });
    writeFileSync(join(okDir, "assets", "index-abc.js"), "console.log('nous');".repeat(200));
    writeFileSync(join(okDir, "assets", "vendor-react-123.js"), "export const React = {};".repeat(100));
    writeFileSync(join(okDir, "assets", "index-abc.css"), "body{margin:0;}".repeat(100));
    writeFileSync(
      join(okDir, "index.html"),
      [
        "<!doctype html><html><head>",
        '<script type="module" crossorigin src="/assets/index-abc.js"></script>',
        '<link rel="modulepreload" crossorigin href="/assets/vendor-react-123.js">',
        '<link rel="stylesheet" crossorigin href="/assets/index-abc.css">',
        "</head><body></body></html>",
      ].join("\n"),
    );
    const okReport = budgetMod.analyzeWebBundleBudget({ distDir: okDir });
    expect(okReport.ok).toBe(true);
    expect(okReport.assets).toHaveLength(3);
    expect(okReport.totalGzipBytes).toBeGreaterThan(0);
    expect(okReport.totalGzipBytes).toBeLessThanOrEqual(320 * 1024);

    // (b) Failing oversized dist (> 320 KB gzip using incompressible pseudo-random bytes)
    const bigDir = mkdtempSync(join(tmpdir(), "nous-budget-big-"));
    cleanups.push(() => rmSync(bigDir, { recursive: true, force: true }));
    mkdirSync(join(bigDir, "assets"), { recursive: true });
    const noisy = Buffer.alloc(360 * 1024);
    let seed = 0x12345678;
    for (let i = 0; i < noisy.length; i++) {
      seed = (Math.imul(seed, 1664525) + 1013904223) >>> 0;
      noisy[i] = (seed >>> 24) & 0xff;
    }
    writeFileSync(join(bigDir, "assets", "index-huge.js"), noisy);
    writeFileSync(
      join(bigDir, "index.html"),
      '<!doctype html><html><head><script type="module" src="/assets/index-huge.js"></script></head></html>',
    );
    const bigReport = budgetMod.analyzeWebBundleBudget({ distDir: bigDir });
    expect(bigReport.ok).toBe(false);
    expect(bigReport.totalGzipBytes).toBeGreaterThan(320 * 1024);
    expect(bigReport.errors.some((e) => e.includes("exceeds budget"))).toBe(true);

    // (c) Failing dist with eager vendor-markdown / vendor-codemirror / vendor-diff reference
    const eagerDir = mkdtempSync(join(tmpdir(), "nous-budget-eager-"));
    cleanups.push(() => rmSync(eagerDir, { recursive: true, force: true }));
    mkdirSync(join(eagerDir, "assets"), { recursive: true });
    writeFileSync(join(eagerDir, "assets", "index-ok.js"), "console.log(1);");
    writeFileSync(join(eagerDir, "assets", "vendor-markdown-deadbeef.js"), "export default 1;");
    writeFileSync(join(eagerDir, "assets", "vendor-diff-deadbeef.js"), "export default 2;");
    writeFileSync(
      join(eagerDir, "index.html"),
      [
        "<!doctype html><html><head>",
        '<script type="module" src="/assets/index-ok.js"></script>',
        '<script type="module" src="/assets/vendor-markdown-deadbeef.js"></script>',
        '<link rel="modulepreload" href="/assets/vendor-diff-deadbeef.js">',
        "</head></html>",
      ].join("\n"),
    );
    const eagerReport = budgetMod.analyzeWebBundleBudget({ distDir: eagerDir });
    expect(eagerReport.ok).toBe(false);
    expect(eagerReport.forbiddenHits.map((h) => h.chunkName).sort()).toEqual([
      "vendor-diff",
      "vendor-markdown",
    ]);

    // (d) Verify real apps/web/dist passes budget gate when built
    const realDist = join(WEB_ROOT, "dist");
    if (existsSync(join(realDist, "index.html"))) {
      const realReport = budgetMod.analyzeWebBundleBudget({ distDir: realDist });
      expect(realReport.ok, realReport.errors.join("; ")).toBe(true);
      expect(realReport.forbiddenHits).toEqual([]);
      expect(realReport.totalGzipBytes).toBeLessThanOrEqual(320 * 1024);
    }

    // (e) Verify package.json script & CI YAML single-line step
    const webPkg = JSON.parse(readFileSync(join(WEB_ROOT, "package.json"), "utf8")) as {
      scripts: Record<string, string>;
    };
    expect(webPkg.scripts["check:budget"]).toBe("node ../../scripts/check-web-bundle-budget.mjs");

    const ciYml = readFileSync(join(REPO_ROOT, ".github", "workflows", "ci.yml"), "utf8").replace(
      /\r\n/g,
      "\n",
    );
    expect(ciYml).toContain("run: node scripts/check-web-bundle-budget.mjs");
  });

  it("3. renders MobileUnifiedHeader, 4-tab MobileBottomNav, MobileMoreSheet, and verifies mobile PWA CSS rules", () => {
    const headerHtml = renderToStaticMarkup(
      createElement(MobileUnifiedHeader, {
        route: { kind: "session", sessionId: SAMPLE_SESSION.id },
        activeSession: SAMPLE_SESSION,
        activeWorkstream: null,
        activeBot: SAMPLE_BOT,
        activeProject: null,
        resolvedTheme: "light",
        wsConnected: true,
        inspectorOpen: false,
        onOpenDrawer: () => {},
        onNavigateBack: () => {},
        onOpenSearch: () => {},
        onToggleInspector: () => {},
        onCreateWorkstream: () => {},
        onToggleTheme: () => {},
      }),
    );
    expect(headerHtml).toContain('data-testid="mobile-unified-header"');
    expect(headerHtml).toContain("Mobile PWA Session");
    expect(headerHtml).toContain('data-testid="mobile-header-menu-btn"');
    expect(headerHtml).toContain('data-testid="mobile-header-inspector-btn"');

    const navHtml = renderToStaticMarkup(
      createElement(MobileBottomNav, {
        route: { kind: "inbox" },
        inboxBadgeCount: 105,
        workstreamAttentionCount: 2,
        moreSheetOpen: false,
        keyboardOpen: false,
        onSelectChats: () => {},
        onSelectInbox: () => {},
        onSelectWorkstreams: () => {},
        onToggleMore: () => {},
      }),
    );
    expect(navHtml).toContain('data-testid="mobile-bottom-nav"');
    expect(navHtml).toContain('data-testid="mobile-tab-chats"');
    expect(navHtml).toContain('data-testid="mobile-tab-inbox"');
    expect(navHtml).toContain('data-testid="mobile-tab-workstreams"');
    expect(navHtml).toContain('data-testid="mobile-tab-more"');
    expect(navHtml).toContain("99+");
    expect(navHtml).toContain('data-keyboard-open="false"');

    expect(resolveActiveMobileTab({ kind: "session", sessionId: "s1" }, false)).toBe("chats");
    expect(resolveActiveMobileTab({ kind: "inbox" }, false)).toBe("inbox");
    expect(resolveActiveMobileTab({ kind: "workstreams" }, false)).toBe("workstreams");
    expect(resolveActiveMobileTab({ kind: "settings" }, false)).toBe("more");
    expect(resolveActiveMobileTab({ kind: "session", sessionId: "s1" }, true)).toBe("more");

    expect(
      resolveMobileHeaderMeta({
        route: { kind: "workstream", workstreamId: "ws1" },
        activeSession: null,
        activeWorkstream: null,
        activeBot: null,
        activeProject: null,
        wsConnected: true,
      }).showBack,
    ).toBe(true);

    const moreHtml = renderToStaticMarkup(
      createElement(MobileMoreSheet, {
        open: true,
        route: { kind: "nodes" },
        bots: [SAMPLE_BOT],
        resolvedTheme: "dark",
        onClose: () => {},
        onNavigate: () => {},
        onOpenCreateBot: () => {},
        onOpenDrawer: () => {},
        onToggleTheme: () => {},
      }),
    );
    expect(moreHtml).toContain('data-testid="mobile-more-sheet"');
    expect(moreHtml).toContain('data-testid="mobile-more-bots"');
    expect(moreHtml).toContain('data-testid="mobile-more-nodes"');
    expect(moreHtml).toContain('data-testid="mobile-more-settings"');

    // Verify dedicated mobile-pwa-craft3.css covers safe areas, 100dvh, 16px inputs, >=44px targets, and shortcut suppression
    const mobileCss = readFileSync(join(SRC_ROOT, "styles", "mobile-pwa-craft3.css"), "utf8").replace(
      /\r\n/g,
      "\n",
    );
    expect(mobileCss).toContain("env(safe-area-inset-top");
    expect(mobileCss).toContain("env(safe-area-inset-bottom");
    expect(mobileCss).toContain("env(safe-area-inset-left");
    expect(mobileCss).toContain("env(safe-area-inset-right");
    expect(mobileCss).toContain("100dvh");
    expect(mobileCss).toContain("font-size: 16px !important;");
    expect(mobileCss).toContain("min-width: 44px");
    expect(mobileCss).toContain("min-height: 44px");
    expect(mobileCss).toContain("@media (max-width: 768px)");
    expect(mobileCss).toContain(".nous-mobile-bottom-nav[data-keyboard-open=\"true\"]");

    // Verify App.tsx stays strictly under 700 lines
    const appLines = readFileSync(join(SRC_ROOT, "App.tsx"), "utf8")
      .replace(/\r\n/g, "\n")
      .split("\n").length;
    expect(appLines).toBeLessThan(700);
  });

  it("4. scopes pinch-zoom guard cleanly for touch mobile browsers while preserving desktop/Tauri stability & suppresses desktop shortcut hints on mobile", () => {
    const mobileCoarseWin = {
      innerWidth: 390,
      matchMedia: (q: string) => ({ matches: q.includes("coarse") || q.includes("hover: none") }),
      addEventListener: () => {
        throw new Error("Should not block native pinch zoom on coarse-pointer mobile browser");
      },
      removeEventListener: () => {},
    };
    expect(shouldAllowNativeTouchPinchZoom(mobileCoarseWin, { isTauri: false })).toBe(true);
    expect(shouldAllowNativeTouchPinchZoom(mobileCoarseWin, { isTauri: true })).toBe(false);

    // Calling installGlobalPinchZoomGuard on coarse-pointer non-Tauri browser does not attach blocking listeners
    expect(() => installGlobalPinchZoomGuard(mobileCoarseWin as unknown as Window)).not.toThrow();

    // Desktop fine-pointer window MUST still guard trackpad pinch-zoom
    const desktopWin = {
      innerWidth: 1440,
      matchMedia: () => ({ matches: false }),
    };
    expect(shouldAllowNativeTouchPinchZoom(desktopWin, { isTauri: false })).toBe(false);

    // Verify ConversationComposer suppresses desktop-only keyboard shortcut hints (Ctrl+V / Alt+Enter) on mobile
    const baseComposerProps = {
      session: SAMPLE_SESSION,
      isRunning: false,
      sending: false,
      isViewingOlderSegment: false,
      prompt: "",
      setPromptState: () => {},
      setPromptProgrammatically: () => {},
      syncTextareaHeight: () => {},
      textareaRef: { current: null },
      fileInputRef: { current: null },
      attachments: [],
      onRemoveAttachment: () => {},
      onUploadFiles: async () => {},
      onPaste: () => {},
      matchedSlashCommands: [],
      showSlashHints: false,
      slashActiveIdx: 0,
      setSlashActiveIdx: () => {},
      executeSlashCommand: () => false,
      modelGroups: { primary: [{ id: "gpt-5.4", label: "GPT-5.4" }], others: [] },
      customModelInput: "",
      setCustomModelInput: () => {},
      onSwitchModel: async () => {},
      permissionLevel: "L1" as const,
      setPermissionLevel: () => {},
      botPermissionCeiling: 1,
      botPermissionBadgeShortLabel: "L1",
      pasteShortcutLabel: "Ctrl+V",
      onCancel: async () => {},
      onSendOrSteer: async () => {},
    };

    const desktopHtml = renderToStaticMarkup(
      createElement(ConversationComposer, { ...baseComposerProps, isMobileViewport: false }),
    );
    expect(desktopHtml).toContain("Ctrl+V");

    const mobileHtml = renderToStaticMarkup(
      createElement(ConversationComposer, { ...baseComposerProps, isMobileViewport: true }),
    );
    expect(mobileHtml).not.toContain("Ctrl+V");
    expect(mobileHtml).not.toContain("Alt+Enter");

    const mobileRunningHtml = renderToStaticMarkup(
      createElement(ConversationComposer, {
        ...baseComposerProps,
        isRunning: true,
        isMobileViewport: true,
      }),
    );
    expect(mobileRunningHtml).not.toContain("Alt+Enter");
  });

  it("5. preserves Wave 0B/1B keystroke draft isolation and liveStreamStore per-session subscriber isolation", () => {
    // Draft store primitive snapshot isolation
    setSessionComposerDraft("sess_w4_a", { text: "typing", attachments: [] });
    expect(hasAnyComposerDraft("sess_w4_a")).toBe(true);
    expect(hasAnyComposerDraft("sess_w4_b")).toBe(false);
    clearSessionComposerDraft("sess_w4_a");
    expect(hasAnyComposerDraft("sess_w4_a")).toBe(false);

    // liveStreamStore per-session subscriber isolation (deltas on session A never notify session B)
    let callsA = 0;
    let callsB = 0;
    const unsubA = liveStreamStore.subscribeSession("sess_w4_stream_a", () => {
      callsA += 1;
    });
    const unsubB = liveStreamStore.subscribeSession("sess_w4_stream_b", () => {
      callsB += 1;
    });
    cleanups.push(() => {
      unsubA();
      unsubB();
      liveStreamStore.clearSessionLiveBuffers("sess_w4_stream_a");
      liveStreamStore.clearSessionLiveBuffers("sess_w4_stream_b");
    });

    liveStreamStore.appendTextBatch({ sess_w4_stream_a: "hello " });
    liveStreamStore.appendTextBatch({ sess_w4_stream_a: "world" });
    expect(callsA).toBe(2);
    expect(callsB).toBe(0);
    expect(liveStreamStore.getSessionSnapshot("sess_w4_stream_a").liveText).toBe("hello world");
    expect(liveStreamStore.getSessionSnapshot("sess_w4_stream_b").liveText).toBe("");
  });
});
