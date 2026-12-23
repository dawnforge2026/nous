import { useCallback, useEffect, useRef, useState } from "react";
import { ArrowUpCircle, CheckCircle2, ExternalLink, Loader2, X } from "lucide-react";
import { isTauriDesktop, subscribeNativeCheckUpdates } from "../lib/tauri-bridge.js";

export const WEB_APP_VERSION = "0.6.0";
export const RELEASES_REPO = "dawnforge2026/nous";
const GITHUB_LATEST_RELEASE_API = `https://api.github.com/repos/${RELEASES_REPO}/releases/latest`;
const GITHUB_RELEASES_URL = `https://github.com/${RELEASES_REPO}/releases/latest`;

function isPrivateOrNotFoundUpdateError(err: unknown): boolean {
  const msg = err instanceof Error ? err.message : String(err ?? "");
  return /\b404\b|not found|valid release json|status code 404|private/i.test(msg);
}

const PRIVATE_REPO_UPDATE_NOTICE =
  "Release feed returned 404 (repository is private or unreachable). Set NOUS_UPDATER_ENDPOINT to an internal manifest mirror, or install updates manually.";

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
 * Accepts optional leading `v` (e.g. `v0.5.2` vs `0.5.1`).
 */
export function isNewerSemver(latest: string, current: string): boolean {
  const a = parseSemver(latest);
  const b = parseSemver(current);
  if (!a || !b) return false;
  if (a.major !== b.major) return a.major > b.major;
  if (a.minor !== b.minor) return a.minor > b.minor;
  if (a.patch !== b.patch) return a.patch > b.patch;
  // Release version is newer than pre-release of the same core version
  if (!a.prerelease && b.prerelease) return true;
  if (a.prerelease && !b.prerelease) return false;
  return a.prerelease > b.prerelease;
}

type TauriUpdateHandle = {
  version: string;
  body?: string | null;
  downloadAndInstall: (
    onEvent?: (event: {
      event: string;
      data?: { contentLength?: number; chunkLength?: number };
    }) => void,
  ) => Promise<void>;
};

type UpdatePhase =
  | "idle"
  | "checking"
  | "up-to-date"
  | "available"
  | "downloading"
  | "installing"
  | "error";

interface AvailableUpdateInfo {
  version: string;
  notes?: string;
  url?: string;
  nativeHandle?: TauriUpdateHandle;
}

export interface UpdateBannerProps {
  /** Incrementing this counter triggers an explicit user-initiated update check. */
  checkRequestTick: number;
  /** Current desktop/web version string for comparison. */
  currentVersion?: string;
  /** Optional custom updater manifest URL (e.g. from `NOUS_UPDATER_ENDPOINT` for intranet mirrors). */
  updaterEndpoint?: string | null;
}

function resolveConfiguredUpdaterEndpoint(propEndpoint?: string | null): string | null {
  if (propEndpoint?.trim()) return propEndpoint.trim();
  if (typeof window !== "undefined") {
    try {
      const saved = window.localStorage.getItem("nous.updaterEndpoint")?.trim();
      if (saved) return saved;
    } catch {
      // Ignore storage restrictions
    }
  }
  return null;
}

export function UpdateBanner({
  checkRequestTick,
  currentVersion = WEB_APP_VERSION,
  updaterEndpoint,
}: UpdateBannerProps) {
  const [phase, setPhase] = useState<UpdatePhase>("idle");
  const [updateInfo, setUpdateInfo] = useState<AvailableUpdateInfo | null>(null);
  const [progressPct, setProgressPct] = useState<number | null>(null);
  const [errorMessage, setErrorMessage] = useState<string | null>(null);
  const [dismissedVersion, setDismissedVersion] = useState<string | null>(null);
  const inFlightRef = useRef(false);

  const runCheck = useCallback(
    async (manual: boolean) => {
      if (inFlightRef.current) return;
      inFlightRef.current = true;
      if (manual) {
        setDismissedVersion(null);
        setErrorMessage(null);
        setPhase("checking");
      }

      const customEndpoint = resolveConfiguredUpdaterEndpoint(updaterEndpoint);

      try {
        if (isTauriDesktop() && !customEndpoint) {
          const { check } = await import("@tauri-apps/plugin-updater");
          const update = (await check()) as TauriUpdateHandle | null;
          if (update && update.version) {
            setUpdateInfo({
              version: update.version,
              notes: update.body ?? undefined,
              nativeHandle: update,
            });
            setPhase("available");
          } else {
            setUpdateInfo(null);
            setPhase(manual ? "up-to-date" : "idle");
          }
          return;
        }

        // Custom intranet mirror (`latest.json`) OR standard Web / PWA fallback (GitHub Releases API)
        const targetUrl = customEndpoint ?? GITHUB_LATEST_RELEASE_API;
        const controller = new AbortController();
        const timer = window.setTimeout(() => controller.abort(), 5000);
        try {
          const resp = await fetch(targetUrl, {
            headers: customEndpoint ? { accept: "application/json" } : { accept: "application/vnd.github+json" },
            signal: controller.signal,
          });
          if (!resp.ok) {
            if (manual) {
              setErrorMessage(
                resp.status === 404
                  ? PRIVATE_REPO_UPDATE_NOTICE
                  : `Release check failed (HTTP ${resp.status})`,
              );
              setPhase("error");
            }
            return;
          }
          const data = (await resp.json()) as {
            version?: string;
            notes?: string;
            tag_name?: string;
            html_url?: string;
            body?: string;
          };
          const latestRaw = data.version ?? data.tag_name ?? "";
          if (latestRaw && isNewerSemver(latestRaw, currentVersion)) {
            setUpdateInfo({
              version: latestRaw.replace(/^v/i, ""),
              notes: data.notes ?? data.body?.split("\n").find((l) => l.trim().length > 0),
              url: data.html_url ?? customEndpoint ?? GITHUB_RELEASES_URL,
            });
            setPhase("available");
          } else {
            setUpdateInfo(null);
            setPhase(manual ? "up-to-date" : "idle");
          }
        } finally {
          window.clearTimeout(timer);
        }
      } catch (err) {
        if (manual) {
          setErrorMessage(
            isPrivateOrNotFoundUpdateError(err)
              ? PRIVATE_REPO_UPDATE_NOTICE
              : err instanceof Error
                ? err.message
                : "Unable to reach update server",
          );
          setPhase("error");
        }
      } finally {
        inFlightRef.current = false;
      }
    },
    [currentVersion, updaterEndpoint],
  );

  // Silent non-blocking startup check 2.5s after mount
  useEffect(() => {
    const timer = window.setTimeout(() => {
      void runCheck(false);
    }, 2500);
    return () => window.clearTimeout(timer);
  }, [runCheck]);

  // Manual check triggered from topbar button
  useEffect(() => {
    if (checkRequestTick > 0) {
      void runCheck(true);
    }
  }, [checkRequestTick, runCheck]);

  // Manual check triggered from native Tauri system tray ("Check for Updates...")
  useEffect(() => {
    return subscribeNativeCheckUpdates(() => {
      void runCheck(true);
    });
  }, [runCheck]);

  // Auto-hide transient "up-to-date" toast after 4s
  useEffect(() => {
    if (phase !== "up-to-date") return;
    const timer = window.setTimeout(() => setPhase("idle"), 4000);
    return () => window.clearTimeout(timer);
  }, [phase]);

  async function handleDownloadAndRestart() {
    const handle = updateInfo?.nativeHandle;
    if (!handle) return;
    setErrorMessage(null);
    setProgressPct(0);
    setPhase("downloading");

    let totalBytes = 0;
    let downloadedBytes = 0;
    try {
      await handle.downloadAndInstall((evt) => {
        if (evt.event === "Started") {
          totalBytes = evt.data?.contentLength ?? 0;
        } else if (evt.event === "Progress") {
          downloadedBytes += evt.data?.chunkLength ?? 0;
          if (totalBytes > 0) {
            setProgressPct(Math.min(100, Math.round((downloadedBytes / totalBytes) * 100)));
          }
        } else if (evt.event === "Finished") {
          setProgressPct(100);
        }
      });
      setPhase("installing");
      const { relaunch } = await import("@tauri-apps/plugin-process");
      await relaunch();
    } catch (err) {
      setErrorMessage(err instanceof Error ? err.message : "Update installation failed");
      setPhase("error");
    }
  }

  if (phase === "idle") return null;
  if (phase === "available" && updateInfo && dismissedVersion === updateInfo.version) return null;

  return (
    <div
      id="update-banner"
      role="status"
      style={{
        display: "flex",
        alignItems: "center",
        justifyContent: "space-between",
        gap: 12,
        padding: "8px 20px",
        borderBottom: "1px solid var(--border-hairline)",
        background:
          phase === "error"
            ? "var(--status-danger-bg)"
            : phase === "up-to-date"
              ? "var(--status-ok-bg)"
              : "var(--accent-soft)",
        fontSize: 12.5,
      }}
    >
      <div style={{ display: "flex", alignItems: "center", gap: 8, minWidth: 0 }}>
        {phase === "checking" && (
          <>
            <Loader2 size={14} className="animate-spin" />
            <span>正在检查 Nous 更新…</span>
          </>
        )}

        {phase === "up-to-date" && (
          <>
            <CheckCircle2 size={14} style={{ color: "var(--status-ok)" }} />
            <span>Nous v{currentVersion} 已是最新版本。</span>
          </>
        )}

        {phase === "available" && updateInfo && (
          <>
            <ArrowUpCircle size={15} style={{ color: "var(--accent-primary)", flexShrink: 0 }} />
            <span style={{ overflow: "hidden", textOverflow: "ellipsis", whiteSpace: "nowrap" }}>
              <strong>发现新版本 Nous v{updateInfo.version}</strong>
              {updateInfo.notes ? ` — ${updateInfo.notes.slice(0, 120)}` : ""}
            </span>
          </>
        )}

        {phase === "downloading" && updateInfo && (
          <>
            <Loader2 size={14} className="animate-spin" style={{ color: "var(--accent-primary)" }} />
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
                  background: "var(--accent-primary)",
                  transition: "width 150ms ease",
                }}
              />
            </div>
          </>
        )}

        {phase === "installing" && (
          <>
            <Loader2 size={14} className="animate-spin" style={{ color: "var(--accent-primary)" }} />
            <span>签名校验通过 · 正在重启 Nous 完成更新…</span>
          </>
        )}

        {phase === "error" && (
          <span style={{ color: "var(--status-danger)" }}>
            检查更新失败：{errorMessage ?? "未知错误"}
          </span>
        )}
      </div>

      <div style={{ display: "flex", alignItems: "center", gap: 8, flexShrink: 0 }}>
        {phase === "available" && updateInfo?.nativeHandle && (
          <button
            id="update-install-btn"
            type="button"
            className="ui-btn ui-btn-primary ui-btn-xs"
            onClick={() => void handleDownloadAndRestart()}
          >
            下载并重启
          </button>
        )}

        {phase === "available" && !updateInfo?.nativeHandle && updateInfo?.url && (
          <a
            id="update-release-link"
            href={updateInfo.url}
            target="_blank"
            rel="noreferrer"
            className="ui-btn ui-btn-primary ui-btn-xs"
            style={{ textDecoration: "none", display: "inline-flex", alignItems: "center", gap: 4 }}
          >
            查看发布页 <ExternalLink size={12} />
          </a>
        )}

        {(phase === "available" || phase === "error" || phase === "up-to-date") && (
          <button
            id="update-dismiss-btn"
            type="button"
            className="ui-btn ui-btn-xs"
            aria-label="关闭更新提示"
            onClick={() => {
              if (phase === "available" && updateInfo) {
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
