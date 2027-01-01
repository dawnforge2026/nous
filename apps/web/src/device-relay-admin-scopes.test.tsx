// @vitest-environment happy-dom
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { cleanup, fireEvent, render, screen, waitFor } from "@testing-library/react";
import { ConfirmProvider } from "./components/ConfirmDialog.js";
import { SettingsView, type SettingsViewProps } from "./views/SettingsView.js";
import {
  computeToggledAdminScopes,
  normalizePeerScopes,
} from "./views/settings/helpers.js";
import type { ClientDeviceRecord, RelayPeerRecord, RelayStatusResponse } from "./lib/api.js";

const HUB_URL = "http://127.0.0.1:8787";

function buildSettingsProps(overrides: Partial<SettingsViewProps> = {}): SettingsViewProps {
  return {
    hubUrl: HUB_URL,
    activeProfile: "home",
    themePreference: "light",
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

function makeDevice(overrides: Partial<ClientDeviceRecord> = {}): ClientDeviceRecord {
  return {
    deviceId: "dev_iphone_1",
    label: "Personal iPhone",
    platform: "ios",
    publicKeyPem: "-----BEGIN PUBLIC KEY-----\nTEST\n-----END PUBLIC KEY-----",
    fingerprint: "c".repeat(64),
    scopes: ["full"],
    status: "active",
    pairedAt: 1_700_000_000_000,
    lastSeenAt: 1_700_000_060_000,
    revokedAt: null,
    ...overrides,
  };
}

function makeRelayPeer(overrides: Partial<RelayPeerRecord> = {}): RelayPeerRecord {
  return {
    peerId: "peer_laptop_1",
    label: "Personal Laptop",
    publicKeyPem: "-----BEGIN PUBLIC KEY-----\nTEST\n-----END PUBLIC KEY-----",
    fingerprint: "b".repeat(64),
    status: "active",
    pairedAt: 1_700_000_000_000,
    lastSeenAt: 1_700_000_010_000,
    revokedAt: null,
    ...overrides,
  };
}

const ALLOWED_RELAY_STATUS: RelayStatusResponse = {
  allowed: true,
  enabled: true,
  portKind: "e2ee_relay",
  state: "connected",
  relayUrl: "wss://relay.example.org/ws",
  hubFingerprint: "a".repeat(64),
  connectedPeerIds: ["peer_laptop_1"],
  activePeerCount: 1,
  totalPeerCount: 1,
};

function jsonResponse(body: unknown, status = 200): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: { "content-type": "application/json" },
  });
}

beforeEach(() => {
  const w = window as unknown as { happyDOM?: { setURL?: (next: string) => void } };
  if (typeof w.happyDOM?.setURL === "function") {
    w.happyDOM.setURL(`${HUB_URL}/`);
  }
  try {
    localStorage.clear();
  } catch {
    // ignore
  }
});

afterEach(() => {
  cleanup();
  vi.restoreAllMocks();
});

describe("@nous/web Device & Relay Admin Scopes", () => {
  it("normalizes scopes and toggles admin safely without ever producing an empty scope list", () => {
    expect(normalizePeerScopes(undefined)).toEqual(["full"]);
    expect(normalizePeerScopes([])).toEqual(["full"]);
    expect(normalizePeerScopes(["full", "admin", "full"])).toEqual(["full", "admin"]);

    expect(computeToggledAdminScopes(["full"])).toEqual({
      currentScopes: ["full"],
      hasAdmin: false,
      nextScopes: ["full", "admin"],
    });
    expect(computeToggledAdminScopes(["full", "admin"])).toEqual({
      currentScopes: ["full", "admin"],
      hasAdmin: true,
      nextScopes: ["full"],
    });
    expect(computeToggledAdminScopes(["admin"])).toEqual({
      currentScopes: ["admin"],
      hasAdmin: true,
      nextScopes: ["full"],
    });
    expect(computeToggledAdminScopes(undefined)).toEqual({
      currentScopes: ["full"],
      hasAdmin: false,
      nextScopes: ["full", "admin"],
    });
  });

  it("defaults pairing Grant Admin toggle OFF (['full']) and passes ['full', 'admin'] when toggled ON", async () => {
    const ticketBodies: Array<Record<string, unknown>> = [];
    vi.spyOn(globalThis, "fetch").mockImplementation(async (input, init) => {
      const url = typeof input === "string" ? input : input instanceof URL ? input.toString() : input.url;
      if (url.endsWith("/api/v1/devices/pairing-tickets") && init?.method === "POST") {
        const parsed = JSON.parse(String(init.body ?? "{}")) as Record<string, unknown>;
        ticketBodies.push(parsed);
        return jsonResponse({
          ticket: "tkt_123",
          expiresAt: Date.now() + 60_000,
          qrPayload: {
            v: 1,
            hubName: "Home Hub",
            profile: "home",
            networkBoundary: "lan",
            directUrls: [HUB_URL],
            relay: null,
            ticket: "tkt_123",
            exp: Date.now() + 60_000,
          },
        });
      }
      if (url.endsWith("/api/v1/devices")) {
        return jsonResponse({ devices: [] });
      }
      return jsonResponse({ ok: true });
    });

    render(
      <ConfirmProvider>
        <SettingsView {...buildSettingsProps({ initialSection: "hub", initialClientDevices: [] })} />
      </ConfirmProvider>,
    );

    const toggle = screen.getByTestId("pairing-grant-admin-toggle") as HTMLInputElement;
    expect(toggle.checked).toBe(false);

    // 1. Default OFF -> POST /api/v1/devices/pairing-tickets with scopes: ["full"]
    fireEvent.click(screen.getByTestId("pair-mobile-device-btn"));
    await waitFor(() => {
      expect(ticketBodies.length).toBe(1);
    });
    expect(ticketBodies[0]).toMatchObject({ ttlSec: 60, scopes: ["full"] });

    // 2. Toggle ON -> POST /api/v1/devices/pairing-tickets with scopes: ["full", "admin"]
    fireEvent.click(toggle);
    expect(toggle.checked).toBe(true);
    fireEvent.click(screen.getByTestId("pair-mobile-device-btn"));
    await waitFor(() => {
      expect(ticketBodies.length).toBe(2);
    });
    expect(ticketBodies[1]).toMatchObject({ ttlSec: 60, scopes: ["full", "admin"] });
  });

  it("renders paired device scope badges and toggles admin scope via PATCH /api/v1/devices/:deviceId with confirmation", async () => {
    let currentDevices: ClientDeviceRecord[] = [
      makeDevice({ deviceId: "dev_active", label: "Work Phone", scopes: ["full"], status: "active" }),
      makeDevice({
        deviceId: "dev_revoked",
        label: "Old Tablet",
        scopes: ["read_only"],
        status: "revoked",
        revokedAt: 1_700_000_090_000,
      }),
    ];
    const patchCalls: Array<{ url: string; body: Record<string, unknown> }> = [];

    vi.spyOn(globalThis, "fetch").mockImplementation(async (input, init) => {
      const url = typeof input === "string" ? input : input instanceof URL ? input.toString() : input.url;
      const method = init?.method ?? "GET";
      if (url.endsWith("/api/v1/devices") && method === "GET") {
        return jsonResponse({ devices: currentDevices });
      }
      if (url.endsWith("/api/v1/devices/dev_active") && method === "PATCH") {
        const body = JSON.parse(String(init?.body ?? "{}")) as Record<string, unknown>;
        patchCalls.push({ url, body });
        const nextScopes = Array.isArray(body.scopes) ? (body.scopes as string[]) : ["full"];
        const updated = { ...currentDevices[0]!, scopes: nextScopes };
        currentDevices = [updated, currentDevices[1]!];
        return jsonResponse({ ok: true, device: updated, push: null });
      }
      return jsonResponse({ ok: true });
    });

    render(
      <ConfirmProvider>
        <SettingsView
          {...buildSettingsProps({ initialSection: "hub", initialClientDevices: currentDevices })}
        />
      </ConfirmProvider>,
    );

    // Scope badges render for active and revoked devices; revoked device has no admin toggle button
    expect(screen.getByTestId("device-scopes-dev_active").textContent).toContain("full");
    expect(screen.getByTestId("device-scopes-dev_active").textContent).not.toContain("admin");
    expect(screen.getByTestId("device-scopes-dev_revoked").textContent).toContain("read_only");
    expect(screen.queryByTestId("device-toggle-admin-dev_revoked")).toBeNull();

    const toggleBtn = screen.getByTestId("device-toggle-admin-dev_active");
    expect(toggleBtn.textContent).toContain("Grant Admin");

    // Cancel confirmation -> no PATCH
    fireEvent.click(toggleBtn);
    await waitFor(() => {
      expect(screen.getByTestId("confirm-dialog-cancel-btn")).toBeTruthy();
    });
    fireEvent.click(screen.getByTestId("confirm-dialog-cancel-btn"));
    expect(patchCalls.length).toBe(0);

    // Confirm Grant Admin -> PATCH with ["full", "admin"]
    fireEvent.click(screen.getByTestId("device-toggle-admin-dev_active"));
    await waitFor(() => {
      expect(screen.getByTestId("confirm-dialog-confirm-btn")).toBeTruthy();
    });
    fireEvent.click(screen.getByTestId("confirm-dialog-confirm-btn"));

    await waitFor(() => {
      expect(patchCalls.length).toBe(1);
    });
    expect(patchCalls[0]?.body).toEqual({ scopes: ["full", "admin"] });
    await waitFor(() => {
      expect(screen.getByTestId("device-scopes-dev_active").textContent).toContain("admin");
      expect(screen.getByTestId("device-toggle-admin-dev_active").textContent).toContain("Revoke Admin");
    });

    // Confirm Revoke Admin -> PATCH with ["full"]
    fireEvent.click(screen.getByTestId("device-toggle-admin-dev_active"));
    await waitFor(() => {
      expect(screen.getByTestId("confirm-dialog-confirm-btn")).toBeTruthy();
    });
    fireEvent.click(screen.getByTestId("confirm-dialog-confirm-btn"));

    await waitFor(() => {
      expect(patchCalls.length).toBe(2);
    });
    expect(patchCalls[1]?.body).toEqual({ scopes: ["full"] });
    await waitFor(() => {
      expect(screen.getByTestId("device-scopes-dev_active").textContent).not.toContain("admin");
      expect(screen.getByTestId("device-toggle-admin-dev_active").textContent).toContain("Grant Admin");
    });
  });

  it("renders relay peer scope badges (defaulting to ['full']) and toggles admin scope via PATCH /api/v1/relay/peers/:peerId", async () => {
    let currentPeers: RelayPeerRecord[] = [
      makeRelayPeer({ peerId: "peer_active", label: "Personal Laptop", status: "active" }),
      makeRelayPeer({
        peerId: "peer_revoked",
        label: "Old MacBook",
        scopes: ["read_only"],
        status: "revoked",
        revokedAt: 1_700_000_090_000,
      }),
    ];
    const patchCalls: Array<{ url: string; body: Record<string, unknown> }> = [];

    vi.spyOn(globalThis, "fetch").mockImplementation(async (input, init) => {
      const url = typeof input === "string" ? input : input instanceof URL ? input.toString() : input.url;
      const method = init?.method ?? "GET";
      if (url.endsWith("/api/v1/relay/status")) {
        return jsonResponse(ALLOWED_RELAY_STATUS);
      }
      if (url.endsWith("/api/v1/relay/peers") && method === "GET") {
        return jsonResponse({ peers: currentPeers });
      }
      if (url.endsWith("/api/v1/relay/peers/peer_active") && method === "PATCH") {
        const body = JSON.parse(String(init?.body ?? "{}")) as Record<string, unknown>;
        patchCalls.push({ url, body });
        const nextScopes = Array.isArray(body.scopes) ? (body.scopes as string[]) : ["full"];
        const updated = { ...currentPeers[0]!, scopes: nextScopes };
        currentPeers = [updated, currentPeers[1]!];
        return jsonResponse({ ok: true, peer: updated });
      }
      if (url.endsWith("/api/v1/hooks")) {
        return jsonResponse({ hooks: [] });
      }
      if (url.includes("/api/v1/hooks/runs")) {
        return jsonResponse({ runs: [], total: 0 });
      }
      if (url.endsWith("/api/v1/settings/provider-quota")) {
        return jsonResponse({ policy: { claudeOAuthManualCheckEnabled: false } });
      }
      return jsonResponse({ providers: [], ok: true });
    });

    render(
      <ConfirmProvider>
        <SettingsView
          {...buildSettingsProps({
            initialSection: "advanced",
            initialRelayStatus: ALLOWED_RELAY_STATUS,
            initialRelayPeers: currentPeers,
          })}
        />
      </ConfirmProvider>,
    );

    // Absent scopes defaults to ["full"]
    expect(screen.getByTestId("relay-peer-scopes-peer_active").textContent).toContain("full");
    expect(screen.getByTestId("relay-peer-scopes-peer_active").textContent).not.toContain("admin");
    expect(screen.getByTestId("relay-peer-scopes-peer_revoked").textContent).toContain("read_only");
    expect(screen.queryByTestId("relay-peer-toggle-admin-peer_revoked")).toBeNull();

    // Grant Admin
    const toggleBtn = screen.getByTestId("relay-peer-toggle-admin-peer_active");
    expect(toggleBtn.textContent).toContain("Grant Admin");
    fireEvent.click(toggleBtn);
    await waitFor(() => {
      expect(screen.getByTestId("confirm-dialog-confirm-btn")).toBeTruthy();
    });
    fireEvent.click(screen.getByTestId("confirm-dialog-confirm-btn"));

    await waitFor(() => {
      expect(patchCalls.length).toBe(1);
    });
    expect(patchCalls[0]?.body).toEqual({ scopes: ["full", "admin"] });
    await waitFor(() => {
      expect(screen.getByTestId("relay-peer-scopes-peer_active").textContent).toContain("admin");
      expect(screen.getByTestId("relay-peer-toggle-admin-peer_active").textContent).toContain("Revoke Admin");
    });

    // Revoke Admin
    fireEvent.click(screen.getByTestId("relay-peer-toggle-admin-peer_active"));
    await waitFor(() => {
      expect(screen.getByTestId("confirm-dialog-confirm-btn")).toBeTruthy();
    });
    fireEvent.click(screen.getByTestId("confirm-dialog-confirm-btn"));

    await waitFor(() => {
      expect(patchCalls.length).toBe(2);
    });
    expect(patchCalls[1]?.body).toEqual({ scopes: ["full"] });
    await waitFor(() => {
      expect(screen.getByTestId("relay-peer-scopes-peer_active").textContent).not.toContain("admin");
      expect(screen.getByTestId("relay-peer-toggle-admin-peer_active").textContent).toContain("Grant Admin");
    });
  });
});
