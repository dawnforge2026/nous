import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { describe, expect, it } from "vitest";
import { ConfirmProvider } from "./components/ConfirmDialog.js";
import { ImChannelsConsoleCard } from "./components/ImChannelsConsoleCard.js";
import { DesktopCuaView } from "./views/DesktopCuaView.js";
import { hashToRoute, routesEqual, routeToHash } from "./lib/app-routing.js";
import {
  classifyDesktopCuaAppPolicy,
  classifyDesktopCuaBanner,
  computeDesktopCuaOverlayMetrics,
  DESKTOP_CUA_PASSWORD_REDACTED,
  flattenDesktopCuaA11yTree,
  isDesktopCuaPasswordNode,
  projectA11yBoundsToSvgBox,
  resolveSafeDesktopCuaScreenshotUrl,
} from "./lib/desktop-cua-geometry.js";
import type {
  DesktopCuaA11yNode,
  DesktopCuaCapabilitiesSummary,
  DesktopCuaMaterializedScreenshot,
  DesktopCuaSnapshotResult,
  DesktopCuaWindowInfo,
  NodeSummary,
} from "./lib/api.js";

const SAMPLE_NODE_MAC: NodeSummary = {
  id: "node-mac-1",
  name: "MacBook Pro",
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
      helperVersion: "0.9.0",
      sessionState: "active",
      permissions: { accessibility: "granted", screenRecording: "granted" },
    },
  },
};

const SAMPLE_NODE_LINUX: NodeSummary = {
  id: "node-linux-1",
  name: "Headless Linux",
  platform: "linux",
  arch: "x64",
  status: "online",
  lastHeartbeat: Date.now(),
  capabilities: {
    acpProviders: ["codex-acp"],
    herdrCore: true,
    agentBrowser: true,
    osSandbox: "bwrap",
    cow: "reflink",
    desktopCua: {
      available: false,
      provider: "none",
      backgroundInput: false,
      unavailableReason: "HEADLESS_NODE",
    },
  },
};

describe("Desktop CUA routing, DPR/SVG geometry, security guards, and IM Channels Console UI", () => {
  it("parses and serializes #/nodes/:nodeId/cua and #/cua hash routes cleanly", () => {
    expect(routeToHash({ kind: "cua" })).toBe("#/cua");
    expect(routeToHash({ kind: "cua", nodeId: "node-mac-1" })).toBe("#/nodes/node-mac-1/cua");
    expect(hashToRoute("#/cua")).toEqual({ kind: "cua" });
    expect(hashToRoute("#/cua?node=node-mac-1")).toEqual({ kind: "cua", nodeId: "node-mac-1" });
    expect(hashToRoute("#/nodes/node-mac-1/cua")).toEqual({ kind: "cua", nodeId: "node-mac-1" });
    expect(routesEqual({ kind: "cua", nodeId: "a" }, { kind: "cua", nodeId: "a" })).toBe(true);
    expect(routesEqual({ kind: "cua", nodeId: "a" }, { kind: "cua", nodeId: "b" })).toBe(false);
  });

  it("projects logical AX bounding boxes accurately onto Retina/scaled SVG viewBox coordinates", () => {
    const windowBounds = { x: 100, y: 80, width: 420, height: 860 };
    const imageSizePx = { width: 840, height: 1720 }; // 2x Retina DPR
    const metrics = computeDesktopCuaOverlayMetrics(windowBounds, imageSizePx, 2);
    expect(metrics).toEqual({
      viewBoxWidth: 840,
      viewBoxHeight: 1720,
      scaleX: 2,
      scaleY: 2,
      effectiveDpr: 2,
    });

    const box = projectA11yBoundsToSvgBox(
      "@u1",
      { x: 120, y: 700, width: 180, height: 44 },
      windowBounds,
      imageSizePx,
      2,
    );
    expect(box).toEqual({
      ref: "@u1",
      x: 40,
      y: 1240,
      width: 360,
      height: 88,
      clipped: false,
    });

    // Handles maxWidth downscaling (e.g. 1280px logical window scaled down to 640px image width)
    const downscaled = projectA11yBoundsToSvgBox(
      "@u2",
      { x: 200, y: 100, width: 100, height: 50 },
      { x: 0, y: 0, width: 1280, height: 720 },
      { width: 640, height: 360 },
      1,
    );
    expect(downscaled).toEqual({
      ref: "@u2",
      x: 100,
      y: 50,
      width: 50,
      height: 25,
      clipped: false,
    });

    // Rejects raw data:/base64 URIs in screenshot URL resolver (TTL ArtifactRef URLs only!)
    expect(resolveSafeDesktopCuaScreenshotUrl("http://127.0.0.1:8787", "data:image/png;base64,AAA")).toBeNull();
    expect(
      resolveSafeDesktopCuaScreenshotUrl(
        "http://127.0.0.1:8787",
        "/api/v1/artifacts/art_123?token=sig_abc",
      ),
    ).toBe("http://127.0.0.1:8787/api/v1/artifacts/art_123?token=sig_abc");
  });

  it("flattens recursive AX trees and detects password nodes & APP_DENYLISTED policies", () => {
    const tree: DesktopCuaA11yNode[] = [
      {
        ref: "@u1",
        role: "AXGroup",
        children: [
          { ref: "@u2", role: "AXButton", name: "Continue" },
          {
            ref: "@u3",
            role: "AXSecureTextField",
            name: "Password",
            value: DESKTOP_CUA_PASSWORD_REDACTED,
            isPassword: true,
          },
        ],
      },
    ];
    const flat = flattenDesktopCuaA11yTree(tree);
    expect(flat.map((n) => `${n.node.ref}:${n.depth}`)).toEqual(["@u1:0", "@u2:1", "@u3:1"]);
    expect(isDesktopCuaPasswordNode(flat[1]!.node)).toBe(false);
    expect(isDesktopCuaPasswordNode(flat[2]!.node)).toBe(true);

    expect(classifyDesktopCuaAppPolicy({ sensitiveCategory: "password_manager" })).toMatchObject({
      level: "denylisted",
      blocked: true,
    });
    expect(classifyDesktopCuaAppPolicy({ sensitiveCategory: "terminal" })).toMatchObject({
      level: "l2",
      blocked: false,
    });
    expect(classifyDesktopCuaAppPolicy({ sensitiveCategory: "none" })).toMatchObject({
      level: "l1",
      blocked: false,
    });
  });

  it("renders [REDACTED_PASSWORD] lock UI and APP_DENYLISTED disabled controls in DesktopCuaView", () => {
    const caps: DesktopCuaCapabilitiesSummary = {
      available: true,
      provider: "macos-ax",
      backgroundInput: true,
      helperVersion: "0.9.0",
      sessionState: "active",
      permissions: { accessibility: "granted", screenRecording: "granted" },
    };
    const denylistedWindow: DesktopCuaWindowInfo = {
      windowId: "win-keychain-1",
      pid: 4300,
      title: "Keychain Access",
      app: {
        appId: "com.apple.keychainaccess",
        pid: 4300,
        sensitiveCategory: "password_manager",
      },
      bounds: { x: 0, y: 0, width: 600, height: 400 },
      dpiScale: 2,
      minimized: false,
      focused: true,
      elevated: false,
    };
    const snapshot: DesktopCuaSnapshotResult = {
      snapshotId: "snap-1",
      windowId: "win-keychain-1",
      app: denylistedWindow.app,
      bounds: denylistedWindow.bounds,
      dpiScale: 2,
      redactedPasswordCount: 1,
      nodeCount: 2,
      tree: [
        {
          ref: "@u1",
          role: "AXButton",
          name: "Unlock",
          bounds: { x: 40, y: 80, width: 120, height: 36 },
        },
        {
          ref: "@u2",
          role: "AXSecureTextField",
          name: "Master Password",
          value: DESKTOP_CUA_PASSWORD_REDACTED,
          isPassword: true,
          bounds: { x: 40, y: 140, width: 220, height: 32 },
        },
      ],
    };
    const screenshot: DesktopCuaMaterializedScreenshot = {
      nodeId: SAMPLE_NODE_MAC.id,
      screenshotId: "shot-1",
      windowId: "win-keychain-1",
      app: denylistedWindow.app,
      artifactId: "art_shot_1",
      mime: "image/png",
      mimeType: "image/png",
      byteSize: 1024,
      sha256: "abc123",
      filename: "cua.png",
      downloadUrl: "/api/v1/artifacts/art_shot_1?token=signed_ttl_token",
      expiresAt: Date.now() + 900_000,
      imageSizePx: { width: 1200, height: 800 },
      windowBoundsLogical: denylistedWindow.bounds,
      dpiScale: 2,
      redactedRegionsCount: 1,
    };

    const html = renderToStaticMarkup(
      createElement(DesktopCuaView, {
        hubUrl: "http://127.0.0.1:8787",
        nodes: [SAMPLE_NODE_MAC],
        initialNodeId: SAMPLE_NODE_MAC.id,
        initialCapabilities: caps,
        initialWindows: [denylistedWindow],
        initialSnapshot: snapshot,
        initialScreenshot: screenshot,
        initialSelectedRef: "@u2",
      }),
    );

    expect(html).toContain('data-testid="cua-ax-overlay-svg"');
    expect(html).toContain('viewBox="0 0 1200 800"');
    expect(html).toContain('data-testid="cua-password-lock-badge"');
    expect(html).toContain("[REDACTED_PASSWORD]");
    expect(html).toContain('data-testid="cua-denylist-lock-badge"');
    expect(html).toContain("APP_DENYLISTED");
    expect(html).toContain("http://127.0.0.1:8787/api/v1/artifacts/art_shot_1?token=signed_ttl_token");
    expect(html).not.toContain("data:image/");
  });

  it("renders graceful HEADLESS_NODE banner in DesktopCuaView", () => {
    const banner = classifyDesktopCuaBanner({
      capabilities: SAMPLE_NODE_LINUX.capabilities.desktopCua,
      nodePlatform: "linux",
      nodeOnline: true,
    });
    expect(banner).toMatchObject({
      kind: "headless",
      code: "HEADLESS_NODE",
      showMacPermissionPanel: false,
    });

    const html = renderToStaticMarkup(
      createElement(DesktopCuaView, {
        hubUrl: "http://127.0.0.1:8787",
        nodes: [SAMPLE_NODE_LINUX],
        initialNodeId: SAMPLE_NODE_LINUX.id,
        initialCapabilities: SAMPLE_NODE_LINUX.capabilities.desktopCua ?? null,
      }),
    );

    expect(html).toContain('data-testid="cua-capability-banner"');
    expect(html).toContain('data-banner-kind="headless"');
    expect(html).toContain("HEADLESS_NODE");
  });

  it("renders ImChannelsConsoleCard adapters, nonOwnerMode toggle, and filterable bindings without secrets", () => {
    const html = renderToStaticMarkup(
      createElement(
        ConfirmProvider,
        null,
        createElement(ImChannelsConsoleCard, {
          hubUrl: "http://127.0.0.1:8787",
          initialChannels: [
            {
              id: "feishu-main",
              platform: "feishu",
              connected: true,
              lastInboundAt: Date.now() - 10_000,
              lastOutboundAt: Date.now() - 5_000,
              lastError: null,
              bindingCount: 1,
              configuredAuth: true,
            },
          ],
          initialConfig: { nonOwnerMode: "read_only_l0", defaultBotId: "bot_dev" },
          initialBindings: [
            {
              channelId: "feishu-main",
              conversationKey: "oc_group_42",
              sessionId: "sess_abc123",
              botId: "bot_dev",
              updatedAt: Date.now() - 1_000,
              metaSummary: { chatType: "group" },
            },
          ],
        }),
      ),
    );

    expect(html).toContain('data-testid="im-channels-console-card"');
    expect(html).toContain('data-testid="im-channel-card-feishu-main"');
    expect(html).toContain('data-testid="im-channel-test-ping-btn-feishu-main"');
    expect(html).toContain('data-testid="im-channels-non-owner-read_only_l0"');
    expect(html).toContain('aria-checked="true"');
    expect(html).toContain("oc_group_42");
    expect(html).toContain("sess_abc123");
    expect(html).toContain('data-testid="im-channel-unbind-btn-feishu-main-oc_group_42"');
  });
});
