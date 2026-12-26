import { describe, expect, it } from "vitest";
import { defaultHubBaseUrl } from "./api.js";
import {
  collectLocalWebPrefs,
  confirmWebBundleBoot,
  getWebBundleStatus,
  resetWebBundleToBuiltin,
  restoreWebPrefsFromBridge,
  saveWebPrefsBridge,
  setWebBundleFollowHub,
  syncHubWebBundle,
  takeWebPrefsBridge,
  UPDATER_ENDPOINT_STORAGE_KEY,
  type WebBundleStatus,
} from "./tauri-bridge.js";

interface MockWindow {
  __TAURI_INTERNALS__?: {
    invoke?: (cmd: string, args?: Record<string, unknown>) => Promise<unknown>;
  };
  localStorage?: {
    getItem: (k: string) => string | null;
    setItem: (k: string, v: string) => void;
    removeItem: (k: string) => void;
  };
  location?: {
    protocol: string;
    hostname: string;
    origin: string;
  };
}

function makeMockStorage(initial: Record<string, string> = {}) {
  const map = new Map<string, string>(Object.entries(initial));
  return {
    map,
    storage: {
      getItem: (k: string) => map.get(k) ?? null,
      setItem: (k: string, v: string) => {
        map.set(k, v);
      },
      removeItem: (k: string) => {
        map.delete(k);
      },
    },
  };
}

const SAMPLE_STATUS: WebBundleStatus = {
  source: "hub",
  builtinVersion: "0.7.4",
  followHub: true,
  activeBundleId: "a".repeat(64),
  activeShortId: "a".repeat(12),
  activeHubUrl: "http://127.0.0.1:8787",
  activeHubVersion: "0.7.5",
  activeBuiltAt: "2026-12-26T04:00:00Z",
  activeFileCount: 8,
  activeTotalBytes: 123456,
  lastSyncedAt: "2026-12-26T04:01:00Z",
  lastRollbackReason: null,
  lastRollbackAt: null,
  pendingBootConfirm: false,
  cachedBundleCount: 1,
};

describe("Desktop Web-Bundle hot-reload tauri-bridge & cross-origin prefs", () => {
  it("degrades gracefully to no-ops outside Tauri desktop", async () => {
    const g = globalThis as unknown as { window?: MockWindow };
    const prevWindow = g.window;
    g.window = {
      localStorage: makeMockStorage().storage,
      location: { protocol: "https:", hostname: "cockpit.example.test", origin: "https://cockpit.example.test" },
    };

    try {
      expect(await getWebBundleStatus()).toBeNull();
      expect(await confirmWebBundleBoot()).toBeNull();
      expect(await setWebBundleFollowHub(true)).toBeNull();
      expect(await resetWebBundleToBuiltin()).toBeNull();
      expect(await saveWebPrefsBridge({ nous_cockpit_theme: "dark" })).toBe(0);
      expect(await takeWebPrefsBridge()).toEqual({});
      expect(await syncHubWebBundle("http://127.0.0.1:8787")).toEqual({
        status: "unavailable",
        reloaded: false,
        message: "仅桌面客户端支持从 Hub 热载前端界面",
        bundleStatus: null,
      });
    } finally {
      if (prevWindow === undefined) delete g.window;
      else g.window = prevWindow;
    }
  });

  it("snapshots non-secret localStorage prefs before sync/reset and restores them across origins", async () => {
    const g = globalThis as unknown as { window?: MockWindow };
    const prevWindow = g.window;
    const calls: Array<{ cmd: string; args?: Record<string, unknown> }> = [];
    let stashedPrefs: Record<string, string> = {};

    const originA = makeMockStorage({
      nous_hub_base_url: "http://192.0.2.10:8787",
      nous_saved_hubs_v1: JSON.stringify([{ id: "1", name: "Dev Hub", hubUrl: "http://192.0.2.10:8787" }]),
      nous_panel_sizes_v1: JSON.stringify({ sidebarPx: 280, inspectorPx: 420 }),
      nous_cockpit_theme: "dark",
      [UPDATER_ENDPOINT_STORAGE_KEY]: "http://mirror.local/latest.json",
      // Non-allowlisted / sensitive keys must never be collected
      nous_hub_api_token: "secret_must_never_bridge",
      unrelated_key: "ignore_me",
    });

    const invoke = async (cmd: string, args?: Record<string, unknown>) => {
      calls.push({ cmd, args });
      if (cmd === "save_web_prefs_bridge") {
        stashedPrefs = { ...((args?.entries as Record<string, string>) ?? {}) };
        return Object.keys(stashedPrefs).length;
      }
      if (cmd === "take_web_prefs_bridge") {
        const out = stashedPrefs;
        stashedPrefs = {};
        return out;
      }
      if (cmd === "sync_hub_web_bundle") {
        return {
          status: "updated",
          reloaded: true,
          message: "ok",
          bundleStatus: SAMPLE_STATUS,
        };
      }
      if (cmd === "reset_web_bundle_to_builtin") {
        return { ...SAMPLE_STATUS, source: "builtin", followHub: false, activeBundleId: null };
      }
      if (cmd === "set_web_bundle_follow_hub") {
        return { ...SAMPLE_STATUS, followHub: Boolean(args?.enabled) };
      }
      if (cmd === "confirm_web_bundle_boot" || cmd === "get_web_bundle_status") {
        return SAMPLE_STATUS;
      }
      return undefined;
    };

    g.window = {
      __TAURI_INTERNALS__: { invoke },
      localStorage: originA.storage,
    };

    try {
      const collected = collectLocalWebPrefs();
      expect(Object.keys(collected).sort()).toEqual([
        "nous.updaterEndpoint",
        "nous_cockpit_theme",
        "nous_hub_base_url",
        "nous_panel_sizes_v1",
        "nous_saved_hubs_v1",
      ]);
      expect(collected).not.toHaveProperty("nous_hub_api_token");
      expect(collected).not.toHaveProperty("unrelated_key");

      // Sync automatically saves prefs bridge BEFORE invoking sync_hub_web_bundle
      const syncRes = await syncHubWebBundle("http://192.0.2.10:8787/", "tok_123", true);
      expect(syncRes.status).toBe("updated");
      expect(syncRes.reloaded).toBe(true);
      expect(calls[0]?.cmd).toBe("save_web_prefs_bridge");
      expect(calls[1]).toEqual({
        cmd: "sync_hub_web_bundle",
        args: { hubUrl: "http://192.0.2.10:8787", token: "tok_123", forceReload: true },
      });

      // Simulate fresh `nous-app://localhost` origin with empty localStorage restoring bridged prefs
      const originB = makeMockStorage();
      g.window = {
        __TAURI_INTERNALS__: { invoke },
        localStorage: originB.storage,
      };
      const restored = await restoreWebPrefsFromBridge();
      expect(restored.nous_hub_base_url).toBe("http://192.0.2.10:8787");
      expect(originB.map.get("nous_hub_base_url")).toBe("http://192.0.2.10:8787");
      expect(originB.map.get("nous_cockpit_theme")).toBe("dark");
      expect(originB.map.get(UPDATER_ENDPOINT_STORAGE_KEY)).toBe("http://mirror.local/latest.json");

      // Confirm boot, toggle followHub, and reset to builtin
      expect((await confirmWebBundleBoot())?.source).toBe("hub");
      expect((await setWebBundleFollowHub(false))?.followHub).toBe(false);
      const resetStatus = await resetWebBundleToBuiltin();
      expect(resetStatus?.source).toBe("builtin");
      expect(calls.at(-2)?.cmd).toBe("save_web_prefs_bridge");
      expect(calls.at(-1)?.cmd).toBe("reset_web_bundle_to_builtin");
    } finally {
      if (prevWindow === undefined) delete g.window;
      else g.window = prevWindow;
    }
  });

  it("defaultHubBaseUrl never mistakes Windows tauri.localhost or nous-app.localhost for a Hub URL", () => {
    const g = globalThis as unknown as { window?: MockWindow };
    const prevWindow = g.window;
    try {
      for (const pseudoHost of ["tauri.localhost", "nous-app.localhost"]) {
        g.window = {
          localStorage: makeMockStorage().storage,
          location: {
            protocol: "http:",
            hostname: pseudoHost,
            origin: `http://${pseudoHost}`,
          },
        };
        expect(defaultHubBaseUrl()).toBe("http://127.0.0.1:8787");
      }

      // Standard LAN Web PWA still defaults to window.location.origin
      g.window = {
        localStorage: makeMockStorage().storage,
        location: {
          protocol: "http:",
          hostname: "192.0.2.50",
          origin: "http://192.0.2.50:8787",
        },
      };
      expect(defaultHubBaseUrl()).toBe("http://192.0.2.50:8787");
    } finally {
      if (prevWindow === undefined) delete g.window;
      else g.window = prevWindow;
    }
  });
});
