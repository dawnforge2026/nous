import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { renderToStaticMarkup } from "react-dom/server";
import { createElement } from "react";
import {
  clearObservedProxyTransports,
  getLastObservedProxyTransport,
  hubFetch,
  loadSavedHubs,
  saveSavedHub,
  type SavedHubBookmark,
} from "./lib/api.js";
import {
  bookmarkMatchesHubUrl,
  isDualEndpointBookmark,
  parseProxyTransportHeader,
  probeLanHubEndpoint,
  resolveBestHubEndpoint,
} from "./lib/hub-endpoint-resolver.js";
import { HubSwitcherPopover } from "./components/layout/HubSwitcherPopover.js";
import { ConnectHubScreen } from "./components/ConnectHubScreen.js";
import { ConfirmProvider } from "./components/ConfirmDialog.js";
import { HubAndFederationSettingsSection } from "./views/settings/HubAndFederationSettingsSection.js";

function createMemoryStorage(): Storage {
  const map = new Map<string, string>();
  return {
    get length() {
      return map.size;
    },
    clear() {
      map.clear();
    },
    getItem(key: string) {
      return map.has(key) ? map.get(key)! : null;
    },
    key(index: number) {
      return Array.from(map.keys())[index] ?? null;
    },
    removeItem(key: string) {
      map.delete(key);
    },
    setItem(key: string, value: string) {
      map.set(key, String(value));
    },
  };
}

describe("Web/Desktop Dual-Endpoint Hub Bookmarks & LAN/Relay Auto-Failover", () => {
  const origWindow = globalThis.window;
  const origFetch = globalThis.fetch;

  beforeEach(() => {
    clearObservedProxyTransports();
    const localStorage = createMemoryStorage();
    vi.stubGlobal("window", {
      localStorage,
      location: { origin: "http://localhost:5173" },
    });
  });

  afterEach(() => {
    vi.unstubAllGlobals();
    if (origWindow !== undefined) {
      globalThis.window = origWindow;
    }
    if (origFetch !== undefined) {
      globalThis.fetch = origFetch;
    }
  });

  it("preserves 100% backward compatibility with legacy single-URL SavedHubBookmark entries and retains dual-endpoint fields on update", () => {
    const legacy = [
      {
        id: "hub_legacy",
        name: "Legacy Hub",
        hubUrl: "http://127.0.0.1:8787/",
        profile: "work",
        lastConnectedAt: 1000,
      },
    ];
    window.localStorage.setItem("nous_saved_hubs_v1", JSON.stringify(legacy));

    const loaded = loadSavedHubs();
    expect(loaded).toHaveLength(1);
    expect(loaded[0]).toEqual({
      id: "hub_legacy",
      name: "Legacy Hub",
      hubUrl: "http://127.0.0.1:8787",
      profile: "work",
      lastConnectedAt: 1000,
    });
    expect(isDualEndpointBookmark(loaded[0])).toBe(false);

    // Save a dual-endpoint bookmark
    const afterSave = saveSavedHub({
      name: "Home Hub",
      hubUrl: "http://127.0.0.1:18787/",
      lanUrl: "http://192.168.1.50:8787/",
      fallbackUrl: "http://127.0.0.1:18787/",
      hubFingerprint: "a".repeat(64),
      profile: "home",
    });
    const dual = afterSave.find((b) => b.name === "Home Hub");
    expect(dual).toBeDefined();
    expect(dual?.lanUrl).toBe("http://192.168.1.50:8787");
    expect(dual?.fallbackUrl).toBe("http://127.0.0.1:18787");
    expect(dual?.hubFingerprint).toBe("a".repeat(64));
    expect(isDualEndpointBookmark(dual)).toBe(true);
    expect(bookmarkMatchesHubUrl(dual, "http://192.168.1.50:8787")).toBe(true);
    expect(bookmarkMatchesHubUrl(dual, "http://127.0.0.1:18787")).toBe(true);

    // Updating lastConnectedAt via hubUrl or lanUrl must NOT wipe lanUrl/fallbackUrl/hubFingerprint
    const afterReconnect = saveSavedHub({
      name: "Home Hub",
      hubUrl: "http://192.168.1.50:8787",
      lastConnectedAt: 2000,
    });
    const updatedDual = afterReconnect.find((b) => b.id === dual!.id);
    expect(updatedDual?.lanUrl).toBe("http://192.168.1.50:8787");
    expect(updatedDual?.fallbackUrl).toBe("http://127.0.0.1:18787");
    expect(updatedDual?.hubFingerprint).toBe("a".repeat(64));
    expect(updatedDual?.lastConnectedAt).toBe(2000);
  });

  it("resolveBestHubEndpoint selects LAN when reachable & fingerprint matches, rejects spoofed fingerprint, and falls back to Relay on unreachable/timeout", async () => {
    const expectedFp = "f".repeat(64);
    const bookmark: SavedHubBookmark = {
      id: "hub_home",
      name: "Home Hub",
      hubUrl: "http://127.0.0.1:18787",
      lanUrl: "http://192.168.1.50:8787",
      fallbackUrl: "http://127.0.0.1:18787",
      hubFingerprint: expectedFp,
    };

    // 1. Reachable LAN + matching hubFingerprint -> LAN
    const okFetch = vi.fn(async (url: string | URL | Request) => {
      expect(String(url)).toBe("http://192.168.1.50:8787/api/v1/bootstrap");
      return new Response(JSON.stringify({ authenticated: true, hubFingerprint: expectedFp }), {
        status: 200,
        headers: { "content-type": "application/json" },
      });
    }) as unknown as typeof fetch;

    const lanResult = await resolveBestHubEndpoint(bookmark, {
      token: "tok_home",
      fetchImpl: okFetch,
    });
    expect(lanResult).toMatchObject({
      url: "http://192.168.1.50:8787",
      transport: "lan",
      probedLan: true,
      lanReachable: true,
      hubFingerprint: expectedFp,
    });

    // 2. Spoofed LAN IP returning different hubFingerprint -> rejected, falls back to Relay
    const spoofFetch = vi.fn(async () => {
      return new Response(
        JSON.stringify({ authenticated: true, hubFingerprint: "0".repeat(64) }),
        { status: 200, headers: { "content-type": "application/json" } },
      );
    }) as unknown as typeof fetch;

    const spoofResult = await resolveBestHubEndpoint(bookmark, {
      token: "tok_home",
      fetchImpl: spoofFetch,
    });
    expect(spoofResult).toMatchObject({
      url: "http://127.0.0.1:18787",
      transport: "relay",
      probedLan: true,
      lanReachable: false,
      reason: "fingerprint_mismatch",
    });

    // 3. Unreachable LAN -> falls back cleanly to Relay
    const failFetch = vi.fn(async () => {
      throw new Error("EHOSTUNREACH");
    }) as unknown as typeof fetch;

    const fallbackResult = await resolveBestHubEndpoint(bookmark, {
      token: "tok_home",
      fetchImpl: failFetch,
    });
    expect(fallbackResult).toMatchObject({
      url: "http://127.0.0.1:18787",
      transport: "relay",
      probedLan: true,
      lanReachable: false,
      reason: "unreachable",
    });

    // 4. Unauthenticated /health probe when no token or expectedFingerprint is configured
    const healthFetch = vi.fn(async (url: string | URL | Request) => {
      expect(String(url)).toBe("http://192.168.1.50:8787/health");
      return new Response(JSON.stringify({ ok: true }), { status: 200 });
    }) as unknown as typeof fetch;
    const healthProbe = await probeLanHubEndpoint("http://192.168.1.50:8787", {
      fetchImpl: healthFetch,
    });
    expect(healthProbe).toMatchObject({ reachable: true, verified: true, reason: "ok" });
  });

  it("reads x-nous-proxy-transport headers via hubFetch to distinguish direct (LAN) vs relay proxy transport", async () => {
    expect(parseProxyTransportHeader("direct")).toBe("lan");
    expect(parseProxyTransportHeader("relay")).toBe("relay");
    expect(parseProxyTransportHeader("unknown")).toBeNull();

    let observedFromCallback: string | null = null;
    vi.stubGlobal(
      "fetch",
      vi.fn(async () => {
        return new Response(JSON.stringify({ ok: true }), {
          status: 200,
          headers: {
            "content-type": "application/json",
            "x-nous-proxy-transport": "direct",
          },
        });
      }),
    );

    await hubFetch<{ ok: boolean }>("http://127.0.0.1:18787", "/api/v1/bootstrap", {
      onResponseHeaders: (headers) => {
        observedFromCallback = headers.get("x-nous-proxy-transport");
      },
    });
    expect(observedFromCallback).toBe("direct");
    expect(getLastObservedProxyTransport("http://127.0.0.1:18787")).toBe("lan");

    vi.stubGlobal(
      "fetch",
      vi.fn(async () => {
        return new Response(JSON.stringify({ ok: true }), {
          status: 200,
          headers: {
            "content-type": "application/json",
            "x-nous-proxy-transport": "relay",
          },
        });
      }),
    );
    await hubFetch<{ ok: boolean }>("http://127.0.0.1:18787", "/api/v1/bootstrap");
    expect(getLastObservedProxyTransport("http://127.0.0.1:18787")).toBe("relay");
  });

  it("renders LAN/Relay badges and optional dual-endpoint fields cleanly in HubSwitcherPopover, ConnectHubScreen, and Settings", () => {
    const dualBookmark: SavedHubBookmark = {
      id: "bm_home",
      name: "Home Hub",
      hubUrl: "http://127.0.0.1:18787",
      lanUrl: "http://192.168.1.50:8787",
      fallbackUrl: "http://127.0.0.1:18787",
    };

    // HubSwitcherPopover trigger shows LAN badge when hubTransport="lan"
    const lanSwitcherHtml = renderToStaticMarkup(
      createElement(HubSwitcherPopover, {
        open: false,
        onOpenChange: () => {},
        hubUrl: "http://192.168.1.50:8787",
        activeProfile: "home",
        switchingHub: false,
        hubNetworkKind: "private_lan",
        hubTransport: "lan",
        localProfiles: [],
        savedHubs: [dualBookmark],
        onConnectLocalProfile: async () => {},
        onConnectSavedHub: async () => {},
        onOpenSettings: () => {},
        onDisconnect: async () => {},
      }),
    );
    expect(lanSwitcherHtml).toContain('data-testid="hub-transport-badge"');
    expect(lanSwitcherHtml).toContain('data-transport="lan"');
    expect(lanSwitcherHtml).toContain(">LAN<");

    // HubSwitcherPopover trigger shows Relay badge when hubTransport="relay"
    const relaySwitcherHtml = renderToStaticMarkup(
      createElement(HubSwitcherPopover, {
        open: false,
        onOpenChange: () => {},
        hubUrl: "http://127.0.0.1:18787",
        activeProfile: "home",
        switchingHub: false,
        hubNetworkKind: "local",
        hubTransport: "relay",
        canReprobeLan: true,
        onReprobeLan: () => {},
        localProfiles: [],
        savedHubs: [dualBookmark],
        onConnectLocalProfile: async () => {},
        onConnectSavedHub: async () => {},
        onOpenSettings: () => {},
        onDisconnect: async () => {},
      }),
    );
    expect(relaySwitcherHtml).toContain('data-testid="hub-transport-badge"');
    expect(relaySwitcherHtml).toContain('data-transport="relay"');
    expect(relaySwitcherHtml).toContain(">Relay<");

    // Plain single-URL Hub omits transport badge to avoid clutter
    const plainSwitcherHtml = renderToStaticMarkup(
      createElement(HubSwitcherPopover, {
        open: false,
        onOpenChange: () => {},
        hubUrl: "http://127.0.0.1:8787",
        activeProfile: "work",
        switchingHub: false,
        hubNetworkKind: "local",
        hubTransport: null,
        localProfiles: [],
        savedHubs: [],
        onConnectLocalProfile: async () => {},
        onConnectSavedHub: async () => {},
        onOpenSettings: () => {},
        onDisconnect: async () => {},
      }),
    );
    expect(plainSwitcherHtml).not.toContain('data-testid="hub-transport-badge"');

    // ConnectHubScreen shows dual-endpoint toggle and dual-endpoint bookmark hint
    const connectHtml = renderToStaticMarkup(
      createElement(ConnectHubScreen, {
        hubUrl: "http://127.0.0.1:18787",
        mode: "auth_required",
        errorDetail: null,
        connecting: false,
        theme: "light",
        isDesktop: false,
        localProfiles: [],
        savedHubs: [dualBookmark],
        onToggleTheme: () => {},
        onChangeHubUrl: () => {},
        onSubmitAuth: async () => {},
        onRetryConnection: async () => {},
        onConnectLocalProfile: async () => {},
        onConnectSavedHub: async () => {},
        onRemoveSavedHub: () => {},
      }),
    );
    expect(connectHtml).toContain('data-testid="toggle-dual-endpoint-fields"');
    expect(connectHtml).toContain('data-testid="connect-hub-lan-url"');
    expect(connectHtml).toContain('data-testid="connect-hub-fallback-url"');
    expect(connectHtml).toContain("LAN/Relay");

    // Settings Hub section shows Relay badge + Re-probe LAN button + dual-endpoint bookmark display
    const settingsHubHtml = renderToStaticMarkup(
      createElement(
        ConfirmProvider,
        null,
        createElement(HubAndFederationSettingsSection, {
          hubUrl: "http://127.0.0.1:18787",
          activeProfile: "home",
          hubTransport: "relay",
          canReprobeLan: true,
          reprobingLan: false,
          onReprobeLan: () => {},
          networkKind: "local",
          urlDraft: "http://127.0.0.1:18787",
          normalizedCurrentHub: "http://127.0.0.1:18787",
          probingHubUrl: false,
          isDesktop: false,
          localProfiles: [],
          savedHubs: [dualBookmark],
          addingBookmark: false,
          bookmarkFormSlot: null,
          clientDevices: [],
          devicesLoading: false,
          deviceRevokingId: null,
          deviceUpdatingAdminId: null,
          pairingGrantAdmin: false,
          pairingTicket: null,
          pairingTicketBusy: false,
          pairingSecondsLeft: 0,
          pairingUriCopied: false,
          onChangeUrlDraft: () => {},
          onSaveUrl: () => {},
          onConnectLocalProfile: async () => {},
          onToggleAddBookmark: () => {},
          onConnectSavedHub: async () => {},
          onRemoveBookmark: () => {},
          onChangePairingGrantAdmin: () => {},
          onGeneratePairingTicket: () => {},
          onRefreshClientDevices: () => {},
          onClosePairingTicket: () => {},
          onCopyPairingUri: () => {},
          onToggleClientDeviceAdmin: () => {},
          onRevokeClientDevice: () => {},
        }),
      ),
    );
    expect(settingsHubHtml).toContain('data-testid="settings-hub-transport-badge"');
    expect(settingsHubHtml).toContain('data-transport="relay"');
    expect(settingsHubHtml).toContain('data-testid="settings-reprobe-lan-btn"');
    expect(settingsHubHtml).toContain("LAN: http://192.168.1.50:8787");
  });
});
