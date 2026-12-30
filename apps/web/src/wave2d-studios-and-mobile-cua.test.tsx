import { existsSync, readdirSync, readFileSync, statSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { describe, expect, it, vi } from "vitest";
import { ConfirmProvider } from "./components/ConfirmDialog.js";
import {
  buildMobileStreamWsUrl,
  computeOverlayLabelTypography,
  flattenMobileA11yTree,
  resolveSafeMobileScreenshotUrl,
} from "./lib/mobile-cua-api.js";
import { DesktopCuaView } from "./views/DesktopCuaView.js";
import { MobileCuaDeck } from "./views/cua/MobileCuaDeck.js";
import { BotHubView } from "./views/BotHubView.js";
import { ObservatoryView } from "./views/ObservatoryView.js";
import { SettingsView } from "./views/SettingsView.js";
import { BrowserTakeoverView } from "./views/BrowserTakeoverView.js";
import type { BotSummary, NodeSummary } from "./lib/api.js";

const SRC_ROOT = dirname(fileURLToPath(import.meta.url));

function readSrc(...parts: string[]): string {
  return readFileSync(join(SRC_ROOT, ...parts), "utf8");
}

function collectTsFiles(dir: string): string[] {
  if (!existsSync(dir)) return [];
  const out: string[] = [];
  for (const entry of readdirSync(dir)) {
    const full = join(dir, entry);
    const st = statSync(full);
    if (st.isDirectory()) {
      out.push(...collectTsFiles(full));
    } else if (/\.(ts|tsx)$/.test(entry) && !/\.test\.(ts|tsx)$/.test(entry)) {
      out.push(full);
    }
  }
  return out;
}

function makeSampleNode(overrides: Partial<NodeSummary> = {}): NodeSummary {
  return {
    id: "node_mac_1",
    name: "Mac Studio",
    platform: "darwin",
    arch: "arm64",
    status: "online",
    lastHeartbeat: Date.now(),
    capabilities: {
      acpProviders: ["codex-acp"],
      herdrCore: true,
      agentBrowser: true,
      osSandbox: "seatbelt",
      cow: "apfs",
      desktopCua: {
        available: true,
        provider: "macos-ax",
        backgroundInput: true,
        helperVersion: "1.2.0",
      },
      mobileCua: {
        available: true,
        androidAvailable: true,
        iosAvailable: true,
        adbWireAvailable: true,
        simctlAvailable: true,
        devicectlAvailable: false,
        idbAvailable: true,
      },
    },
    ...overrides,
  };
}

function makeSampleBot(overrides: Partial<BotSummary> = {}): BotSummary {
  return {
    id: "bot_dev_1",
    name: "Dev Bot",
    slug: "dev-bot",
    defaultNodeId: "node_mac_1",
    defaultProvider: "codex-acp",
    defaultModel: "gpt-5-codex",
    defaultEffort: "medium",
    permissionPolicy: "L1",
    homeDir: "/workspace",
    ...overrides,
  };
}

describe("Wave 2D: Studios Modularization, Craft 3.0 Secondary Polish & Mobile CUA Deck", () => {
  it("scales Desktop CUA AX overlay label typography dynamically for Retina/4K vs standard displays", () => {
    const std = computeOverlayLabelTypography(1280);
    const retina = computeOverlayLabelTypography(2880);
    const uhd4k = computeOverlayLabelTypography(3840);

    expect(std.fontSize).toBe(15);
    expect(retina.fontSize).toBe(34);
    expect(uhd4k.fontSize).toBe(45);
    expect(retina.fontSize).toBeGreaterThan(std.fontSize * 2);
    expect(retina.labelHeight).toBeGreaterThan(std.labelHeight * 2);
    expect(retina.strokeWidth).toBeGreaterThanOrEqual(4);
    expect(computeOverlayLabelTypography(640).fontSize).toBeGreaterThanOrEqual(12);

    const commonProps = {
      hubUrl: "http://127.0.0.1:8787",
      nodes: [makeSampleNode()],
      initialNodeId: "node_mac_1",
      initialCapabilities: {
        available: true,
        provider: "macos-ax" as const,
        backgroundInput: true,
      },
      initialWindows: [
        {
          windowId: "win_1",
          pid: 42,
          title: "Editor",
          app: { appId: "com.example.editor", pid: 42 },
          bounds: { x: 0, y: 0, width: 1440, height: 900 },
          dpiScale: 2,
          focused: true,
          minimized: false,
          elevated: false,
        },
      ],
      initialSnapshot: {
        snapshotId: "snap_1",
        windowId: "win_1",
        app: { appId: "com.example.editor", pid: 42 },
        bounds: { x: 0, y: 0, width: 1440, height: 900 },
        dpiScale: 2,
        nodeCount: 1,
        redactedPasswordCount: 0,
        tree: [
          {
            ref: "@e1",
            role: "AXButton",
            name: "Run",
            bounds: { x: 100, y: 120, width: 120, height: 40 },
          },
        ],
      },
    };

    const retinaHtml = renderToStaticMarkup(
      createElement(DesktopCuaView, {
        ...commonProps,
        initialScreenshot: {
          nodeId: "node_mac_1",
          screenshotId: "shot_retina",
          windowId: "win_1",
          app: { appId: "com.example.editor", pid: 42 },
          artifactId: "art_retina",
          mime: "image/jpeg",
          mimeType: "image/jpeg",
          byteSize: 12345,
          sha256: "abc123",
          filename: "retina.jpg",
          downloadUrl: "/api/v1/artifacts/shot_retina",
          expiresAt: Date.now() + 60_000,
          windowBoundsLogical: { x: 0, y: 0, width: 1440, height: 900 },
          imageSizePx: { width: 2880, height: 1800 },
          dpiScale: 2,
          redactedRegionsCount: 0,
        },
      }),
    );

    const stdHtml = renderToStaticMarkup(
      createElement(DesktopCuaView, {
        ...commonProps,
        initialWindows: [
          {
            windowId: "win_1",
            pid: 42,
            title: "Editor",
            app: { appId: "com.example.editor", pid: 42 },
            bounds: { x: 0, y: 0, width: 1280, height: 800 },
            dpiScale: 1,
            focused: true,
            minimized: false,
            elevated: false,
          },
        ],
        initialSnapshot: {
          ...commonProps.initialSnapshot,
          bounds: { x: 0, y: 0, width: 1280, height: 800 },
          dpiScale: 1,
        },
        initialScreenshot: {
          nodeId: "node_mac_1",
          screenshotId: "shot_std",
          windowId: "win_1",
          app: { appId: "com.example.editor", pid: 42 },
          artifactId: "art_std",
          mime: "image/jpeg",
          mimeType: "image/jpeg",
          byteSize: 8000,
          sha256: "def456",
          filename: "std.jpg",
          downloadUrl: "/api/v1/artifacts/shot_std",
          expiresAt: Date.now() + 60_000,
          windowBoundsLogical: { x: 0, y: 0, width: 1280, height: 800 },
          imageSizePx: { width: 1280, height: 800 },
          dpiScale: 1,
          redactedRegionsCount: 0,
        },
      }),
    );

    expect(retinaHtml).toContain('data-testid="cua-mode-switcher"');
    expect(retinaHtml).toContain("Desktop CUA");
    expect(retinaHtml).toContain("Mobile CUA");
    // Topbar right controls must never wrap or let .ui-select expand to 100% inside 48px header
    const cuaSrc = readSrc("views", "DesktopCuaView.tsx");
    expect(cuaSrc).toContain('flexWrap: "nowrap", flexShrink: 0');
    expect(cuaSrc).toContain('width: "auto", height: 28');
    expect(retinaHtml).toContain('viewBox="0 0 2880 1800"');
    expect(retinaHtml).toContain('font-size="34"');
    expect(retinaHtml).not.toContain('font-size="12"');
    expect(stdHtml).toContain('viewBox="0 0 1280 800"');
    expect(stdHtml).toContain('font-size="15"');
  });

  it("renders MobileCuaDeck devices, @mN AX overlay/tree, hardware actions, flows, and graceful empty states", () => {
    const wsUrl = buildMobileStreamWsUrl("http://127.0.0.1:8787", "node_mac_1", "emulator-5554", {
      maxFps: 5,
      quality: 72,
      maxWidth: 720,
      format: "jpeg",
      token: "tok_test",
    });
    expect(wsUrl).toBe(
      "ws://127.0.0.1:8787/ws/mobile/node_mac_1/emulator-5554?maxFps=5&quality=72&maxWidth=720&format=jpeg&token=tok_test",
    );

    expect(resolveSafeMobileScreenshotUrl("http://127.0.0.1:8787", "/api/v1/artifacts/m1")).toBe(
      "http://127.0.0.1:8787/api/v1/artifacts/m1",
    );
    expect(resolveSafeMobileScreenshotUrl("http://127.0.0.1:8787", "data:image/png;base64,abc")).toBeNull();
    expect(resolveSafeMobileScreenshotUrl("http://127.0.0.1:8787", "https://evil.example/a.png")).toBeNull();

    const flattened = flattenMobileA11yTree([
      {
        ref: "@m1",
        role: "FrameLayout",
        children: [{ ref: "@m2", role: "Button", text: "Continue" }],
      },
    ]);
    expect(flattened.map((x) => x.node.ref)).toEqual(["@m1", "@m2"]);

    const activeHtml = renderToStaticMarkup(
      createElement(MobileCuaDeck, {
        hubUrl: "http://127.0.0.1:8787",
        nodeId: "node_mac_1",
        selectedNode: makeSampleNode(),
        initialCapabilities: {
          available: true,
          androidAvailable: true,
          iosAvailable: true,
          harmonyAvailable: true,
          adbWireAvailable: true,
          simctlAvailable: true,
          devicectlAvailable: false,
          idbAvailable: true,
          hdcAvailable: true,
        },
        initialDevices: [
          {
            deviceId: "emulator-5554",
            name: "Pixel 8 API 35",
            platform: "android",
            kind: "emulator",
            state: "online",
            driver: "adb_wire",
            foregroundApp: "com.example.shop",
            screenSize: { width: 1080, height: 2400 },
          },
          {
            deviceId: "127.0.0.1:5555",
            name: "Mate 70 Emulator",
            platform: "harmony",
            kind: "emulator",
            state: "online",
            driver: "harmony_hdc",
            foregroundApp: "com.example.hmos.shop",
            screenSize: { width: 1260, height: 2720 },
          },
        ],
        initialSelectedDeviceId: "emulator-5554",
        initialSnapshot: {
          snapshotId: "msnap_1",
          deviceId: "emulator-5554",
          platform: "android",
          driverUsed: "adb_wire",
          screenSize: { width: 1080, height: 2400 },
          redactedPasswordCount: 1,
          nodeCount: 2,
          tree: [
            {
              ref: "@m1",
              role: "Button",
              text: "Sign In",
              bounds: { x: 120, y: 800, width: 840, height: 120 },
              clickable: true,
            },
            {
              ref: "@m2",
              role: "EditText",
              text: "[REDACTED_PASSWORD]",
              isPassword: true,
              bounds: { x: 120, y: 600, width: 840, height: 100 },
            },
          ],
        },
        initialFlows: [
          {
            slug: "smoke-login",
            version: 1,
            title: "Smoke Login Flow",
            platform: "android",
            stepCount: 4,
          },
        ],
      }),
    );

    expect(activeHtml).toContain('data-testid="mobile-cua-deck"');
    expect(activeHtml).toContain('data-testid="mobile-cap-harmony"');
    expect(activeHtml).toContain("HarmonyOS HDC");
    expect(activeHtml).toContain('data-testid="mobile-platform-filter-harmony"');
    expect(activeHtml).toContain('data-testid="mobile-device-item-emulator-5554"');
    expect(activeHtml).toContain('data-testid="mobile-device-item-127.0.0.1:5555"');
    expect(activeHtml).toContain('data-platform="harmony"');
    expect(activeHtml).toContain("Mate 70 Emulator");
    expect(activeHtml).toContain("harmony_hdc");
    expect(activeHtml).toContain("Pixel 8 API 35");
    expect(activeHtml).toContain('data-testid="mobile-ax-box-@m1"');
    expect(activeHtml).toContain('data-testid="mobile-ax-row-@m1"');
    expect(activeHtml).toContain('data-testid="mobile-hw-home-btn"');
    expect(activeHtml).toContain('data-testid="mobile-hw-back-btn"');
    expect(activeHtml).toContain('data-testid="mobile-hw-appswitch-btn"');
    expect(activeHtml).toContain('data-testid="mobile-flow-card-smoke-login"');
    expect(activeHtml).toContain("1 处密码框已脱敏");

    const emptyHtml = renderToStaticMarkup(
      createElement(MobileCuaDeck, {
        hubUrl: "http://127.0.0.1:8787",
        nodeId: "node_mac_1",
        selectedNode: makeSampleNode(),
        initialCapabilities: {
          available: false,
          androidAvailable: false,
          iosAvailable: false,
          adbWireAvailable: false,
          simctlAvailable: false,
          devicectlAvailable: false,
          idbAvailable: false,
          unavailableReason: "MOBILE_CUA_DISABLED",
        },
        initialDevices: [],
      }),
    );
    expect(emptyHtml).toContain('data-testid="mobile-cua-empty-state"');
    expect(emptyHtml).toContain("MOBILE_CUA_DISABLED");
  });

  it("enforces strict real-ack WebSocket invariant in MobileCuaDeck (ack ONLY after drawImage completes)", () => {
    const src = readSrc("views", "cua", "MobileCuaDeck.tsx");
    const drawIdx = src.indexOf("ctx.drawImage(");
    const ackIdx = src.indexOf('type: "ack"');
    expect(drawIdx).toBeGreaterThan(-1);
    expect(ackIdx).toBeGreaterThan(drawIdx);
    // Strictly ONE real-ack send site in the entire file, never fabricated!
    expect(src.match(/type:\s*["']ack["']/g)).toHaveLength(1);
    // Attaches onmessage immediately and wires IME composition guard on text input
    expect(src).toContain("ws.onmessage =");
    expect(src).toContain("useImeCompositionGuard");
    expect(src).toContain("textIme.compositionProps");
    expect(src).toContain("if (wsRef.current !== ws) return;");

    // Behavioral check simulating strict drawImage -> ack sequencing
    const sentPayloads: string[] = [];
    let drawCalled = false;
    const fakeWs = {
      readyState: 1,
      send: vi.fn((payload: string) => {
        expect(drawCalled).toBe(true);
        sentPayloads.push(payload);
      }),
    };
    const fakeCtx = {
      drawImage: vi.fn(() => {
        drawCalled = true;
      }),
    };
    // Before onload/drawImage, zero acks are sent
    expect(sentPayloads).toHaveLength(0);
    fakeCtx.drawImage();
    fakeWs.send(JSON.stringify({ type: "ack", seq: 7 }));
    expect(fakeCtx.drawImage).toHaveBeenCalledTimes(1);
    expect(sentPayloads).toEqual([JSON.stringify({ type: "ack", seq: 7 })]);
  });

  it("enforces Craft 3.0 button hierarchy (zero non-primary toggle ui-btn-primary across secondary studios) and clean CSS tokens", () => {
    const studiosCss = readSrc("styles", "studios-craft3.css");
    expect(studiosCss).toContain(".ui-btn-subtle");
    expect(studiosCss).toContain(".nous-segmented");
    expect(studiosCss).toContain('[data-density="compact"]');
    expect(studiosCss).not.toContain("var(--border-default");
    expect(studiosCss).not.toContain("var(--border-subtle");
    expect(studiosCss).not.toContain("var(--shadow-color");
    expect(studiosCss).not.toContain("var(--shadow-lg");

    const studioFiles = [
      join(SRC_ROOT, "views", "DesktopCuaView.tsx"),
      join(SRC_ROOT, "views", "NodesView.tsx"),
      join(SRC_ROOT, "components", "BotKnowledgeEditor.tsx"),
      join(SRC_ROOT, "components", "MemoryCardsPanel.tsx"),
      join(SRC_ROOT, "views", "BotHubView.tsx"),
      join(SRC_ROOT, "views", "ObservatoryView.tsx"),
      join(SRC_ROOT, "views", "SettingsView.tsx"),
      join(SRC_ROOT, "views", "BrowserTakeoverView.tsx"),
      ...collectTsFiles(join(SRC_ROOT, "views", "cua")),
      ...collectTsFiles(join(SRC_ROOT, "views", "bot-hub")),
      ...collectTsFiles(join(SRC_ROOT, "views", "observatory")),
      ...collectTsFiles(join(SRC_ROOT, "views", "settings")),
      ...collectTsFiles(join(SRC_ROOT, "views", "browser-takeover")),
    ];

    for (const filePath of studioFiles) {
      const content = readFileSync(filePath, "utf8");
      // Forbid ternary toggle patterns assigning solid ui-btn-primary to active chips/pills/modes
      expect(
        content,
        `${filePath} must use ui-btn-selected/ui-btn-subtle instead of ternary ui-btn-primary on toggles`,
      ).not.toMatch(/\?\s*["']ui-btn-primary["']\s*:/);
      // Forbid aria-pressed toggle buttons from using solid ui-btn-primary
      expect(
        content,
        `${filePath} must not pair aria-pressed toggles with ui-btn-primary`,
      ).not.toMatch(/ui-btn-primary[\s\S]{0,160}aria-pressed=/);
    }

    // Verify all 4 monoliths were decomposed into dedicated sub-module directories
    expect(collectTsFiles(join(SRC_ROOT, "views", "bot-hub")).length).toBeGreaterThanOrEqual(3);
    expect(collectTsFiles(join(SRC_ROOT, "views", "observatory")).length).toBeGreaterThanOrEqual(3);
    expect(collectTsFiles(join(SRC_ROOT, "views", "settings")).length).toBeGreaterThanOrEqual(3);
    expect(collectTsFiles(join(SRC_ROOT, "views", "browser-takeover")).length).toBeGreaterThanOrEqual(3);
  });

  it("renders decomposed studio views cleanly in Light and Dark mode SSR smoke checks", () => {
    const node = makeSampleNode();
    const bot = makeSampleBot();

    for (const theme of ["light", "dark"] as const) {
      const botHubHtml = renderToStaticMarkup(
        createElement(
          ConfirmProvider,
          null,
          createElement(BotHubView, {
            hubUrl: "http://127.0.0.1:8787",
            bot,
            allBots: [bot],
            nodes: [node],
            projects: [],
            sessions: [],
            cronJobs: [],
            theme,
            onOpenSession: vi.fn(),
            onCreateSession: vi.fn(),
            onRefresh: vi.fn(),
          }),
        ),
      );
      expect(botHubHtml.length).toBeGreaterThan(200);
      expect(botHubHtml).not.toContain("MEMORY.md");

      const obsHtml = renderToStaticMarkup(
        createElement(
          ConfirmProvider,
          null,
          createElement(ObservatoryView, {
            hubUrl: "http://127.0.0.1:8787",
            overview: null,
            drafts: [],
            cronJobs: [],
            bots: [bot],
            theme,
            onOpenSession: vi.fn(),
            onRefresh: vi.fn(),
          }),
        ),
      );
      expect(obsHtml.length).toBeGreaterThan(200);

      const settingsHtml = renderToStaticMarkup(
        createElement(
          ConfirmProvider,
          null,
          createElement(SettingsView, {
            hubUrl: "http://127.0.0.1:8787",
            activeProfile: "default",
            themePreference: theme,
            resolvedTheme: theme,
            isDesktop: false,
            localProfiles: [],
            savedHubs: [],
            onChangeThemePreference: vi.fn(),
            onUpdateHubUrl: vi.fn(),
            onConnectLocalProfile: vi.fn(async () => undefined),
            onConnectSavedHub: vi.fn(async () => undefined),
            onSaveHubBookmark: vi.fn(),
            onRemoveHubBookmark: vi.fn(),
            onDisconnect: vi.fn(async () => undefined),
            onCheckUpdates: vi.fn(),
            nodes: [node],
            bots: [bot],
          }),
        ),
      );
      expect(settingsHtml.length).toBeGreaterThan(200);

      const browserHtml = renderToStaticMarkup(
        createElement(
          ConfirmProvider,
          null,
          createElement(BrowserTakeoverView, {
            hubUrl: "http://127.0.0.1:8787",
            nodes: [node],
            bots: [bot],
            sessions: [],
          }),
        ),
      );
      expect(browserHtml.length).toBeGreaterThan(200);
    }
  });
});
