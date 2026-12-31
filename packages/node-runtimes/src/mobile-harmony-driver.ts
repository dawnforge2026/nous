import { randomUUID } from "node:crypto";
import { existsSync, mkdtempSync, readFileSync, realpathSync, rmSync } from "node:fs";
import { homedir, tmpdir } from "node:os";
import { join } from "node:path";
import {
  parseMobileDeviceHostPort,
  type MobileCuaActionParams,
  type MobileCuaDeviceInfo,
  type MobileCuaDeviceTransport,
  type MobileCuaElementNode,
  type MobileCuaScreenSize,
} from "@nous/protocol";
import { MobileCuaError } from "./mobile-cua-error.js";
import {
  HarmonyUitestDaemonClient,
  reapStaleHarmonyUitestProcesses,
} from "./mobile-drivers/harmony-uitest-daemon.js";
import {
  assertSafeMobileOpenUrl,
  runSafeMobileSubprocess,
  type SafeSubprocessResult,
} from "./mobile-hot-driver.js";
import { findExecutableInDirs, findExecutableOnPath } from "./platform/process-tree.js";

export * from "./mobile-drivers/harmony-uitest-daemon.js";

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

const HARMONY_SYSTEM_CHROME_BUNDLES = new Set([
  "com.ohos.sceneboard",
  "com.huawei.hmos.sceneboard",
  "com.ohos.systemui",
  "com.huawei.hmos.systemui",
  "com.ohos.launcher",
  "com.huawei.hmos.launcher",
  "com.ohos.screenlock",
  "com.huawei.hmos.screenlock",
]);

export function isHarmonySystemChromeBundle(bundleName?: string | null): boolean {
  const norm = (bundleName ?? "").trim().toLowerCase();
  if (!norm) return false;
  return (
    HARMONY_SYSTEM_CHROME_BUNDLES.has(norm) ||
    norm.endsWith(".sceneboard") ||
    norm.endsWith(".systemui")
  );
}

/**
 * Prefers a non-system-chrome HarmonyOS bundleName from layout (`WindowScene`/`Stage`)
 * over `aa dump` / `WindowManagerService` chrome noise.
 */
export function pickPreferredHarmonyForeground(
  layoutBundle?: string,
  liveBundle?: string,
): string | undefined {
  const cleanLayout = layoutBundle?.trim() || undefined;
  const cleanLive = liveBundle?.trim() || undefined;
  if (cleanLayout && !isHarmonySystemChromeBundle(cleanLayout)) {
    return cleanLayout;
  }
  if (cleanLive && !isHarmonySystemChromeBundle(cleanLive)) {
    return cleanLive;
  }
  return cleanLayout ?? cleanLive;
}

function isHdcCommandError(res: SafeSubprocessResult): boolean {
  if (res.exitCode !== 0) return true;
  const combined = `${res.stdout}\n${res.stderr}`;
  if (/\[Fail\]/i.test(combined)) return true;
  if (/^\s*error:/im.test(combined)) return true;
  if (/(?:no such file|file not exist|open file failed|cannot open|failed to open)/i.test(combined)) {
    return true;
  }
  return false;
}

function inferHarmonyTransport(connectKey: string, kind: MobileCuaDeviceInfo["kind"]): MobileCuaDeviceTransport {
  if (kind === "emulator") return "emulator";
  if (parseMobileDeviceHostPort(connectKey) !== null) return "tcp";
  return "usb";
}

/**
 * Best-effort parser for HarmonyOS foreground bundle name from `aa dump -a` or
 * `hidumper -s WindowManagerService -a -a`.
 */
export function parseHarmonyForegroundApp(output: string): string | undefined {
  if (!output || !output.trim()) return undefined;

  // 1. Parse `aa dump -a` without detaching `Mission ID` from its `AbilityRecord` children.
  //    Collect all FOREGROUND / ACTIVE / RESUMED bundles and prefer real user apps over
  //    always-foreground system chrome (sceneboard / systemui / launcher).
  const aaCandidates: string[] = [];
  let currentMissionBundle: string | undefined;
  let currentAbilityBundle: string | undefined;
  let currentAbilityState: string | undefined;

  const flushAbility = () => {
    if (
      currentAbilityState &&
      /^(?:FOREGROUND|ACTIVE|RESUMED)$/i.test(currentAbilityState)
    ) {
      const candidate = currentAbilityBundle ?? currentMissionBundle;
      if (candidate) aaCandidates.push(candidate);
    }
    currentAbilityBundle = undefined;
    currentAbilityState = undefined;
  };

  for (const rawLine of output.split(/\r?\n/)) {
    const line = rawLine.trim();
    if (!line) continue;

    if (/^Mission ID\b/i.test(line)) {
      flushAbility();
      const missionMatch = /mission\s+name\s*#\[#?([A-Za-z0-9._-]+):/i.exec(line);
      currentMissionBundle = missionMatch?.[1]?.trim() || undefined;
      continue;
    }
    if (/^AbilityRecord ID\b/i.test(line)) {
      flushAbility();
      continue;
    }
    const bundleMatch = /bundle\s+name\s*\[([^\]]+)\]/i.exec(line);
    if (bundleMatch?.[1]?.trim()) {
      currentAbilityBundle = bundleMatch[1].trim();
      continue;
    }
    const appMatch = /app\s+name\s*\[([^\]]+)\]/i.exec(line);
    if (appMatch?.[1]?.trim() && !currentAbilityBundle) {
      currentAbilityBundle = appMatch[1].trim();
      continue;
    }
    const stateMatch = /state\s*#([A-Za-z_]+)/i.exec(line);
    if (stateMatch?.[1]) {
      currentAbilityState = stateMatch[1].trim();
      continue;
    }
  }
  flushAbility();

  if (aaCandidates.length > 0) {
    const nonChrome = aaCandidates.find((b) => !isHarmonySystemChromeBundle(b));
    return nonChrome ?? aaCandidates[0];
  }

  // 2. Fallback: parse `hidumper -s WindowManagerService -a -a` matching the exact `WinId` column
  const focusIdMatch = /Focus\s+window:\s*(\d+)/i.exec(output);
  if (focusIdMatch?.[1]) {
    const focusWinId = focusIdMatch[1];
    const lines = output.split(/\r?\n/);
    let winIdColIdx = -1;
    let windowNameColIdx = 0;

    for (const rawLine of lines) {
      const trimmed = rawLine.trim();
      if (!trimmed) continue;
      if (/\bWindowName\b/i.test(trimmed) && /\bWinId\b/i.test(trimmed)) {
        const headers = trimmed.split(/\s+/);
        winIdColIdx = headers.findIndex((h) => h.toLowerCase() === "winid");
        const nameIdx = headers.findIndex((h) => h.toLowerCase() === "windowname");
        if (nameIdx >= 0) windowNameColIdx = nameIdx;
        continue;
      }
      const cols = trimmed.split(/\s+/);
      const effectiveWinIdIdx = winIdColIdx >= 0 ? winIdColIdx : 3;
      if (cols.length <= effectiveWinIdIdx) continue;
      if (cols[effectiveWinIdIdx] !== focusWinId) continue;

      const winNameToken = cols[windowNameColIdx] ?? cols[0] ?? "";
      // Strip trailing window index suffix if attached (e.g. `com.example.app0` -> check reverse-DNS token)
      const pkgMatch = /^([a-zA-Z][a-zA-Z0-9_]*(?:\.[a-zA-Z0-9_]+){1,})/.exec(winNameToken);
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

function parseHarmonyBoundsRect(raw: unknown): { x: number; y: number; width: number; height: number } | undefined {
  if (typeof raw === "string") {
    const m = /^\[\s*(-?\d+)\s*,\s*(-?\d+)\s*\]\[\s*(-?\d+)\s*,\s*(-?\d+)\s*\]$/.exec(raw.trim());
    if (!m) return undefined;
    const x1 = Number(m[1]);
    const y1 = Number(m[2]);
    const x2 = Number(m[3]);
    const y2 = Number(m[4]);
    if (!Number.isFinite(x1) || !Number.isFinite(y1) || !Number.isFinite(x2) || !Number.isFinite(y2)) {
      return undefined;
    }
    const width = Math.max(0, x2 - x1);
    const height = Math.max(0, y2 - y1);
    return width > 0 && height > 0 ? { x: x1, y: y1, width, height } : undefined;
  }
  if (raw && typeof raw === "object" && !Array.isArray(raw)) {
    const rec = raw as Record<string, unknown>;
    if (
      rec.left !== undefined &&
      rec.top !== undefined &&
      rec.right !== undefined &&
      rec.bottom !== undefined
    ) {
      const x1 = Number(rec.left);
      const y1 = Number(rec.top);
      const x2 = Number(rec.right);
      const y2 = Number(rec.bottom);
      if (Number.isFinite(x1) && Number.isFinite(y1) && Number.isFinite(x2) && Number.isFinite(y2)) {
        const width = Math.max(0, x2 - x1);
        const height = Math.max(0, y2 - y1);
        return width > 0 && height > 0 ? { x: x1, y: y1, width, height } : undefined;
      }
    }
    const x = Number(rec.x ?? 0);
    const y = Number(rec.y ?? 0);
    const width = Number(rec.width);
    const height = Number(rec.height);
    if (Number.isFinite(width) && Number.isFinite(height) && width > 0 && height > 0) {
      return { x: Number.isFinite(x) ? x : 0, y: Number.isFinite(y) ? y : 0, width, height };
    }
  }
  return undefined;
}

/**
 * Extracts authoritative layout coordinate space (`screenSize`) from the root (or largest
 * `WindowScene`/`Stage`) bounds in `uitest dumpLayout` JSON, overriding mismatched
 * `RenderService activeMode` resolutions (e.g. `720x1604` vs `1080x2406`).
 */
export function extractHarmonyScreenSizeFromLayout(layout: unknown): MobileCuaScreenSize | undefined {
  if (!layout || typeof layout !== "object") return undefined;
  const items = Array.isArray(layout) ? layout : [layout];

  let bestRoot: MobileCuaScreenSize | undefined;
  let bestScene: MobileCuaScreenSize | undefined;

  const inspectNode = (node: unknown, depth: number): void => {
    if (depth > 3 || !node || typeof node !== "object" || Array.isArray(node)) return;
    const rec = node as Record<string, unknown>;
    const attrs =
      rec.attributes && typeof rec.attributes === "object" && !Array.isArray(rec.attributes)
        ? (rec.attributes as Record<string, unknown>)
        : rec;
    const rawType = String(attrs.type ?? rec.type ?? "").trim().toLowerCase();
    const rect = parseHarmonyBoundsRect(attrs.bounds ?? attrs.origBounds);
    if (rect) {
      const candidate: MobileCuaScreenSize = {
        width: Math.round(rect.width),
        height: Math.round(rect.height),
      };
      const area = candidate.width * candidate.height;
      if (depth === 0 || rawType === "root") {
        if (!bestRoot || area > bestRoot.width * bestRoot.height) bestRoot = candidate;
      } else if (rawType === "windowscene" || rawType === "stage" || rawType === "root") {
        if (!bestScene || area > bestScene.width * bestScene.height) bestScene = candidate;
      }
    }
    if (Array.isArray(rec.children)) {
      for (const child of rec.children) inspectNode(child, depth + 1);
    }
  };

  for (const item of items) inspectNode(item, 0);
  return bestRoot ?? bestScene;
}

/**
 * Extracts foreground `bundleName` from HarmonyOS `uitest dumpLayout` JSON, checking root as well
 * as top-level `WindowScene`/`Stage` nodes and preferring non-system-chrome user apps.
 */
export function extractBundleNameFromLayout(layout: unknown): string | undefined {
  if (!layout || typeof layout !== "object") return undefined;
  const items = Array.isArray(layout) ? layout : [layout];
  const sceneCandidates: string[] = [];
  const otherCandidates: string[] = [];

  const inspect = (node: unknown, depth: number): void => {
    if (depth > 4 || !node || typeof node !== "object" || Array.isArray(node)) return;
    const rec = node as Record<string, unknown>;
    const attrs =
      rec.attributes && typeof rec.attributes === "object" && !Array.isArray(rec.attributes)
        ? (rec.attributes as Record<string, unknown>)
        : rec;
    const rawType = String(attrs.type ?? rec.type ?? "").trim().toLowerCase();
    const bn = typeof attrs.bundleName === "string" && attrs.bundleName.trim().length > 0
      ? attrs.bundleName.trim()
      : undefined;
    if (bn) {
      if (rawType === "windowscene" || rawType === "stage") {
        sceneCandidates.push(bn);
      } else {
        otherCandidates.push(bn);
      }
    }
    if (Array.isArray(rec.children)) {
      for (const child of rec.children) inspect(child, depth + 1);
    }
  };

  for (const item of items) inspect(item, 0);

  const preferredScene = sceneCandidates.find((b) => !isHarmonySystemChromeBundle(b));
  if (preferredScene) return preferredScene;
  const preferredOther = otherCandidates.find((b) => !isHarmonySystemChromeBundle(b));
  if (preferredOther) return preferredOther;
  return sceneCandidates[0] ?? otherCandidates[0];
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
  /** Optional local path to user-provided `agent.so` (or `NOUS_HARMONY_AGENT_SO_PATH`) enabling `:8012` persistent daemon. */
  agentSoPath?: string | null;
  /** Optional expected SHA-256 hex digest for `agent.so`. */
  expectedAgentSha256?: string;
  /** Optional injected `HarmonyUitestDaemonClient` for testing or sharing. */
  daemonClient?: HarmonyUitestDaemonClient;
}

/**
 * Cross-platform HarmonyOS / OpenHarmony `hdc` + on-device `uitest` / `snapshot_display` / `aa`
 * adapter using `runSafeMobileSubprocess` (`shell: false`, sanitized env, `killProcessTree`),
 * with optional persistent `:8012` `uitest start-daemon` fast path when `NOUS_HARMONY_AGENT_SO_PATH` exists.
 */
export class HarmonyHdcAdapter {
  private readonly hdcBin: string | null;
  private readonly runSubprocess: NonNullable<HarmonyHdcAdapterOptions["runSubprocess"]>;
  private readonly daemonClient: HarmonyUitestDaemonClient;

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
    this.daemonClient =
      opts.daemonClient ??
      new HarmonyUitestDaemonClient({
        hdcBin: this.hdcBin,
        agentSoPath: opts.agentSoPath,
        expectedAgentSha256: opts.expectedAgentSha256,
        env: opts.env,
        platform: opts.platform,
        runSubprocess: this.runSubprocess,
      });
  }

  public hasHdc(): boolean {
    return Boolean(this.hdcBin);
  }

  public getHdcBin(): string | null {
    return this.hdcBin;
  }

  public hasUitestDaemon(): boolean {
    return this.daemonClient.isEnabled();
  }

  public getUitestDaemonClient(): HarmonyUitestDaemonClient {
    return this.daemonClient;
  }

  /**
   * Reaps stale `uitest start-daemon` processes on the target device to prevent
   * `uitest-api does not allow calling concurrently` lockouts.
   */
  public async reapStaleUitest(
    connectKey: string,
    opts?: { timeoutMs?: number; signal?: AbortSignal },
  ): Promise<{ killedPids: number[] }> {
    const bin = this.requireHdcBin();
    return reapStaleHarmonyUitestProcesses(connectKey, {
      hdcBin: bin,
      runSubprocess: this.runSubprocess,
      timeoutMs: opts?.timeoutMs,
      signal: opts?.signal,
    });
  }

  public async dispose(): Promise<void> {
    await this.daemonClient.dispose();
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
        const transport = inferHarmonyTransport(target.connectKey, kind);
        if (target.state !== "online") {
          return {
            deviceId: target.connectKey,
            name: target.connectKey,
            platform: "harmony",
            kind,
            transport,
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
          transport,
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
   * Dumps HarmonyOS `uitest` layout JSON, preferring the persistent `:8012` daemon fast path
   * (`Captures/captureLayout`) when `NOUS_HARMONY_AGENT_SO_PATH` is configured, with transparent
   * zero-regression fallback to `hdc shell uitest dumpLayout` + `hdc file recv`.
   * Extracts authoritative layout `screenSize` and `foregroundApp`, and fires-and-forgets remote
   * temp cleanup while unconditionally cleaning local temp files on the fallback path.
   */
  public async dumpLayout(
    connectKey: string,
    opts?: { timeoutMs?: number; signal?: AbortSignal },
  ): Promise<{ layout: unknown; foregroundApp?: string; screenSize?: MobileCuaScreenSize }> {
    const target = this.assertSafeConnectKey(connectKey);
    const timeoutMs = opts?.timeoutMs ?? 12_000;

    if (this.daemonClient.isEnabled()) {
      try {
        const layout = await this.daemonClient.captureLayout(target, {
          timeoutMs,
          signal: opts?.signal,
        });
        const foregroundApp = extractBundleNameFromLayout(layout);
        const screenSize = extractHarmonyScreenSizeFromLayout(layout);
        return {
          layout,
          ...(foregroundApp ? { foregroundApp } : {}),
          ...(screenSize ? { screenSize } : {}),
        };
      } catch (err) {
        if (opts?.signal?.aborted) throw err;
        // Transparent zero-regression fallback to `hdc shell uitest dumpLayout` + `hdc file recv`
      }
    }

    const uid = randomUUID().replaceAll("-", "");
    const remotePath = `/data/local/tmp/nous_layout_${uid}.json`;
    const workDir = realpathSync(mkdtempSync(join(tmpdir(), "nous-hdc-layout-")));
    const localPath = join(workDir, "layout.json");

    try {
      const dumpRes = await this.runHdc(
        ["-t", target, "shell", "uitest", "dumpLayout", "-p", remotePath],
        { timeoutMs, signal: opts?.signal },
      );
      if (isHdcCommandError(dumpRes)) {
        throw new MobileCuaError(
          "DRIVER_UNAVAILABLE",
          `hdc uitest dumpLayout failed: ${dumpRes.stderr.trim() || dumpRes.stdout.trim() || `exit ${dumpRes.exitCode}`}`,
        );
      }

      const recvRes = await this.runHdc(
        ["-t", target, "file", "recv", remotePath, localPath],
        { timeoutMs, signal: opts?.signal },
      );
      if (isHdcCommandError(recvRes) || !existsSync(localPath)) {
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
      const screenSize = extractHarmonyScreenSizeFromLayout(layout);
      return {
        layout,
        ...(foregroundApp ? { foregroundApp } : {}),
        ...(screenSize ? { screenSize } : {}),
      };
    } finally {
      void this.removeRemoteTempFile(target, remotePath);
      try {
        rmSync(workDir, { recursive: true, force: true });
      } catch {
        // ignore local temp cleanup failures
      }
    }
  }

  /**
   * Captures a display screenshot via `snapshot_display` (defaulting to `.jpeg`, since HarmonyOS
   * `snapshot_display -f` rejects `.png` while still exiting 0) with `uitest screenCap -p` `.png`
   * fallback, validates stdout/stderr `[Fail]`/`error:` AND `existsSync(localPath)` before reading,
   * enforces `<= 4 MiB`, and performs fire-and-forget remote temp cleanup.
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
    const uid = randomUUID().replaceAll("-", "");
    const workDir = realpathSync(mkdtempSync(join(tmpdir(), "nous-hdc-shot-")));
    const remotePathsToClean: string[] = [];

    const tryCaptureAndRecv = async (
      shellArgs: readonly string[],
      remotePath: string,
      localPath: string,
    ): Promise<{ ok: true; data: Buffer } | { ok: false; detail: string }> => {
      remotePathsToClean.push(remotePath);
      const snapRes = await this.runHdc(["-t", target, "shell", ...shellArgs], {
        timeoutMs,
        signal: opts?.signal,
      });
      if (isHdcCommandError(snapRes)) {
        return {
          ok: false,
          detail: snapRes.stderr.trim() || snapRes.stdout.trim() || `exit ${snapRes.exitCode}`,
        };
      }
      const recvRes = await this.runHdc(
        ["-t", target, "file", "recv", remotePath, localPath],
        { timeoutMs, signal: opts?.signal },
      );
      if (isHdcCommandError(recvRes) || !existsSync(localPath)) {
        return {
          ok: false,
          detail: recvRes.stderr.trim() || recvRes.stdout.trim() || `file not received (${localPath})`,
        };
      }
      const data = readFileSync(localPath);
      if (data.byteLength === 0) {
        return { ok: false, detail: "captured screenshot file is empty" };
      }
      return { ok: true, data };
    };

    try {
      // Primary: `snapshot_display -f <remote>.jpeg` (universally accepted on HarmonyOS/OpenHarmony)
      const jpegRemote = `/data/local/tmp/nous_shot_${uid}.jpeg`;
      const jpegLocal = join(workDir, "shot.jpeg");
      let attempt = await tryCaptureAndRecv(
        ["snapshot_display", "-f", jpegRemote],
        jpegRemote,
        jpegLocal,
      );
      let usedRemote = jpegRemote;

      // Fallback: `uitest screenCap -p <remote>.png` when snapshot_display fails or is unsupported
      if (!attempt.ok) {
        const pngRemote = `/data/local/tmp/nous_shot_${uid}.png`;
        const pngLocal = join(workDir, "shot.png");
        const fallback = await tryCaptureAndRecv(
          ["uitest", "screenCap", "-p", pngRemote],
          pngRemote,
          pngLocal,
        );
        if (fallback.ok) {
          attempt = fallback;
          usedRemote = pngRemote;
        } else {
          throw new MobileCuaError(
            "DRIVER_UNAVAILABLE",
            `HarmonyOS screenshot failed (snapshot_display: ${attempt.detail}; uitest screenCap: ${fallback.detail})`,
          );
        }
      }

      const data = attempt.data;
      if (data.byteLength > maxBytes) {
        throw new MobileCuaError(
          "DRIVER_UNAVAILABLE",
          `HarmonyOS screenshot (${data.byteLength} bytes) exceeds ${maxBytes} byte limit`,
        );
      }
      const fallbackMime = usedRemote.endsWith(".png") ? "image/png" : "image/jpeg";
      const mimeType = detectImageMimeType(data, fallbackMime);
      return { data, mimeType };
    } finally {
      for (const remotePath of remotePathsToClean) {
        void this.removeRemoteTempFile(target, remotePath);
      }
      try {
        rmSync(workDir, { recursive: true, force: true });
      } catch {
        // ignore local temp cleanup failures
      }
    }
  }

  /**
   * Executes all 11 Mobile CUA actions on a HarmonyOS device via optional persistent `:8012`
   * `uitest` daemon (when user-configured `agent.so` exists) with transparent zero-regression
   * fallback to safe `shell: false` `hdc` calls.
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

    // Enforce password-field block strictly before any fast-path or fallback driver
    if (payload.action === "type_text" && payload.targetNode?.isPassword) {
      throw new MobileCuaError(
        "PASSWORD_FIELD_BLOCKED",
        "Refusing type_text into HarmonyOS password field",
      );
    }

    // Optional persistent `:8012` uitest daemon fast path (enabled ONLY when local `agent.so` exists)
    if (this.daemonClient.isEnabled()) {
      const handledByDaemon = await this.tryExecuteViaUitestDaemon(target, payload, {
        x,
        y,
        timeoutMs,
        signal: opts?.signal,
      });
      if (handledByDaemon) {
        return;
      }
    }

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

  private async tryExecuteViaUitestDaemon(
    target: string,
    payload: HarmonyActionPayload,
    ctx: { x: number; y: number; timeoutMs: number; signal?: AbortSignal },
  ): Promise<boolean> {
    const rpcOpts = { timeoutMs: ctx.timeoutMs, signal: ctx.signal };
    try {
      switch (payload.action) {
        case "tap":
          await this.daemonClient.click(target, ctx.x, ctx.y, rpcOpts);
          return true;
        case "double_tap":
          await this.daemonClient.doubleClick(target, ctx.x, ctx.y, rpcOpts);
          return true;
        case "long_press":
          await this.daemonClient.longClick(target, ctx.x, ctx.y, rpcOpts);
          return true;
        case "swipe": {
          const ex = Math.max(0, Math.round(payload.endX ?? ctx.x));
          const ey = Math.max(0, Math.round(payload.endY ?? ctx.y));
          const velocity = computeHarmonySwipeVelocity(
            ctx.x,
            ctx.y,
            ex,
            ey,
            payload.durationMs,
          );
          await this.daemonClient.swipe(target, ctx.x, ctx.y, ex, ey, velocity, rpcOpts);
          return true;
        }
        case "type_text":
          await this.daemonClient.inputText(target, ctx.x, ctx.y, payload.text ?? "", rpcOpts);
          return true;
        case "back":
          await this.daemonClient.pressBack(target, rpcOpts);
          return true;
        case "home":
          await this.daemonClient.pressHome(target, rpcOpts);
          return true;
        default:
          return false;
      }
    } catch (err) {
      if (ctx.signal?.aborted) throw err;
      // Transparent zero-regression fallback to standard `hdc shell uitest uiInput`
      return false;
    }
  }
}
