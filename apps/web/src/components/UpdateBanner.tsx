import { useCallback, useEffect, useRef, useState } from "react";
import { toast } from "sonner";
import { ArrowUpCircle, ExternalLink, Loader2, RefreshCw, ServerCog, X } from "lucide-react";
import {
  extractActiveSessionsConflict,
  fetchLatestUpdate,
  triggerHubUpgrade,
} from "../lib/api.js";
import { dispatchHubDrainChanged } from "./HubDrainRibbon.js";
import { macDragRegionProps } from "../lib/platform.js";
import {
  checkDesktopUpdate,
  checkLocalBinaryUpdate,
  getConfiguredUpdaterEndpoint,
  installDesktopUpdate,
  isTauriDesktop,
  openExternalUrl,
  relaunchDesktopApp,
  subscribeNativeAction,
  subscribeNativeCheckUpdates,
  subscribeNativeUpdateProgress,
  type LocalBinaryUpdateStatus,
} from "../lib/tauri-bridge.js";

export const WEB_APP_VERSION = "0.9.0";
export const RELEASES_REPO = "dawnforge2026/nous";
export const LOCAL_BINARY_CHECK_THROTTLE_MS = 30_000;
const GITHUB_RELEASES_URL = `https://github.com/${RELEASES_REPO}/releases/latest`;

function formatChineseUpdateError(err: unknown): string {
  const msg = err instanceof Error ? err.message : String(err ?? "");
  if (/\b404\b|not found|valid release json|status code 404|private/i.test(msg)) {
    return "未找到发布清单（仓库私有或未发布版本），可在「设置」中配置内网更新源地址。";
  }
  if (/timeout|timed out|abort/i.test(msg)) {
    return "检查更新超时，请检查网络或代理设置后重试。";
  }
  if (/\b403\b|rate limit/i.test(msg)) {
    return "更新服务请求受限，请稍后再试。";
  }
  if (/failed to fetch|network|connection/i.test(msg)) {
    return "无法连接更新服务，请检查网络连通性。";
  }
  return msg || "无法连接更新服务";
}

interface ParsedSemver {
  major: number;
  minor: number;
  patch: number;
  prerelease: string;
}

function parseSemver(raw: string): ParsedSemver | null {
  const cleaned = raw.trim().replace(/^v/i, "");
  const match = /^(\d+)\.(\d+)\.(\d+)(?:-([0-9A-Za-z.-]+))?/.exec(cleaned);
  if (!match) return null;
  return {
    major: Number(match[1]),
    minor: Number(match[2]),
    patch: Number(match[3]),
    prerelease: match[4] ?? "",
  };
}

/**
 * Returns true if `latest` is strictly newer than `current` under SemVer rules.
 * Accepts optional leading `v` (e.g. `v0.6.2` vs `0.6.1`).
 */
export function isNewerSemver(latest: string, current: string): boolean {
  const a = parseSemver(latest);
  const b = parseSemver(current);
  if (!a || !b) return false;
  if (a.major !== b.major) return a.major > b.major;
  if (a.minor !== b.minor) return a.minor > b.minor;
  if (a.patch !== b.patch) return a.patch > b.patch;
  if (!a.prerelease && b.prerelease) return true;
  if (a.prerelease && !b.prerelease) return false;
  return a.prerelease > b.prerelease;
}

export type UpdatePhase = "idle" | "available" | "downloading" | "installing";

export interface AvailableUpdateInfo {
  version: string;
  notes?: string;
  url?: string;
  canNativeInstall: boolean;
}

export type UpdateBannerDisplayMode =
  | "remote_progress"
  | "local_relaunching"
  | "local_binary"
  | "remote_available"
  | "hidden";

/**
 * Decides whether a local desktop binary replacement check should run now,
 * enforcing in-flight mutual exclusion, per-session dismissal, and a 30s throttle
 * for passive foreground (`visibilitychange` / `focus`) checks.
 */
export function shouldRunLocalBinaryCheck(opts: {
  force?: boolean;
  inFlight: boolean;
  dismissed: boolean;
  lastCheckedAt: number | null;
  now?: number;
  throttleMs?: number;
}): boolean {
  if (opts.inFlight || opts.dismissed) return false;
  if (opts.force) return true;
  if (opts.lastCheckedAt === null) return true;
  const now = opts.now ?? Date.now();
  const throttleMs = opts.throttleMs ?? LOCAL_BINARY_CHECK_THROTTLE_MS;
  return now - opts.lastCheckedAt >= throttleMs;
}

/**
 * Resolves which top update banner (if any) should be shown.
 * Active download/install progress takes top priority, followed by an already-replaced
 * local binary awaiting restart, then remote release availability.
 */
export function resolveUpdateBannerMode(opts: {
  phase: UpdatePhase;
  updateInfo: AvailableUpdateInfo | null;
  dismissedVersion: string | null;
  localBinaryUpdated: boolean;
  localBinaryDismissed: boolean;
  localBinaryRelaunching: boolean;
}): UpdateBannerDisplayMode {
  if (opts.phase === "downloading" || opts.phase === "installing") {
    return "remote_progress";
  }
  if (opts.localBinaryRelaunching) {
    return "local_relaunching";
  }
  if (opts.localBinaryUpdated && !opts.localBinaryDismissed) {
    return "local_binary";
  }
  if (
    opts.phase === "available" &&
    opts.updateInfo &&
    opts.dismissedVersion !== opts.updateInfo.version
  ) {
    return "remote_available";
  }
  return "hidden";
}

export interface UpdateBannerProps {
  /** Incrementing this counter triggers an explicit user-initiated update check. */
  checkRequestTick: number;
  /** Active Hub URL used on Web to proxy update checks via `/api/v1/updates/latest`. */
  hubUrl?: string;
  /** Current desktop/web version string for comparison. */
  currentVersion?: string;
  /** Optional custom updater manifest URL (e.g. from `NOUS_UPDATER_ENDPOINT` for intranet mirrors). */
  updaterEndpoint?: string | null;
  /** Optional left clearance (px) so macOS Overlay traffic lights never overlap banner text. */
  leftInset?: number;
}

/**
 * Schedules a one-shot startup update check without short-circuiting if React StrictMode
 * or early prop changes unmount/cancel before the timer actually fires.
 */
export function scheduleStartupUpdateCheck(opts: {
  alreadyCheckedRef: { current: boolean };
  trigger: () => void;
  delayMs?: number;
  setTimer?: (fn: () => void, ms: number) => ReturnType<typeof setTimeout>;
  clearTimer?: (handle: ReturnType<typeof setTimeout>) => void;
}): () => void {
  if (opts.alreadyCheckedRef.current) return () => undefined;
  const setTimer = opts.setTimer ?? ((fn, ms) => globalThis.setTimeout(fn, ms));
  const clearTimer = opts.clearTimer ?? ((handle) => globalThis.clearTimeout(handle));
  const timer = setTimer(() => {
    if (opts.alreadyCheckedRef.current) return;
    opts.alreadyCheckedRef.current = true;
    opts.trigger();
  }, opts.delayMs ?? 3000);
  return () => clearTimer(timer);
}

export function UpdateBanner({
  checkRequestTick,
  hubUrl,
  currentVersion = WEB_APP_VERSION,
  updaterEndpoint,
  leftInset = 0,
}: UpdateBannerProps) {
  const [phase, setPhase] = useState<UpdatePhase>("idle");
  const [updateInfo, setUpdateInfo] = useState<AvailableUpdateInfo | null>(null);
  const [progressPct, setProgressPct] = useState<number | null>(null);
  const [dismissedVersion, setDismissedVersion] = useState<string | null>(null);
  const [localBinaryInfo, setLocalBinaryInfo] = useState<LocalBinaryUpdateStatus | null>(null);
  const [localBinaryDismissed, setLocalBinaryDismissed] = useState(false);
  const [localBinaryRelaunching, setLocalBinaryRelaunching] = useState(false);
  const [confirmingHubUpgrade, setConfirmingHubUpgrade] = useState(false);
  const [hubUpgradeBusy, setHubUpgradeBusy] = useState(false);

  const inFlightRef = useRef(false);
  const checkEpochRef = useRef(0);
  const lastHandledTickRef = useRef(0);
  const abortControllerRef = useRef<AbortController | null>(null);
  const localBinaryInFlightRef = useRef(false);
  const localBinaryLastCheckedAtRef = useRef<number | null>(null);
  const localBinaryDismissedRef = useRef(false);
  localBinaryDismissedRef.current = localBinaryDismissed;

  const runLocalBinaryCheck = useCallback(async (opts?: { force?: boolean }) => {
    if (!isTauriDesktop()) return;
    const now = Date.now();
    if (
      !shouldRunLocalBinaryCheck({
        force: opts?.force,
        inFlight: localBinaryInFlightRef.current,
        dismissed: localBinaryDismissedRef.current,
        lastCheckedAt: localBinaryLastCheckedAtRef.current,
        now,
      })
    ) {
      return;
    }
    localBinaryInFlightRef.current = true;
    localBinaryLastCheckedAtRef.current = now;
    try {
      const status = await checkLocalBinaryUpdate();
      if (status?.updated) {
        setLocalBinaryInfo(status);
      }
    } finally {
      localBinaryInFlightRef.current = false;
    }
  }, []);

  const cancelActiveCheck = useCallback(() => {
    checkEpochRef.current += 1;
    abortControllerRef.current?.abort();
    abortControllerRef.current = null;
    inFlightRef.current = false;
  }, []);

  const runCheck = useCallback(
    async (manual: boolean) => {
      if (inFlightRef.current) return;
      inFlightRef.current = true;
      const myEpoch = ++checkEpochRef.current;

      let loadingToastId: string | number | undefined;
      if (manual) {
        setDismissedVersion(null);
        loadingToastId = toast.loading("正在检查 Nous 更新…", {
          action: {
            label: "取消",
            onClick: () => {
              cancelActiveCheck();
              if (loadingToastId !== undefined) toast.dismiss(loadingToastId);
              toast.info("已取消检查更新");
            },
          },
        });
      }

      const dismissLoadingToast = () => {
        if (loadingToastId !== undefined) {
          toast.dismiss(loadingToastId);
          loadingToastId = undefined;
        }
      };

      // LocalStorage user override (`nous.updaterEndpoint`) takes precedence if prop is empty/null
      const customEndpoint = getConfiguredUpdaterEndpoint(updaterEndpoint);

      try {
        if (isTauriDesktop()) {
          // Unified Tauri updater path supporting default endpoint AND custom intranet mirror + 10s timeout
          const info = await checkDesktopUpdate(customEndpoint, 10_000);
          if (checkEpochRef.current !== myEpoch) return;
          dismissLoadingToast();
          if (info && info.version && isNewerSemver(info.version, currentVersion)) {
            setUpdateInfo({
              version: info.version.replace(/^v/i, ""),
              notes: info.notes ?? undefined,
              url: GITHUB_RELEASES_URL,
              canNativeInstall: true,
            });
            setPhase("available");
          } else {
            setUpdateInfo(null);
            setPhase("idle");
            if (manual) {
              toast.success(`Nous v${currentVersion} 已是最新版本`);
            }
          }
          return;
        }

        // Web Console path: ALWAYS proxy through Hub `/api/v1/updates/latest` (passing optional custom endpoint)
        // to avoid browser CORS & GitHub rate limits, and handle graceful 200 `{ available: false, checkFailed: true }`!
        const controller = new AbortController();
        abortControllerRef.current = controller;
        const timer = window.setTimeout(() => controller.abort(), 10_000);
        try {
          let latestRaw = "";
          let notes: string | undefined;
          let releaseUrl = GITHUB_RELEASES_URL;
          let checkFailed = false;
          let explicitlyUnavailable = false;

          if (hubUrl) {
            const data = await fetchLatestUpdate(hubUrl, customEndpoint, {
              force: manual,
              signal: controller.signal,
            });
            checkFailed = Boolean(data.checkFailed);
            explicitlyUnavailable = data.available === false;
            latestRaw = (data.latestVersion ?? data.version ?? "").trim();
            notes = data.notes;
            releaseUrl = data.releaseUrl ?? customEndpoint ?? GITHUB_RELEASES_URL;
          } else if (customEndpoint) {
            const resp = await fetch(customEndpoint, {
              headers: { accept: "application/json" },
              signal: controller.signal,
            });
            if (!resp.ok) {
              throw new Error(`HTTP ${resp.status}`);
            }
            const data = (await resp.json()) as {
              version?: string;
              latestVersion?: string | null;
              available?: boolean;
              checkFailed?: boolean;
              notes?: string;
              releaseUrl?: string;
            };
            checkFailed = Boolean(data.checkFailed);
            explicitlyUnavailable = data.available === false;
            latestRaw = (data.latestVersion ?? data.version ?? "").trim();
            notes = data.notes;
            releaseUrl = data.releaseUrl ?? customEndpoint;
          } else {
            if (manual) {
              dismissLoadingToast();
              toast.info(`当前版本 Nous v${currentVersion}，连接 Hub 后可检查更新`);
            }
            return;
          }

          if (checkEpochRef.current !== myEpoch) return;
          dismissLoadingToast();

          if (checkFailed) {
            setUpdateInfo(null);
            setPhase("idle");
            // Never emit noisy error toasts on automatic startup check when offline/intranet-only (PR-A-P2 #3)
            if (manual) {
              toast.info("更新源暂时不可达（离线或受限内网），可在「设置」中配置内网更新源地址。");
            }
            return;
          }

          if (!explicitlyUnavailable && latestRaw && isNewerSemver(latestRaw, currentVersion)) {
            setUpdateInfo({
              version: latestRaw.replace(/^v/i, ""),
              notes: notes?.split("\n").find((l) => l.trim().length > 0),
              url: releaseUrl,
              canNativeInstall: false,
            });
            setPhase("available");
          } else {
            setUpdateInfo(null);
            setPhase("idle");
            if (manual) {
              toast.success(`Nous v${currentVersion} 已是最新版本`);
            }
          }
        } finally {
          window.clearTimeout(timer);
          if (abortControllerRef.current === controller) {
            abortControllerRef.current = null;
          }
        }
      } catch (err) {
        if (checkEpochRef.current !== myEpoch) return;
        dismissLoadingToast();
        if (manual) {
          toast.error(`检查更新失败：${formatChineseUpdateError(err)}`);
        }
      } finally {
        if (checkEpochRef.current === myEpoch) {
          inFlightRef.current = false;
        }
      }
    },
    [cancelActiveCheck, currentVersion, hubUrl, updaterEndpoint],
  );

  // Keep latest runCheck in ref so the 3s startup timer is NEVER cancelled when props settle after mount
  const runCheckRef = useRef(runCheck);
  runCheckRef.current = runCheck;

  // Silent non-blocking startup check once (3s after mount)
  const startupCheckedRef = useRef(false);
  useEffect(() => {
    return scheduleStartupUpdateCheck({
      alreadyCheckedRef: startupCheckedRef,
      trigger: () => {
        void runCheckRef.current(false);
      },
      delayMs: 3000,
    });
  }, []);

  // Manual check triggered from Settings / menu — deduplicated via lastHandledTickRef (P0-15)
  useEffect(() => {
    if (checkRequestTick > 0 && checkRequestTick !== lastHandledTickRef.current) {
      lastHandledTickRef.current = checkRequestTick;
      void runCheck(true);
      void runLocalBinaryCheck({ force: true });
    }
  }, [checkRequestTick, runCheck, runLocalBinaryCheck]);

  // Manual check triggered from native Tauri system tray / menu bar
  useEffect(() => {
    return subscribeNativeCheckUpdates(() => {
      void runCheck(true);
      void runLocalBinaryCheck({ force: true });
    });
  }, [runCheck, runLocalBinaryCheck]);

  // Detect on-disk local desktop binary replacement on mount, foreground (throttled >= 30s),
  // native menu `reload-data`, and `Cmd+R` / `Ctrl+R`.
  useEffect(() => {
    if (!isTauriDesktop()) return;
    void runLocalBinaryCheck({ force: true });

    const onVisibilityChange = () => {
      if (document.visibilityState === "visible") {
        void runLocalBinaryCheck({ force: false });
      }
    };
    const onFocus = () => {
      if (document.visibilityState === "visible") {
        void runLocalBinaryCheck({ force: false });
      }
    };
    const onKeyDown = (e: KeyboardEvent) => {
      if ((e.metaKey || e.ctrlKey) && !e.altKey && e.key.toLowerCase() === "r") {
        void runLocalBinaryCheck({ force: true });
      }
    };
    const unsubAction = subscribeNativeAction((action) => {
      if (action === "reload-data") {
        void runLocalBinaryCheck({ force: true });
      }
    });

    document.addEventListener("visibilitychange", onVisibilityChange);
    window.addEventListener("focus", onFocus);
    window.addEventListener("keydown", onKeyDown);
    return () => {
      unsubAction();
      document.removeEventListener("visibilitychange", onVisibilityChange);
      window.removeEventListener("focus", onFocus);
      window.removeEventListener("keydown", onKeyDown);
    };
  }, [runLocalBinaryCheck]);

  // Subscribe to native Tauri updater download progress events
  useEffect(() => {
    return subscribeNativeUpdateProgress((prog) => {
      if (prog.event === "Started") {
        setProgressPct(0);
      } else if (prog.event === "Progress" && typeof prog.progressPct === "number") {
        setProgressPct(Math.max(0, Math.min(100, Math.round(prog.progressPct))));
      } else if (prog.event === "Finished") {
        setProgressPct(100);
      }
    });
  }, []);

  async function handleDownloadAndRestart() {
    if (!updateInfo?.canNativeInstall) return;
    setProgressPct(0);
    setPhase("downloading");
    const customEndpoint = getConfiguredUpdaterEndpoint(updaterEndpoint);
    try {
      const installed = await installDesktopUpdate(customEndpoint);
      if (!installed) {
        throw new Error("未找到可安装的更新包，请重新检查更新");
      }
      setPhase("installing");
      const relaunched = await relaunchDesktopApp();
      if (!relaunched) {
        const { relaunch } = await import("@tauri-apps/plugin-process");
        await relaunch();
      }
    } catch (err) {
      setPhase("available");
      toast.error(`安装更新失败：${formatChineseUpdateError(err)}`);
    }
  }

  async function handleLocalBinaryRelaunch() {
    setLocalBinaryRelaunching(true);
    try {
      const relaunched = await relaunchDesktopApp();
      if (!relaunched) {
        const { relaunch } = await import("@tauri-apps/plugin-process");
        await relaunch();
      }
    } catch (err) {
      setLocalBinaryRelaunching(false);
      toast.error(`重启客户端失败：${err instanceof Error ? err.message : String(err)}`);
    }
  }

  async function handleDrainAndUpgradeHub() {
    if (!hubUrl || !updateInfo || hubUpgradeBusy) return;
    const tag = updateInfo.version.startsWith("v") ? updateInfo.version : `v${updateInfo.version}`;
    setHubUpgradeBusy(true);
    try {
      const receipt = await triggerHubUpgrade(hubUrl, {
        fromRelease: tag,
        target: "all",
        detached: true,
        drainWaitMs: 30_000,
      });
      setConfirmingHubUpgrade(false);
      dispatchHubDrainChanged();
      toast.success(`已发起 Hub 排空安全升级至 ${tag} (${receipt.operationId})`);
    } catch (err) {
      const conflict = extractActiveSessionsConflict(err);
      if (conflict) {
        toast.warning(
          `当前有 ${conflict.activeSessions.length} 个运行中会话，请前往「设置 -> Hub 与连接」查看排空进度或处理阻塞会话。`,
        );
        dispatchHubDrainChanged();
      } else {
        toast.error(`触发 Hub 升级失败：${err instanceof Error ? err.message : String(err)}`);
      }
      setConfirmingHubUpgrade(false);
    } finally {
      setHubUpgradeBusy(false);
    }
  }

  const bannerMode = resolveUpdateBannerMode({
    phase,
    updateInfo,
    dismissedVersion,
    localBinaryUpdated: Boolean(localBinaryInfo?.updated),
    localBinaryDismissed,
    localBinaryRelaunching,
  });

  if (bannerMode === "hidden") return null;

  return (
    <div
      id="update-banner"
      role="status"
      {...macDragRegionProps(leftInset > 0)}
      style={{
        display: "flex",
        alignItems: "center",
        justifyContent: "space-between",
        gap: 12,
        paddingTop: 7,
        paddingBottom: 7,
        paddingRight: 16,
        paddingLeft: Math.max(16, leftInset),
        borderBottom: "1px solid var(--border-hairline)",
        background: "var(--accent-soft)",
        fontSize: 12,
        flexShrink: 0,
      }}
    >
      <div style={{ display: "flex", alignItems: "center", gap: 8, minWidth: 0 }}>
        {bannerMode === "local_binary" && (
          <>
            <RefreshCw size={15} style={{ color: "var(--accent-primary)", flexShrink: 0 }} />
            <span style={{ overflow: "hidden", textOverflow: "ellipsis", whiteSpace: "nowrap" }}>
              <strong>检测到本地客户端已更新，重启后生效</strong>
            </span>
          </>
        )}

        {bannerMode === "local_relaunching" && (
          <>
            <Loader2 size={14} className="animate-spin" style={{ color: "var(--accent-primary)", flexShrink: 0 }} />
            <span>正在重启 Nous 应用本地更新…</span>
          </>
        )}

        {bannerMode === "remote_available" && updateInfo && (
          <>
            <ArrowUpCircle size={15} style={{ color: "var(--accent-primary)", flexShrink: 0 }} />
            <span style={{ overflow: "hidden", textOverflow: "ellipsis", whiteSpace: "nowrap" }}>
              <strong>发现新版本 Nous v{updateInfo.version}</strong>
              {updateInfo.notes ? ` — ${updateInfo.notes.slice(0, 120)}` : ""}
            </span>
          </>
        )}

        {bannerMode === "remote_progress" && phase === "downloading" && updateInfo && (
          <>
            <Loader2 size={14} className="animate-spin" style={{ color: "var(--accent-primary)", flexShrink: 0 }} />
            <span>
              正在下载 Nous v{updateInfo.version}
              {progressPct !== null ? ` (${progressPct}%)` : "…"}
            </span>
            <div
              style={{
                width: 140,
                height: 6,
                borderRadius: 999,
                background: "var(--border-hairline)",
                overflow: "hidden",
              }}
            >
              <div
                style={{
                  width: `${progressPct ?? 15}%`,
                  height: "100%",
                  background: "var(--accent-btn-bg)",
                  transition: "width 150ms ease",
                }}
              />
            </div>
          </>
        )}

        {bannerMode === "remote_progress" && phase === "installing" && (
          <>
            <Loader2 size={14} className="animate-spin" style={{ color: "var(--accent-primary)", flexShrink: 0 }} />
            <span>签名校验通过 · 正在重启 Nous 完成更新…</span>
          </>
        )}
      </div>

      <div style={{ display: "flex", alignItems: "center", gap: 8, flexShrink: 0 }}>
        {bannerMode === "local_binary" && (
          <>
            <button
              id="local-binary-relaunch-btn"
              type="button"
              className="ui-btn ui-btn-primary ui-btn-xs"
              onClick={() => void handleLocalBinaryRelaunch()}
            >
              立即重启
            </button>
            <button
              id="local-binary-dismiss-btn"
              type="button"
              className="ui-btn ui-btn-xs"
              onClick={() => setLocalBinaryDismissed(true)}
            >
              稍后
            </button>
          </>
        )}

        {bannerMode === "remote_available" && hubUrl && updateInfo && (
          confirmingHubUpgrade ? (
            <span style={{ display: "inline-flex", alignItems: "center", gap: 6 }}>
              <button
                type="button"
                data-testid="update-banner-hub-upgrade-confirm-btn"
                className="ui-btn ui-btn-primary ui-btn-xs"
                disabled={hubUpgradeBusy}
                onClick={() => void handleDrainAndUpgradeHub()}
              >
                {hubUpgradeBusy ? <Loader2 size={12} className="animate-spin" /> : <ServerCog size={12} />}
                <span>确认升级 Hub v{updateInfo.version}</span>
              </button>
              <button
                type="button"
                className="ui-btn ui-btn-xs"
                disabled={hubUpgradeBusy}
                onClick={() => setConfirmingHubUpgrade(false)}
              >
                取消
              </button>
            </span>
          ) : (
            <button
              type="button"
              data-testid="update-banner-hub-upgrade-btn"
              className="ui-btn ui-btn-xs"
              disabled={hubUpgradeBusy}
              onClick={() => setConfirmingHubUpgrade(true)}
            >
              <ServerCog size={12} />
              <span>排空并安全升级 Hub</span>
            </button>
          )
        )}

        {bannerMode === "remote_available" && updateInfo?.canNativeInstall && (
          <button
            id="update-install-btn"
            type="button"
            className="ui-btn ui-btn-primary ui-btn-xs"
            onClick={() => void handleDownloadAndRestart()}
          >
            下载并重启
          </button>
        )}

        {bannerMode === "remote_available" && !updateInfo?.canNativeInstall && updateInfo?.url && (
          <a
            id="update-release-link"
            href={updateInfo.url}
            target="_blank"
            rel="noopener noreferrer"
            className="ui-btn ui-btn-primary ui-btn-xs"
            style={{ textDecoration: "none", display: "inline-flex", alignItems: "center", gap: 4 }}
            onClick={(e) => {
              if (isTauriDesktop() && updateInfo.url) {
                e.preventDefault();
                void openExternalUrl(updateInfo.url);
              }
            }}
          >
            查看发布页 <ExternalLink size={12} />
          </a>
        )}

        {bannerMode === "remote_available" && (
          <button
            id="update-dismiss-btn"
            type="button"
            className="ui-btn ui-btn-xs"
            aria-label="关闭更新提示"
            onClick={() => {
              if (updateInfo) {
                setDismissedVersion(updateInfo.version);
              }
              setPhase("idle");
            }}
          >
            <X size={13} />
          </button>
        )}
      </div>
    </div>
  );
}
