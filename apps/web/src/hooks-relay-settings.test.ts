import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { describe, expect, it } from "vitest";
import { ConfirmProvider } from "./components/ConfirmDialog.js";
import { SettingsView, type SettingsViewProps } from "./views/SettingsView.js";

function buildBaseSettingsProps(
  overrides: Partial<SettingsViewProps> = {},
): SettingsViewProps {
  return {
    hubUrl: "http://127.0.0.1:8787",
    activeProfile: "home",
    themePreference: "system",
    resolvedTheme: "light",
    isDesktop: false,
    localProfiles: [],
    savedHubs: [],
    onChangeThemePreference: () => {},
    onConnectLocalProfile: async () => {},
    onConnectSavedHub: async () => {},
    onSaveHubBookmark: () => {},
    onRemoveHubBookmark: () => {},
    onDisconnect: async () => {},
    onCheckUpdates: () => {},
    ...overrides,
  };
}

function renderSettings(overrides: Partial<SettingsViewProps> = {}): string {
  return renderToStaticMarkup(
    createElement(
      ConfirmProvider,
      null,
      createElement(SettingsView, buildBaseSettingsProps(overrides)),
    ),
  );
}

describe("@nous/web Wave 3B: Hub Lifecycle Hooks Audit & Layer 4 CloudPort UI Isolation", () => {
  it("Layer 4 Hard Isolation: completely hides E2EE Relay panel when allowed === false (work / intranet_only)", () => {
    const html = renderSettings({
      activeProfile: "work",
      initialRelayStatus: {
        allowed: false,
        enabled: false,
        reason: "CLOUD_PORT_FORBIDDEN_BY_BOUNDARY",
        portKind: "null",
        state: "disabled",
        connectedPeerIds: [],
        activePeerCount: 0,
        totalPeerCount: 0,
      },
    });

    expect(html).toContain("hub-hooks-panel");
    expect(html).not.toContain("e2ee-relay-panel");
    expect(html).not.toContain("Optional Self-Hosted E2EE Relay");
    expect(html).not.toContain("Hub Ed25519 Fingerprint");
    expect(html).not.toContain("配对设备");
  });

  it("Layer 4 Hard Isolation: hides E2EE Relay panel fail-closed when relayStatus is null", () => {
    const html = renderSettings({
      activeProfile: "work",
      initialRelayStatus: null,
    });

    expect(html).not.toContain("e2ee-relay-panel");
    expect(html).not.toContain("Optional Self-Hosted E2EE Relay");
  });

  it("renders Optional Self-Hosted E2EE Relay status, Hub Ed25519 fingerprint, paired peers, and Revoke action when allowed === true", () => {
    const hubFp = "a".repeat(64);
    const peerFp = "b".repeat(64);
    const html = renderSettings({
      activeProfile: "home",
      initialRelayStatus: {
        allowed: true,
        enabled: true,
        portKind: "e2ee_relay",
        state: "connected",
        relayUrl: "wss://relay.example.org/ws",
        hubFingerprint: hubFp,
        connectedPeerIds: ["peer_laptop"],
        activePeerCount: 1,
        totalPeerCount: 1,
      },
      initialRelayPeers: [
        {
          peerId: "peer_laptop",
          label: "Personal Laptop",
          publicKeyPem: "-----BEGIN PUBLIC KEY-----\nTEST\n-----END PUBLIC KEY-----",
          fingerprint: peerFp,
          status: "active",
          pairedAt: 1_700_000_000_000,
          lastSeenAt: 1_700_000_005_000,
          revokedAt: null,
        },
      ],
    });

    expect(html).toContain("e2ee-relay-panel");
    expect(html).toContain("Optional Self-Hosted E2EE Relay");
    expect(html).toContain("e2ee_relay");
    expect(html).toContain("connected");
    expect(html).toContain(hubFp);
    expect(html).toContain("Personal Laptop");
    expect(html).toContain("peer_laptop");
    expect(html).toContain("Revoke");
  });

  it("renders Hub Lifecycle Hooks active hooks and recent hub_hook_runs audit rows", () => {
    const html = renderSettings({
      initialHooksData: {
        hooks: [
          {
            id: "guard-block-channel",
            name: "Block Channel Broadcasts",
            kind: "guard",
            events: ["before_tool_call"],
            handlerType: "declarative",
            decision: "escalate_l2",
            toolPattern: "nous_channel_*",
            timeoutMs: 2000,
            failPolicy: "fail_closed",
            enabled: true,
            priority: 0,
          },
        ],
        runs: [
          {
            id: "hrun_1",
            hookId: "guard-block-channel",
            hookKind: "guard",
            eventName: "before_tool_call",
            sessionId: "sess_1",
            botId: "bot_1",
            toolName: "nous_channel_send",
            outcome: "escalate_l2",
            reason: "Requires owner sign-off",
            durationMs: 5,
            createdAt: 1_700_000_000_000,
          },
        ],
      },
    });

    expect(html).toContain("hub-hooks-panel");
    expect(html).toContain("Block Channel Broadcasts");
    expect(html).toContain("before_tool_call");
    expect(html).toContain("escalate_l2");
    expect(html).toContain("nous_channel_send");
    expect(html).toContain("Requires owner sign-off");
  });
});
