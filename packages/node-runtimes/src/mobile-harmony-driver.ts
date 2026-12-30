import { randomUUID } from "node:crypto";
import { mkdtempSync, readFileSync, realpathSync, rmSync } from "node:fs";
import { homedir, tmpdir } from "node:os";
import { join } from "node:path";
import type {
  MobileCuaActionParams,
  MobileCuaDeviceInfo,
  MobileCuaElementNode,
  MobileCuaScreenSize,
} from "@nous/protocol";
import { MobileCuaError } from "./mobile-cua-error.js";
import {
  assertSafeMobileOpenUrl,
  runSafeMobileSubprocess,
  type SafeSubprocessResult,
} from "./mobile-hot-driver.js";
import { findExecutableInDirs, findExecutableOnPath } from "./platform/process-tree.js";

export const MOBILE_HARMONY_MAX_SCREENSHOT_BYTES = 4 * 1024 * 1024;

const SAFE_HARMONY_IDENT_RE = /^[A-Za-z0-9._-]+$/;

/**
 * HarmonyOS / OpenHarmony `uitest uiInput keyEvent <Key>` mappings.
 * Note: `Home`, `Back`, and `Power` use UITest named presets; other keys use ArkTS KeyCode
 * enum values (distinct from Android Linux keycodes).
 */
export const HARMONY_UITEST_KEY_EVENTS: Readonly<Record<string, string>> = Object.freeze({
  home: "Home",
  back: "Back",
  power: "Power",
  enter: "2054",
  return: "2054",
  backspace: "2055",
  delete: "2055",
  forward_delete: "2071",
  tab: "2049",
  space: "2050",
  escape: "2070",
  esc: "2070",
  up: "2012",
  down: "2013",
  left: "2014",
  right: "2015",
  volume_up: "16",
  volume_down: "17",
  menu: "2067",
  app_switch: "2078",
  recent: "2078",
});

export interface ResolveHdcBinaryOptions {
  env?: NodeJS.ProcessEnv;
  platform?: NodeJS.Platform;
  homeDir?: string;
  findOnPath?: (name: string) => string | null;
  findInDirs?: (name: string, dirs: string[], platform: NodeJS.Platform) => string | null;
}

/**
 * Resolves the HarmonyOS/OpenHarmony `hdc` binary from `PATH` or generic SDK fallback locations
 * (`$DEVECO_SDK_HOME`, `$HOME/.harmonyos/command-line-tools/...`), respecting Windows `PATHEXT`.
 */
export function resolveHdcBinary(opts: ResolveHdcBinaryOptions = {}): string | null {
  const env = opts.env ?? process.env;
  const platform = opts.platform ?? process.platform;
  const findOnPath = opts.findOnPath ?? findExecutableOnPath;
  const findInDirs = opts.findInDirs ?? findExecutableInDirs;

  const onPath = findOnPath("hdc");
  if (onPath) return onPath;

  const fallbackDirs: string[] = [];
  const devecoSdkHome = env.DEVECO_SDK_HOME?.trim();
  if (devecoSdkHome) {
    fallbackDirs.push(
      join(devecoSdkHome, "default", "openharmony", "toolchains"),
      join(devecoSdkHome, "openharmony", "toolchains"),
      join(devecoSdkHome, "toolchains"),
      devecoSdkHome,
    );
  }

  const home = opts.homeDir ?? env.HOME?.trim() ?? env.USERPROFILE?.trim() ?? homedir();
  if (home) {
    fallbackDirs.push(
      join(home, ".harmonyos", "command-line-tools", "sdk", "default", "openharmony", "toolchains"),
      join(home, "command-line-tools", "sdk", "default", "openharmony", "toolchains"),
    );
  }

  if (platform === "darwin") {
    fallbackDirs.push("/Applications/DevEco-Studio.app/Contents/sdk/default/openharmony/toolchains");
  }

  return findInDirs("hdc", fallbackDirs, platform);
}

/**
 * Safely single-quotes an argument for remote HarmonyOS `/bin/sh` execution via `hdc shell`.
 */
export function escapeRemotePosixShellArg(value: string): string {
  if (value.includes("\0")) {
    throw new MobileCuaError("UNSUPPORTED_ACTION", "Argument must not contain NUL bytes");
  }
  return `'${value.replace(/'/g, "'\\''")}'`;
}

/**
 * Classifies a HarmonyOS `hdc` connectKey as a local emulator vs real device.
 */
export function isLikelyHarmonyEmulator(connectKey: string): boolean {
  const trimmed = connectKey.trim().toLowerCase();
  return (
    trimmed.startsWith("127.0.0.1:") ||
    trimmed.startsWith("localhost:") ||
    trimmed.startsWith("[::1]:") ||
    trimmed.startsWith("emulator-")
  );
}

export interface ParsedHarmonyTarget {
  connectKey: string;
  state: MobileCuaDeviceInfo["state"];
}

/**
 * Parses `hdc list targets` (or `hdc list targets -v`) output, cleanly ignoring `[Empty]`,
 * blank lines, and diagnostic notices.
 */
export function parseHarmonyListTargets(
  stdout: string,
  includeOffline = false,
): ParsedHarmonyTarget[] {
  const out: ParsedHarmonyTarget[] = [];
  const seen = new Set<string>();

  for (const rawLine of stdout.split(/\r?\n/)) {
    const line = rawLine.trim();
    if (!line) continue;
    const lower = line.toLowerCase();
    if (
      lower === "[empty]" ||
      lower.startsWith("[fail]") ||
      lower.startsWith("[info]") ||
      lower.startsWith("error:")
    ) {
      continue;
    }

    const cols = line.split(/\s+/);
    const connectKey = cols[0]?.trim() ?? "";
    if (!connectKey || seen.has(connectKey)) continue;
    seen.add(connectKey);

    let state: MobileCuaDeviceInfo["state"] = "online";
    const statusToken = cols[2]?.toLowerCase() ?? cols[1]?.toLowerCase() ?? "";
    if (statusToken === "offline" || statusToken === "disconnected") {
      state = "offline";
    } else if (statusToken === "unauthorized") {
      state = "unauthorized";
    }

    if (!includeOffline && state !== "online") continue;
    out.push({ connectKey, state });
  }

  return out;
}

/**
 * Best-effort parser for HarmonyOS foreground bundle name from `aa dump -a` or
 * `hidumper -s WindowManagerService -a -a`.
 */
export function parseHarmonyForegroundApp(output: string): string | undefined {
  if (!output || !output.trim()) return undefined;

  // 1. Parse `aa dump -a` mission/ability blocks for FOREGROUND / ACTIVE / RESUMED records
  const blocks = output.split(/(?=AbilityRecord ID\b|Mission ID\b)/);
  for (const block of blocks) {
    if (!/state\s*#(?:FOREGROUND|ACTIVE|RESUMED)\b/i.test(block)) continue;
    const bundleMatch = /bundle\s+name\s*\[([^\]]+)\]/i.exec(block);
    if (bundleMatch?.[1]?.trim()) return bundleMatch[1].trim();
    const appMatch = /app\s+name\s*\[([^\]]+)\]/i.exec(block);
    if (appMatch?.[1]?.trim()) return appMatch[1].trim();
    const missionMatch = /mission\s+name\s*#\[#?([A-Za-z0-9._-]+):/i.exec(block);
    if (missionMatch?.[1]?.trim()) return missionMatch[1].trim();
  }

  // 2. Fallback: parse `hidumper -s WindowManagerService -a -a`
  const focusIdMatch = /Focus\s+window:\s*(\d+)/i.exec(output);
  if (focusIdMatch?.[1]) {
    const focusWinId = focusIdMatch[1];
    for (const line of output.split(/\r?\n/)) {
      if (!new RegExp(`\\b${focusWinId}\\b`).test(line)) continue;
      // Match reverse-DNS bundle name token on the focused window row
      const pkgMatch = /\b([a-zA-Z][a-zA-Z0-9_]*(?:\.[a-zA-Z0-9_]+){1,})\b/.exec(line);
      if (pkgMatch?.[1]) return pkgMatch[1];
    }
  }

  const directBundle = /(?:bundleName|BundleName)\s*[:=]\s*([A-Za-z0-9._-]+)/.exec(output);
  if (directBundle?.[1]?.trim()) return directBundle[1].trim();

  return undefined;
}

/**
 * Parses HarmonyOS screen resolution from `hidumper -s RenderService -a screen`.
 */
export function parseHarmonyScreenSize(output: string): MobileCuaScreenSize | undefined {
  if (!output) return undefined;
  const patterns = [
    /activeMode:\s*(\d+)\s*x\s*(\d+)/i,
    /physical\s+screen\s+resolution:\s*(\d+)\s*x\s*(\d+)/i,
    /render\s+size:\s*(\d+)\s*x\s*(\d+)/i,
    /screenSize:\s*(\d+)\s*x\s*(\d+)/i,
    /width\s*[:=]\s*(\d+)\s*[,;\s]+height\s*[:=]\s*(\d+)/i,
  ];
  for (const re of patterns) {
    const m = re.exec(output);
    if (!m) continue;
    const width = Number(m[1]);
    const height = Number(m[2]);
    if (Number.isFinite(width) && width > 0 && Number.isFinite(height) && height > 0) {
      return { width: Math.round(width), height: Math.round(height) };
    }
  }
  return undefined;
}

/**
 * Parses `bundleName` or `bundleName/AbilityName`, rejecting shell metacharacters.
 */
export function parseHarmonyAppTarget(appId: string): { bundleName: string; abilityName: string } {
  const trimmed = appId.trim();
  if (!trimmed) {
    throw new MobileCuaError("UNSUPPORTED_ACTION", "HarmonyOS appId must not be empty");
  }
  const parts = trimmed.split("/");
  if (parts.length > 2) {
    throw new MobileCuaError("UNSUPPORTED_ACTION", `Invalid HarmonyOS appId "${appId}"`);
  }
  const bundleName = parts[0]?.trim() ?? "";
  const abilityName = parts[1]?.trim() || "EntryAbility";
  if (!SAFE_HARMONY_IDENT_RE.test(bundleName) || !SAFE_HARMONY_IDENT_RE.test(abilityName)) {
    throw new MobileCuaError(
      "UNSUPPORTED_ACTION",
      `Invalid characters in HarmonyOS app target "${appId}"`,
    );
  }
  return { bundleName, abilityName };
}

/**
 * Maps a swipe distance and desired durationMs into a bounded HarmonyOS `uitest` swipe velocity (px/s).
 */
export function computeHarmonySwipeVelocity(
  x1: number,
  y1: number,
  x2: number,
  y2: number,
  durationMs = 300,
): number {
  const dist = Math.hypot(x2 - x1, y2 - y1);
  const clampedDurSec = Math.max(0.05, Math.min(5, durationMs / 1000));
  const rawVelocity = dist > 0 ? Math.round(dist / clampedDurSec) : 600;
  return Math.max(200, Math.min(4000, rawVelocity));
}

function detectImageMimeType(
  data: Buffer,
  fallback: "image/jpeg" | "image/png",
): "image/jpeg" | "image/png" {
  if (
    data.byteLength >= 4 &&
    data[0] === 0x89 &&
    data[1] === 0x50 &&
    data[2] === 0x4e &&
    data[3] === 0x47
  ) {
    return "image/png";
  }
  if (data.byteLength >= 2 && data[0] === 0xff && data[1] === 0xd8) {
    return "image/jpeg";
  }
  return fallback;
}

function extractBundleNameFromLayout(layout: unknown): string | undefined {
  if (!layout || typeof layout !== "object" || Array.isArray(layout)) return undefined;
  const rec = layout as Record<string, unknown>;
  const attrs =
    rec.attributes && typeof rec.attributes === "object" && !Array.isArray(rec.attributes)
      ? (rec.attributes as Record<string, unknown>)
      : rec;
  const bn = attrs.bundleName;
  return typeof bn === "string" && bn.trim().length > 0 ? bn.trim() : undefined;
}

export interface HarmonyActionPayload {
  action: MobileCuaActionParams["action"];
  x?: number;
  y?: number;
  endX?: number;
  endY?: number;
  durationMs?: number;
  text?: string;
  key?: string;
  appId?: string;
  url?: string;
  targetNode?: MobileCuaElementNode;
}

export interface HarmonyHdcAdapterOptions {
  hdcBin?: string | null;
  runSubprocess?: (
    command: string,
    args: readonly string[],
    opts?: { timeoutMs?: number; signal?: AbortSignal; maxBytes?: number },
  ) => Promise<SafeSubprocessResult>;
  env?: NodeJS.ProcessEnv;
  platform?: NodeJS.Platform;
  homeDir?: string;
}

/**
 * Cross-platform HarmonyOS / OpenHarmony `hdc` + on-device `uitest` / `snapshot_display` / `aa`
 * adapter using `runSafeMobileSubprocess` (`shell: false`, sanitized env, `killProcessTree`).
 */
export class HarmonyHdcAdapter {
  private readonly hdcBin: string | null;
  private readonly runSubprocess: NonNullable<HarmonyHdcAdapterOptions["runSubprocess"]>;

  constructor(opts: HarmonyHdcAdapterOptions = {}) {
    this.hdcBin =
      opts.hdcBin !== undefined
        ? opts.hdcBin
        : resolveHdcBinary({
            env: opts.env,
            platform: opts.platform,
            homeDir: opts.homeDir,
          });
    this.runSubprocess = opts.runSubprocess ?? runSafeMobileSubprocess;
  }

  public hasHdc(): boolean {
    return Boolean(this.hdcBin);
  }

  public getHdcBin(): string | null {
    return this.hdcBin;
  }

  private requireHdcBin(): string {
    if (!this.hdcBin) {
      throw new MobileCuaError(
        "DRIVER_UNAVAILABLE",
        "HarmonyOS hdc binary not found on PATH or standard DevEco SDK locations",
      );
    }
    return this.hdcBin;
  }

  private assertSafeConnectKey(connectKey: string): string {
    const trimmed = connectKey.trim();
    if (!trimmed || /[\0\r\n]/.test(trimmed)) {
      throw new MobileCuaError("DEVICE_NOT_FOUND", `Invalid HarmonyOS connectKey "${connectKey}"`);
    }
    return trimmed;
  }

  private async runHdc(
    args: readonly string[],
    opts?: { timeoutMs?: number; signal?: AbortSignal; maxBytes?: number },
  ): Promise<SafeSubprocessResult> {
    const bin = this.requireHdcBin();
    return this.runSubprocess(bin, args, opts);
  }

  private async removeRemoteTempFile(connectKey: string, remotePath: string): Promise<void> {
    if (!this.hdcBin) return;
    await this.runSubprocess(
      this.hdcBin,
      ["-t", connectKey, "shell", "rm", "-f", remotePath],
      { timeoutMs: 3_000 },
    ).catch(() => undefined);
  }

  /**
   * Verifies `hdc -v` (or fallback `hdc version`) exits 0 within 3s.
   */
  public async probeAvailability(opts?: {
    timeoutMs?: number;
    signal?: AbortSignal;
  }): Promise<boolean> {
    if (!this.hdcBin) return false;
    const timeoutMs = Math.max(500, Math.min(3_000, opts?.timeoutMs ?? 3_000));
    try {
      const vRes = await this.runSubprocess(this.hdcBin, ["-v"], {
        timeoutMs,
        signal: opts?.signal,
      });
      if (vRes.exitCode === 0) return true;
    } catch {
      // Try `hdc version` fallback below
    }
    try {
      const verRes = await this.runSubprocess(this.hdcBin, ["version"], {
        timeoutMs,
        signal: opts?.signal,
      });
      return verRes.exitCode === 0;
    } catch {
      return false;
    }
  }

  /**
   * Lists connected HarmonyOS targets via `hdc list targets`, heuristically classifying
   * emulator vs real device and best-effort enriching metadata without failing discovery.
   */
  public async listDevices(opts?: {
    includeOffline?: boolean;
    timeoutMs?: number;
    signal?: AbortSignal;
  }): Promise<MobileCuaDeviceInfo[]> {
    if (!this.hdcBin) return [];
    const res = await this.runSubprocess(this.hdcBin, ["list", "targets"], {
      timeoutMs: opts?.timeoutMs ?? 4_000,
      signal: opts?.signal,
    }).catch(() => null);
    if (!res || res.exitCode !== 0) return [];

    const targets = parseHarmonyListTargets(res.stdout, opts?.includeOffline ?? false);
    const enriched = await Promise.all(
      targets.map(async (target): Promise<MobileCuaDeviceInfo> => {
        const kind: MobileCuaDeviceInfo["kind"] = isLikelyHarmonyEmulator(target.connectKey)
          ? "emulator"
          : "real";
        if (target.state !== "online") {
          return {
            deviceId: target.connectKey,
            name: target.connectKey,
            platform: "harmony",
            kind,
            state: target.state,
            driver: "harmony_hdc",
          };
        }

        const metaTimeoutMs = 2_000;
        const [modelOut, osOut, screenOut, fgApp] = await Promise.all([
          this.runSubprocess(
            this.hdcBin!,
            ["-t", target.connectKey, "shell", "param", "get", "const.product.model"],
            { timeoutMs: metaTimeoutMs, signal: opts?.signal },
          ).catch(() => null),
          this.runSubprocess(
            this.hdcBin!,
            ["-t", target.connectKey, "shell", "param", "get", "const.product.software.version"],
            { timeoutMs: metaTimeoutMs, signal: opts?.signal },
          ).catch(() => null),
          this.runSubprocess(
            this.hdcBin!,
            ["-t", target.connectKey, "shell", "hidumper", "-s", "RenderService", "-a", "screen"],
            { timeoutMs: metaTimeoutMs, signal: opts?.signal },
          ).catch(() => null),
          this.getForegroundApp(target.connectKey, {
            timeoutMs: metaTimeoutMs,
            signal: opts?.signal,
          }).catch(() => undefined),
        ]);

        const model =
          modelOut && modelOut.exitCode === 0 && modelOut.stdout.trim()
            ? modelOut.stdout.trim().split(/\r?\n/)[0]?.trim()
            : undefined;
        const osVersion =
          osOut && osOut.exitCode === 0 && osOut.stdout.trim()
            ? osOut.stdout.trim().split(/\r?\n/)[0]?.trim()
            : undefined;
        const screenSize =
          screenOut && screenOut.exitCode === 0
            ? parseHarmonyScreenSize(screenOut.stdout)
            : undefined;

        return {
          deviceId: target.connectKey,
          name: model ? `${model} (${target.connectKey})` : target.connectKey,
          platform: "harmony",
          kind,
          state: target.state,
          ...(model ? { model } : {}),
          ...(osVersion ? { osVersion } : {}),
          ...(screenSize ? { screenSize } : {}),
          ...(fgApp ? { foregroundApp: fgApp } : {}),
          driver: "harmony_hdc",
        };
      }),
    );

    return enriched;
  }

  /**
   * Best-effort foreground bundle lookup via `aa dump -a` with `hidumper` fallback so
   * hard-denylist (`APP_DENYLISTED`) and `allowlistApps` policies work identically to Android/iOS.
   */
  public async getForegroundApp(
    connectKey: string,
    opts?: { timeoutMs?: number; signal?: AbortSignal },
  ): Promise<string | undefined> {
    if (!this.hdcBin) return undefined;
    const target = this.assertSafeConnectKey(connectKey);
    const timeoutMs = opts?.timeoutMs ?? 4_000;

    const aaRes = await this.runSubprocess(
      this.hdcBin,
      ["-t", target, "shell", "aa", "dump", "-a"],
      { timeoutMs, signal: opts?.signal },
    ).catch(() => null);
    if (aaRes && aaRes.exitCode === 0) {
      const parsed = parseHarmonyForegroundApp(aaRes.stdout);
      if (parsed) return parsed;
    }

    const wmRes = await this.runSubprocess(
      this.hdcBin,
      ["-t", target, "shell", "hidumper", "-s", "WindowManagerService", "-a", "-a"],
      { timeoutMs, signal: opts?.signal },
    ).catch(() => null);
    if (wmRes && wmRes.exitCode === 0) {
      return parseHarmonyForegroundApp(wmRes.stdout);
    }
    return undefined;
  }

  /**
   * Dumps HarmonyOS `uitest` layout JSON to a unique remote temp file, pulls it to a local
   * `mktemp` dir, parses the JSON, and unconditionally removes both remote & local temp files.
   */
  public async dumpLayout(
    connectKey: string,
    opts?: { timeoutMs?: number; signal?: AbortSignal },
  ): Promise<{ layout: unknown; foregroundApp?: string }> {
    const target = this.assertSafeConnectKey(connectKey);
    const timeoutMs = opts?.timeoutMs ?? 12_000;
    const uid = randomUUID().replaceAll("-", "");
    const remotePath = `/data/local/tmp/nous_layout_${uid}.json`;
    const workDir = realpathSync(mkdtempSync(join(tmpdir(), "nous-hdc-layout-")));
    const localPath = join(workDir, "layout.json");

    try {
      const dumpRes = await this.runHdc(
        ["-t", target, "shell", "uitest", "dumpLayout", "-p", remotePath],
        { timeoutMs, signal: opts?.signal },
      );
      if (dumpRes.exitCode !== 0) {
        throw new MobileCuaError(
          "DRIVER_UNAVAILABLE",
          `hdc uitest dumpLayout failed: ${dumpRes.stderr.trim() || dumpRes.stdout.trim() || `exit ${dumpRes.exitCode}`}`,
        );
      }

      const recvRes = await this.runHdc(
        ["-t", target, "file", "recv", remotePath, localPath],
        { timeoutMs, signal: opts?.signal },
      );
      if (recvRes.exitCode !== 0) {
        throw new MobileCuaError(
          "DRIVER_UNAVAILABLE",
          `hdc file recv layout failed: ${recvRes.stderr.trim() || recvRes.stdout.trim() || `exit ${recvRes.exitCode}`}`,
        );
      }

      const rawText = readFileSync(localPath, "utf8");
      let layout: unknown;
      try {
        layout = JSON.parse(rawText);
      } catch (parseErr) {
        throw new MobileCuaError(
          "DRIVER_UNAVAILABLE",
          `Failed to parse HarmonyOS uitest layout JSON: ${parseErr instanceof Error ? parseErr.message : String(parseErr)}`,
        );
      }
      const foregroundApp = extractBundleNameFromLayout(layout);
      return {
        layout,
        ...(foregroundApp ? { foregroundApp } : {}),
      };
    } finally {
      await this.removeRemoteTempFile(target, remotePath);
      try {
        rmSync(workDir, { recursive: true, force: true });
      } catch {
        // ignore local temp cleanup failures
      }
    }
  }

  /**
   * Captures a display screenshot via `snapshot_display`, pulls it via `hdc file recv`, validates
   * `<= 4 MiB`, and unconditionally cleans up both remote and local temporary files.
   */
  public async screenshot(
    connectKey: string,
    opts?: {
      format?: "jpeg" | "png";
      maxBytes?: number;
      timeoutMs?: number;
      signal?: AbortSignal;
    },
  ): Promise<{ data: Buffer; mimeType: "image/jpeg" | "image/png" }> {
    const target = this.assertSafeConnectKey(connectKey);
    const timeoutMs = opts?.timeoutMs ?? 12_000;
    const maxBytes = opts?.maxBytes ?? MOBILE_HARMONY_MAX_SCREENSHOT_BYTES;
    const requestedFormat = opts?.format ?? "jpeg";
    const ext = requestedFormat === "png" ? "png" : "jpeg";
    const uid = randomUUID().replaceAll("-", "");
    let remotePath = `/data/local/tmp/nous_shot_${uid}.${ext}`;
    const workDir = realpathSync(mkdtempSync(join(tmpdir(), "nous-hdc-shot-")));
    let localPath = join(workDir, `shot.${ext}`);

    try {
      let snapRes = await this.runHdc(
        ["-t", target, "shell", "snapshot_display", "-f", remotePath],
        { timeoutMs, signal: opts?.signal },
      );

      // Some OpenHarmony builds only support .jpeg in `snapshot_display`; fallback cleanly if .png fails.
      if (snapRes.exitCode !== 0 && ext === "png") {
        await this.removeRemoteTempFile(target, remotePath);
        remotePath = `/data/local/tmp/nous_shot_${uid}.jpeg`;
        localPath = join(workDir, "shot.jpeg");
        snapRes = await this.runHdc(
          ["-t", target, "shell", "snapshot_display", "-f", remotePath],
          { timeoutMs, signal: opts?.signal },
        );
      }

      if (snapRes.exitCode !== 0) {
        throw new MobileCuaError(
          "DRIVER_UNAVAILABLE",
          `hdc snapshot_display failed: ${snapRes.stderr.trim() || snapRes.stdout.trim() || `exit ${snapRes.exitCode}`}`,
        );
      }

      const recvRes = await this.runHdc(
        ["-t", target, "file", "recv", remotePath, localPath],
        { timeoutMs, signal: opts?.signal },
      );
      if (recvRes.exitCode !== 0) {
        throw new MobileCuaError(
          "DRIVER_UNAVAILABLE",
          `hdc file recv screenshot failed: ${recvRes.stderr.trim() || recvRes.stdout.trim() || `exit ${recvRes.exitCode}`}`,
        );
      }

      const data = readFileSync(localPath);
      if (data.byteLength === 0) {
        throw new MobileCuaError("DRIVER_UNAVAILABLE", "HarmonyOS snapshot_display produced empty file");
      }
      if (data.byteLength > maxBytes) {
        throw new MobileCuaError(
          "DRIVER_UNAVAILABLE",
          `HarmonyOS screenshot (${data.byteLength} bytes) exceeds ${maxBytes} byte limit`,
        );
      }
      const fallbackMime = remotePath.endsWith(".png") ? "image/png" : "image/jpeg";
      const mimeType = detectImageMimeType(data, fallbackMime);
      return { data, mimeType };
    } finally {
      await this.removeRemoteTempFile(target, remotePath);
      try {
        rmSync(workDir, { recursive: true, force: true });
      } catch {
        // ignore local temp cleanup failures
      }
    }
  }

  /**
   * Executes all 11 Mobile CUA actions on a HarmonyOS device via safe `shell: false` `hdc` calls.
   */
  public async executeAction(
    connectKey: string,
    payload: HarmonyActionPayload,
    opts?: { timeoutMs?: number; signal?: AbortSignal },
  ): Promise<void> {
    const target = this.assertSafeConnectKey(connectKey);
    const timeoutMs = opts?.timeoutMs ?? 10_000;
    const x = Math.max(0, Math.round(payload.x ?? 0));
    const y = Math.max(0, Math.round(payload.y ?? 0));

    let shellArgs: string[];
    switch (payload.action) {
      case "tap":
        shellArgs = ["uitest", "uiInput", "click", String(x), String(y)];
        break;
      case "double_tap":
        shellArgs = ["uitest", "uiInput", "doubleClick", String(x), String(y)];
        break;
      case "long_press":
        shellArgs = ["uitest", "uiInput", "longClick", String(x), String(y)];
        break;
      case "swipe": {
        const ex = Math.max(0, Math.round(payload.endX ?? x));
        const ey = Math.max(0, Math.round(payload.endY ?? y));
        const velocity = computeHarmonySwipeVelocity(x, y, ex, ey, payload.durationMs);
        shellArgs = [
          "uitest",
          "uiInput",
          "swipe",
          String(x),
          String(y),
          String(ex),
          String(ey),
          String(velocity),
        ];
        break;
      }
      case "type_text": {
        if (payload.targetNode?.isPassword) {
          throw new MobileCuaError(
            "PASSWORD_FIELD_BLOCKED",
            "Refusing type_text into HarmonyOS password field",
          );
        }
        const text = payload.text ?? "";
        const quoted = escapeRemotePosixShellArg(text);
        shellArgs = ["uitest", "uiInput", "inputText", String(x), String(y), quoted];
        break;
      }
      case "back":
        shellArgs = ["uitest", "uiInput", "keyEvent", "Back"];
        break;
      case "home":
        shellArgs = ["uitest", "uiInput", "keyEvent", "Home"];
        break;
      case "press_key": {
        const rawKey = (payload.key ?? "").trim();
        const lowerKey = rawKey.toLowerCase();
        const mapped =
          HARMONY_UITEST_KEY_EVENTS[lowerKey] ??
          (/^\d+$/.test(rawKey) && Number.parseInt(rawKey, 10) > 0 ? rawKey : undefined);
        if (!mapped) {
          throw new MobileCuaError("UNSUPPORTED_ACTION", `Unknown HarmonyOS key "${payload.key}"`);
        }
        shellArgs = ["uitest", "uiInput", "keyEvent", mapped];
        break;
      }
      case "launch_app": {
        const { bundleName, abilityName } = parseHarmonyAppTarget(payload.appId ?? "");
        shellArgs = ["aa", "start", "-b", bundleName, "-a", abilityName];
        break;
      }
      case "stop_app": {
        const { bundleName } = parseHarmonyAppTarget(payload.appId ?? "");
        shellArgs = ["aa", "force-stop", bundleName];
        break;
      }
      case "open_url": {
        const safeUrl = assertSafeMobileOpenUrl(payload.url ?? "");
        shellArgs = [
          "aa",
          "start",
          "-A",
          "ohos.want.action.viewData",
          "-U",
          escapeRemotePosixShellArg(safeUrl),
        ];
        break;
      }
    }

    const res = await this.runHdc(["-t", target, "shell", ...shellArgs], {
      timeoutMs,
      signal: opts?.signal,
    });
    if (res.exitCode !== 0) {
      const detail =
        payload.action === "type_text"
          ? `exit ${res.exitCode}`
          : res.stderr.trim() || res.stdout.trim() || `exit ${res.exitCode}`;
      throw new MobileCuaError(
        "DRIVER_UNAVAILABLE",
        `HarmonyOS hdc ${payload.action} failed: ${detail}`,
      );
    }
  }
}
