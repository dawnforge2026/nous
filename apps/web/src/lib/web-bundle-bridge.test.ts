import { readFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { describe, expect, it, vi } from "vitest";
import { defaultHubBaseUrl } from "./api.js";
import {
  checkLocalBinaryUpdate,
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
  type LocalBinaryUpdateStatus,
  type SyncWebBundleResult,
  type WebBundleStatus,
} from "./tauri-bridge.js";
import {
  LOCAL_BINARY_CHECK_THROTTLE_MS,
  resolveUpdateBannerMode,
  shouldRunLocalBinaryCheck,
} from "../components/UpdateBanner.js";
import {
  WEB_BUNDLE_FAILURE_BACKOFF_MS,
  WEB_BUNDLE_FOREGROUND_THROTTLE_MS,
  WebBundleAutoSyncController,
} from "./web-bundle-sync.js";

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

describe("Live followHub WebBundleAutoSyncController", () => {
  const HUB_URL = "http://127.0.0.1:8787";
  const BUNDLE_A = "a".repeat(64);
  const BUNDLE_B = "b".repeat(64);
  const BUNDLE_C = "c".repeat(64);

  it("triggers sync when bootstrap.webBundleId differs from activeBundleId and short-circuits when already up to date", async () => {
    const controller = new WebBundleAutoSyncController();
    const syncFn = vi.fn(async (): Promise<SyncWebBundleResult> => ({
      status: "updated",
      reloaded: true,
      message: "Updated to bundle B",
      bundleStatus: { ...SAMPLE_STATUS, activeBundleId: BUNDLE_B, activeShortId: BUNDLE_B.slice(0, 12) },
    }));

    // Same bundleId as currently active Hub bundle -> short-circuits with zero IPC calls
    const sameRes = await controller.check(
      HUB_URL,
      {
        trigger: "bootstrap",
        remoteBundleId: BUNDLE_A,
        activeStatus: SAMPLE_STATUS,
        hasUnsavedDrafts: false,
        now: 1_000,
      },
      syncFn,
    );
    expect(sameRes).toEqual({ kind: "skipped", reason: "up_to_date" });
    expect(syncFn).not.toHaveBeenCalled();

    // Newer bundleId reported by bootstrap -> triggers sync immediately!
    const mismatchRes = await controller.check(
      `${HUB_URL}/`,
      {
        trigger: "bootstrap",
        remoteBundleId: BUNDLE_B,
        token: "tok_live",
        activeStatus: SAMPLE_STATUS,
        hasUnsavedDrafts: false,
        now: 2_000,
      },
      syncFn,
    );
    expect(mismatchRes.kind).toBe("synced");
    expect(syncFn).toHaveBeenCalledTimes(1);
    expect(syncFn).toHaveBeenCalledWith(HUB_URL, "tok_live", false);

    // followHub disabled -> skipped cleanly
    const disabledRes = await controller.check(
      HUB_URL,
      {
        trigger: "bootstrap",
        remoteBundleId: BUNDLE_C,
        activeStatus: { ...SAMPLE_STATUS, followHub: false },
        hasUnsavedDrafts: false,
        now: 3_000,
      },
      syncFn,
    );
    expect(disabledRes).toEqual({ kind: "skipped", reason: "follow_hub_disabled" });
    expect(syncFn).toHaveBeenCalledTimes(1);
  });

  it("re-checks on reconnect even when older Hubs omit bootstrap.webBundleId, and throttles foreground probes to 60s", async () => {
    const controller = new WebBundleAutoSyncController();
    const syncFn = vi.fn(async (): Promise<SyncWebBundleResult> => ({
      status: "up_to_date",
      reloaded: false,
      message: "Already latest",
      bundleStatus: SAMPLE_STATUS,
    }));

    // Reconnect against older Hub (remoteBundleId omitted) -> still runs sync check
    const rec1 = await controller.check(
      HUB_URL,
      {
        trigger: "reconnect",
        remoteBundleId: undefined,
        activeStatus: SAMPLE_STATUS,
        hasUnsavedDrafts: false,
        now: 10_000,
      },
      syncFn,
    );
    expect(rec1.kind).toBe("synced");
    expect(syncFn).toHaveBeenCalledTimes(1);

    // Foreground visibility/focus check runs once, then throttles within 60s window
    const fg1 = await controller.check(
      HUB_URL,
      {
        trigger: "foreground",
        activeStatus: SAMPLE_STATUS,
        hasUnsavedDrafts: false,
        now: 20_000,
      },
      syncFn,
    );
    expect(fg1.kind).toBe("synced");
    expect(syncFn).toHaveBeenCalledTimes(2);

    const fgThrottled = await controller.check(
      HUB_URL,
      {
        trigger: "foreground",
        activeStatus: SAMPLE_STATUS,
        hasUnsavedDrafts: false,
        now: 20_000 + WEB_BUNDLE_FOREGROUND_THROTTLE_MS - 1,
      },
      syncFn,
    );
    expect(fgThrottled).toEqual({ kind: "skipped", reason: "throttled" });
    expect(syncFn).toHaveBeenCalledTimes(2);

    // After 60s throttle elapses, foreground probe runs again
    const fg2 = await controller.check(
      HUB_URL,
      {
        trigger: "foreground",
        activeStatus: SAMPLE_STATUS,
        hasUnsavedDrafts: false,
        now: 20_000 + WEB_BUNDLE_FOREGROUND_THROTTLE_MS,
      },
      syncFn,
    );
    expect(fg2.kind).toBe("synced");
    expect(syncFn).toHaveBeenCalledTimes(3);
  });

  it("enforces in-flight mutual exclusion and per-(hubUrl, remoteBundleId) 60s failure/unavailable backoff", async () => {
    const controller = new WebBundleAutoSyncController();

    // 1. In-flight guard prevents overlapping concurrent sync calls
    let resolvePending!: (value: SyncWebBundleResult) => void;
    const inflightSync = vi.fn(
      () =>
        new Promise<SyncWebBundleResult>((resolve) => {
          resolvePending = resolve;
        }),
    );

    const p1 = controller.check(
      HUB_URL,
      {
        trigger: "bootstrap",
        remoteBundleId: BUNDLE_B,
        activeStatus: SAMPLE_STATUS,
        hasUnsavedDrafts: false,
        now: 1_000,
      },
      inflightSync,
    );
    expect(controller.isInFlight()).toBe(true);

    const p2 = await controller.check(
      HUB_URL,
      {
        trigger: "bootstrap",
        remoteBundleId: BUNDLE_B,
        activeStatus: SAMPLE_STATUS,
        hasUnsavedDrafts: false,
        now: 1_050,
      },
      inflightSync,
    );
    expect(p2).toEqual({ kind: "skipped", reason: "in_flight" });

    resolvePending({
      status: "unavailable",
      reloaded: false,
      message: "Hub does not expose web bundle",
      bundleStatus: SAMPLE_STATUS,
    });
    const res1 = await p1;
    expect(res1.kind).toBe("synced");
    expect(controller.isInFlight()).toBe(false);

    // 2. Unavailable / failed sync applies 60s backoff for the SAME (hubUrl, remoteBundleId)
    const failingSync = vi.fn(async () => {
      throw new Error("network reset");
    });
    const backedOff = await controller.check(
      HUB_URL,
      {
        trigger: "bootstrap",
        remoteBundleId: BUNDLE_B,
        activeStatus: SAMPLE_STATUS,
        hasUnsavedDrafts: false,
        now: 1_000 + WEB_BUNDLE_FAILURE_BACKOFF_MS - 1,
      },
      failingSync,
    );
    expect(backedOff).toEqual({ kind: "skipped", reason: "backoff" });
    expect(failingSync).not.toHaveBeenCalled();

    // 3. A brand-new remoteBundleId C bypasses B's backoff immediately!
    const failC = await controller.check(
      HUB_URL,
      {
        trigger: "bootstrap",
        remoteBundleId: BUNDLE_C,
        activeStatus: SAMPLE_STATUS,
        hasUnsavedDrafts: false,
        now: 5_000,
      },
      failingSync,
    );
    expect(failC).toEqual({ kind: "failed", error: "network reset" });
    expect(failingSync).toHaveBeenCalledTimes(1);

    // Retrying C within 60s is backed off, and after 60s succeeds again
    const backedOffC = await controller.check(
      HUB_URL,
      {
        trigger: "bootstrap",
        remoteBundleId: BUNDLE_C,
        activeStatus: SAMPLE_STATUS,
        hasUnsavedDrafts: false,
        now: 5_000 + WEB_BUNDLE_FAILURE_BACKOFF_MS - 1,
      },
      failingSync,
    );
    expect(backedOffC).toEqual({ kind: "skipped", reason: "backoff" });

    const okSync = vi.fn(async (): Promise<SyncWebBundleResult> => ({
      status: "updated",
      reloaded: true,
      message: "Updated to C",
      bundleStatus: { ...SAMPLE_STATUS, activeBundleId: BUNDLE_C },
    }));
    const afterBackoff = await controller.check(
      HUB_URL,
      {
        trigger: "bootstrap",
        remoteBundleId: BUNDLE_C,
        activeStatus: SAMPLE_STATUS,
        hasUnsavedDrafts: false,
        now: 5_000 + WEB_BUNDLE_FAILURE_BACKOFF_MS,
      },
      okSync,
    );
    expect(afterBackoff.kind).toBe("synced");
    expect(okSync).toHaveBeenCalledTimes(1);
  });

  it("suppresses automatic reload when editor drafts are dirty, deduplicates toast notifications, and syncs once drafts are clean or user clicks reload", async () => {
    const controller = new WebBundleAutoSyncController();
    const syncFn = vi.fn(async (): Promise<SyncWebBundleResult> => ({
      status: "updated",
      reloaded: true,
      message: "Reloaded to B",
      bundleStatus: { ...SAMPLE_STATUS, activeBundleId: BUNDLE_B },
    }));

    // 1. Dirty drafts suppress automatic reload and emit shouldNotify: true once
    const deferred1 = await controller.check(
      HUB_URL,
      {
        trigger: "bootstrap",
        remoteBundleId: BUNDLE_B,
        activeStatus: SAMPLE_STATUS,
        hasUnsavedDrafts: true,
        now: 1_000,
      },
      syncFn,
    );
    expect(deferred1).toEqual({
      kind: "deferred_dirty_drafts",
      hubUrl: HUB_URL,
      remoteBundleId: BUNDLE_B,
      shouldNotify: true,
    });
    expect(syncFn).not.toHaveBeenCalled();
    expect(controller.getPendingDeferredUpdate(HUB_URL)).toEqual({
      hubUrl: HUB_URL,
      remoteBundleId: BUNDLE_B,
    });

    // 2. Repeated bootstrap for same bundleId while still dirty does NOT spam duplicate toast
    const deferred2 = await controller.check(
      HUB_URL,
      {
        trigger: "bootstrap",
        remoteBundleId: BUNDLE_B,
        activeStatus: SAMPLE_STATUS,
        hasUnsavedDrafts: true,
        now: 2_000,
      },
      syncFn,
    );
    expect(deferred2).toEqual({
      kind: "deferred_dirty_drafts",
      hubUrl: HUB_URL,
      remoteBundleId: BUNDLE_B,
      shouldNotify: false,
    });
    expect(syncFn).not.toHaveBeenCalled();

    // 3. Explicit one-click reload action (`ignoreDirtyDrafts: true`) proceeds immediately
    const forced = await controller.check(
      HUB_URL,
      {
        trigger: "manual",
        remoteBundleId: BUNDLE_B,
        activeStatus: SAMPLE_STATUS,
        hasUnsavedDrafts: true,
        ignoreDirtyDrafts: true,
        now: 3_000,
      },
      syncFn,
    );
    expect(forced.kind).toBe("synced");
    expect(syncFn).toHaveBeenCalledTimes(1);
    expect(controller.getPendingDeferredUpdate(HUB_URL)).toBeNull();

    // 4. Deferred update also flushes seamlessly once drafts become clean (`hasUnsavedDrafts: false`)
    await controller.check(
      HUB_URL,
      {
        trigger: "bootstrap",
        remoteBundleId: BUNDLE_C,
        activeStatus: SAMPLE_STATUS,
        hasUnsavedDrafts: true,
        now: 4_000,
      },
      syncFn,
    );
    expect(controller.getPendingDeferredUpdate(HUB_URL)?.remoteBundleId).toBe(BUNDLE_C);

    const flushed = await controller.check(
      HUB_URL,
      {
        trigger: "bootstrap",
        remoteBundleId: BUNDLE_C,
        activeStatus: SAMPLE_STATUS,
        hasUnsavedDrafts: false,
        now: 5_000,
      },
      syncFn,
    );
    expect(flushed.kind).toBe("synced");
    expect(syncFn).toHaveBeenCalledTimes(2);
    expect(controller.getPendingDeferredUpdate(HUB_URL)).toBeNull();
  });

  it("wires live followHub auto-sync triggers into useHubConnection, useCockpitShortcuts, and useHubWebSocket", () => {
    const dir = dirname(fileURLToPath(import.meta.url));
    const connSrc = readFileSync(join(dir, "..", "hooks", "useHubConnection.ts"), "utf8");
    const shortcutsSrc = readFileSync(join(dir, "..", "hooks", "useCockpitShortcuts.ts"), "utf8");
    const wsSrc = readFileSync(join(dir, "..", "hooks", "useHubWebSocket.ts"), "utf8");

    expect(connSrc).toContain("checkHubWebBundleUpdate");
    expect(connSrc).toContain("WebBundleAutoSyncController");
    expect(connSrc).toContain("bootRes.webBundleId");
    expect(connSrc).toContain('document.addEventListener("visibilitychange"');
    expect(connSrc).toContain('window.addEventListener("focus"');
    expect(connSrc).toContain("hasUnsavedDrafts");
    expect(connSrc).not.toContain("webBundleAutoCheckKeyRef");
    expect(shortcutsSrc).toContain("checkWebBundleOnLegacyHub");
    expect(wsSrc).toContain("checkWebBundleOnLegacyHub");
    expect(wsSrc).toContain('kind === "web_bundle_updated"');
    expect(wsSrc).toContain("checkHubWebBundleUpdateRef.current");
  });
});

describe("Local desktop binary replacement detection bridge & UpdateBanner state", () => {
  it("checkLocalBinaryUpdate degrades gracefully outside Tauri and returns IPC status in Tauri", async () => {
    const g = globalThis as unknown as { window?: MockWindow };
    const prevWindow = g.window;

    try {
      // Outside Tauri desktop -> null
      g.window = {
        location: { protocol: "https:", hostname: "cockpit.example.test", origin: "https://cockpit.example.test" },
      };
      expect(await checkLocalBinaryUpdate()).toBeNull();

      // Inside Tauri desktop -> invokes check_local_binary_update
      const expected: LocalBinaryUpdateStatus = {
        updated: true,
        currentVersion: "0.9.1",
        onDiskPath: "/Applications/Nous.app",
      };
      const calls: string[] = [];
      g.window = {
        __TAURI_INTERNALS__: {
          invoke: async (cmd: string) => {
            calls.push(cmd);
            if (cmd === "check_local_binary_update") return expected;
            throw new Error(`unexpected cmd: ${cmd}`);
          },
        },
      };
      expect(await checkLocalBinaryUpdate()).toEqual(expected);
      expect(calls).toEqual(["check_local_binary_update"]);

      // IPC error -> degrades cleanly to null
      g.window = {
        __TAURI_INTERNALS__: {
          invoke: async () => {
            throw new Error("command unavailable");
          },
        },
      };
      expect(await checkLocalBinaryUpdate()).toBeNull();
    } finally {
      if (prevWindow === undefined) delete g.window;
      else g.window = prevWindow;
    }
  });

  it("throttles passive foreground binary checks to >= 30s, allows forced checks, and resolves UpdateBanner display modes", () => {
    // First passive check allowed
    expect(
      shouldRunLocalBinaryCheck({
        force: false,
        inFlight: false,
        dismissed: false,
        lastCheckedAt: null,
        now: 10_000,
      }),
    ).toBe(true);

    // Within 30s throttle window -> passive check skipped, forced check allowed
    expect(
      shouldRunLocalBinaryCheck({
        force: false,
        inFlight: false,
        dismissed: false,
        lastCheckedAt: 10_000,
        now: 10_000 + LOCAL_BINARY_CHECK_THROTTLE_MS - 1,
      }),
    ).toBe(false);
    expect(
      shouldRunLocalBinaryCheck({
        force: true,
        inFlight: false,
        dismissed: false,
        lastCheckedAt: 10_000,
        now: 10_000 + 1_000,
      }),
    ).toBe(true);

    // At/after 30s -> passive check allowed again
    expect(
      shouldRunLocalBinaryCheck({
        force: false,
        inFlight: false,
        dismissed: false,
        lastCheckedAt: 10_000,
        now: 10_000 + LOCAL_BINARY_CHECK_THROTTLE_MS,
      }),
    ).toBe(true);

    // In-flight or dismissed -> always skipped
    expect(
      shouldRunLocalBinaryCheck({
        force: true,
        inFlight: true,
        dismissed: false,
        lastCheckedAt: null,
      }),
    ).toBe(false);
    expect(
      shouldRunLocalBinaryCheck({
        force: true,
        inFlight: false,
        dismissed: true,
        lastCheckedAt: null,
      }),
    ).toBe(false);

    // Banner display mode priority & dismissal
    const remoteInfo = { version: "0.9.2", canNativeInstall: true };
    expect(
      resolveUpdateBannerMode({
        phase: "idle",
        updateInfo: null,
        dismissedVersion: null,
        localBinaryUpdated: false,
        localBinaryDismissed: false,
        localBinaryRelaunching: false,
      }),
    ).toBe("hidden");

    expect(
      resolveUpdateBannerMode({
        phase: "idle",
        updateInfo: null,
        dismissedVersion: null,
        localBinaryUpdated: true,
        localBinaryDismissed: false,
        localBinaryRelaunching: false,
      }),
    ).toBe("local_binary");

    // Dismissing local binary banner hides it (or falls back to remote_available if present)
    expect(
      resolveUpdateBannerMode({
        phase: "idle",
        updateInfo: null,
        dismissedVersion: null,
        localBinaryUpdated: true,
        localBinaryDismissed: true,
        localBinaryRelaunching: false,
      }),
    ).toBe("hidden");
    expect(
      resolveUpdateBannerMode({
        phase: "available",
        updateInfo: remoteInfo,
        dismissedVersion: null,
        localBinaryUpdated: true,
        localBinaryDismissed: true,
        localBinaryRelaunching: false,
      }),
    ).toBe("remote_available");

    // Active relaunch and active remote download/install states take priority cleanly
    expect(
      resolveUpdateBannerMode({
        phase: "idle",
        updateInfo: null,
        dismissedVersion: null,
        localBinaryUpdated: true,
        localBinaryDismissed: false,
        localBinaryRelaunching: true,
      }),
    ).toBe("local_relaunching");
    expect(
      resolveUpdateBannerMode({
        phase: "downloading",
        updateInfo: remoteInfo,
        dismissedVersion: null,
        localBinaryUpdated: true,
        localBinaryDismissed: false,
        localBinaryRelaunching: false,
      }),
    ).toBe("remote_progress");

    // Verify UpdateBanner.tsx wires mount, visibilitychange/focus, reload-data, and relaunch UI copy
    const dir = dirname(fileURLToPath(import.meta.url));
    const bannerSrc = readFileSync(join(dir, "..", "components", "UpdateBanner.tsx"), "utf8");
    expect(bannerSrc).toContain("checkLocalBinaryUpdate");
    expect(bannerSrc).toContain("检测到本地客户端已更新，重启后生效");
    expect(bannerSrc).toContain("立即重启");
    expect(bannerSrc).toContain("稍后");
    expect(bannerSrc).toContain('action === "reload-data"');
    expect(bannerSrc).toContain('document.addEventListener("visibilitychange"');
    expect(bannerSrc).toContain('window.addEventListener("focus"');
  });
});
