/**
 * Dedicated Mobile CUA REST & WebSocket API client helpers.
 * Kept isolated from `apps/web/src/lib/api.ts` for clean modular boundaries.
 */

import { getHubApiToken, HubApiError, toWsUrl } from "./api.js";

export type MobileCuaPlatform = "android" | "ios" | "harmony";
export type MobileCuaDeviceKind = "emulator" | "simulator" | "real";
export type MobileCuaDeviceState = "online" | "booted" | "offline" | "unauthorized" | "unknown";
export type MobileCuaDriverKind =
  | "adb_wire"
  | "android_scrcpy"
  | "android_hot_http"
  | "ios_wda_http"
  | "ios_idb"
  | "ios_simctl"
  | "ios_devicectl"
  | "harmony_hdc"
  | "mock"
  | "none";

export type MobileCuaSensitiveCategory =
  | "password_manager"
  | "authenticator"
  | "banking"
  | "messaging"
  | "system_settings"
  | "none";

export interface MobileCuaCapabilities {
  available: boolean;
  androidAvailable: boolean;
  iosAvailable: boolean;
  harmonyAvailable?: boolean;
  adbWireAvailable: boolean;
  simctlAvailable: boolean;
  devicectlAvailable: boolean;
  idbAvailable: boolean;
  hdcAvailable?: boolean;
  unavailableReason?: string;
}

export interface MobileCuaRect {
  x: number;
  y: number;
  width: number;
  height: number;
}

export interface MobileCuaScreenSize {
  width: number;
  height: number;
  density?: number;
}

export interface MobileCuaDeviceInfo {
  deviceId: string;
  name: string;
  platform: MobileCuaPlatform;
  kind: MobileCuaDeviceKind;
  state: MobileCuaDeviceState;
  osVersion?: string;
  model?: string;
  screenSize?: MobileCuaScreenSize;
  foregroundApp?: string;
  foregroundSensitiveCategory?: MobileCuaSensitiveCategory;
  driver: MobileCuaDriverKind;
}

export interface MobileCuaElementNode {
  ref: string;
  role: string;
  resourceId?: string;
  accessibilityId?: string;
  text?: string;
  contentDesc?: string;
  bounds?: MobileCuaRect;
  clickable?: boolean;
  editable?: boolean;
  scrollable?: boolean;
  enabled?: boolean;
  focused?: boolean;
  selected?: boolean;
  checked?: boolean;
  isPassword?: boolean;
  interactive?: boolean;
  children?: MobileCuaElementNode[];
}

export interface MobileCuaSnapshotResult {
  snapshotId: string;
  deviceId: string;
  platform: MobileCuaPlatform;
  foregroundApp?: string;
  screenSize?: MobileCuaScreenSize;
  driverUsed: MobileCuaDriverKind;
  tree: MobileCuaElementNode[];
  redactedPasswordCount: number;
  nodeCount: number;
}

export interface MobileCuaMaterializedScreenshot {
  screenshotId: string;
  deviceId: string;
  platform: MobileCuaPlatform;
  foregroundApp?: string;
  mimeType: "image/jpeg" | "image/png";
  byteSize: number;
  imageSizePx?: { width: number; height: number };
  screenSize?: MobileCuaScreenSize;
  driverUsed: MobileCuaDriverKind;
  artifactId?: string;
  downloadUrl?: string;
  expiresAt?: number;
}

export type MobileCuaActionName =
  | "tap"
  | "double_tap"
  | "long_press"
  | "swipe"
  | "type_text"
  | "press_key"
  | "back"
  | "home"
  | "launch_app"
  | "stop_app"
  | "open_url";

export type MobileCuaSwipeDirection = "up" | "down" | "left" | "right";

export interface MobileCuaPoint {
  x: number;
  y: number;
  space: "screen_norm" | "image_px";
  screenshotId?: string;
}

export interface MobileCuaActionRequest {
  deviceId: string;
  action: MobileCuaActionName;
  target?: string;
  snapshotId?: string;
  point?: MobileCuaPoint;
  endPoint?: MobileCuaPoint;
  direction?: MobileCuaSwipeDirection;
  durationMs?: number;
  text?: string;
  key?: string;
  appId?: string;
  url?: string;
  finalObserve?: "delta_snapshot" | "snapshot" | "screenshot" | "none";
}

export interface MobileCuaActionResult {
  ok: boolean;
  action: MobileCuaActionName;
  deviceId: string;
  platform: MobileCuaPlatform;
  driverUsed: MobileCuaDriverKind;
  detail?: string;
  finalSnapshot?: MobileCuaSnapshotResult;
  finalScreenshot?: MobileCuaMaterializedScreenshot;
}

export interface MobileCuaFlowInputField {
  key: string;
  label?: string;
  type?: "string" | "number" | "boolean" | "select";
  required?: boolean;
  defaultValue?: string | number | boolean;
  options?: string[];
  sensitive?: boolean;
}

export interface MobileCuaFlowSummary {
  slug: string;
  version: number;
  title: string;
  description?: string;
  platform: "android" | "ios" | "harmony" | "any";
  appId?: string;
  stepCount: number;
  assertionCount?: number;
  inputs?: MobileCuaFlowInputField[];
}

export interface MobileCuaFlowRunResult {
  status: "completed" | "needs_heal";
  slug: string;
  version: number;
  deviceId: string;
  platform: MobileCuaPlatform;
  stepsExecuted: number;
  totalSteps: number;
  assertionsPassed: number;
  totalAssertions: number;
  durationMs: number;
  outputs?: Record<string, unknown>;
  finalSnapshot?: MobileCuaSnapshotResult;
  finalScreenshot?: MobileCuaMaterializedScreenshot;
  healContext?: {
    failedStepIndex: number;
    failedStepId?: string;
    op: string;
    error: string;
  };
}

export interface MobileCuaStreamHelloMessage {
  type: "hello";
  streamId: string;
  nodeId: string;
  deviceId: string;
  maxFps: number;
  format: "jpeg" | "png";
}

export interface MobileCuaStreamFrameMessage {
  type: "frame";
  streamId: string;
  deviceId: string;
  seq: number;
  mimeType: "image/jpeg" | "image/png";
  dataBase64: string;
  width: number;
  height: number;
  timestampMs: number;
}

export interface MobileCuaStreamClosedMessage {
  type: "closed";
  streamId?: string;
  deviceId?: string;
  reason: string;
}

export interface MobileCuaStreamErrorMessage {
  type: "error";
  streamId?: string;
  deviceId?: string;
  code?: string;
  message: string;
}

export type MobileCuaStreamServerMessage =
  | MobileCuaStreamHelloMessage
  | MobileCuaStreamFrameMessage
  | MobileCuaStreamClosedMessage
  | MobileCuaStreamErrorMessage;

async function mobileApiFetch<T>(
  baseUrl: string,
  path: string,
  init: RequestInit = {},
): Promise<T> {
  const cleanBase = baseUrl.replace(/\/$/, "");
  const fullPath = path.startsWith("/") ? path : `/${path}`;
  const headers = new Headers(init.headers);
  if (!headers.has("content-type") && init.body !== undefined) {
    headers.set("content-type", "application/json");
  }
  const token = getHubApiToken();
  if (token && !headers.has("authorization")) {
    headers.set("authorization", `Bearer ${token}`);
  }

  const res = await fetch(`${cleanBase}${fullPath}`, {
    ...init,
    headers,
    credentials: "include",
  });

  if (!res.ok) {
    let body: Record<string, unknown> | undefined;
    let code: string | undefined;
    let message = `HTTP ${res.status} ${res.statusText}`;
    try {
      const parsed = (await res.json()) as Record<string, unknown>;
      body = parsed;
      if (typeof parsed.error === "string" && parsed.error.trim()) {
        code = parsed.error.trim();
      }
      if (typeof parsed.message === "string" && parsed.message.trim()) {
        message = parsed.message.trim();
      }
    } catch {
      // ignore non-JSON error body
    }
    throw new HubApiError(res.status, message, code, body);
  }
  return (await res.json()) as T;
}

export async function fetchNodeMobileCapabilities(
  hubUrl: string,
  nodeId: string,
  opts?: { refresh?: boolean; signal?: AbortSignal },
): Promise<MobileCuaCapabilities> {
  const qs = opts?.refresh ? "?refresh=true" : "";
  return mobileApiFetch<MobileCuaCapabilities>(
    hubUrl,
    `/api/v1/nodes/${encodeURIComponent(nodeId)}/mobile/capabilities${qs}`,
    { signal: opts?.signal },
  );
}

export async function fetchNodeMobileDevices(
  hubUrl: string,
  nodeId: string,
  opts?: { platform?: MobileCuaPlatform; includeOffline?: boolean; signal?: AbortSignal },
): Promise<{ devices: MobileCuaDeviceInfo[] }> {
  const params = new URLSearchParams();
  if (opts?.platform) params.set("platform", opts.platform);
  if (opts?.includeOffline !== undefined) {
    params.set("includeOffline", opts.includeOffline ? "true" : "false");
  }
  const qs = params.toString() ? `?${params.toString()}` : "";
  return mobileApiFetch<{ devices: MobileCuaDeviceInfo[] }>(
    hubUrl,
    `/api/v1/nodes/${encodeURIComponent(nodeId)}/mobile/devices${qs}`,
    { signal: opts?.signal },
  );
}

export async function captureNodeMobileSnapshot(
  hubUrl: string,
  nodeId: string,
  body: {
    deviceId: string;
    maxDepth?: number;
    interactiveOnly?: boolean;
    delta?: boolean;
    baseSnapshotId?: string;
  },
  signal?: AbortSignal,
): Promise<MobileCuaSnapshotResult> {
  return mobileApiFetch<MobileCuaSnapshotResult>(
    hubUrl,
    `/api/v1/nodes/${encodeURIComponent(nodeId)}/mobile/snapshot`,
    { method: "POST", body: JSON.stringify(body), signal },
  );
}

export async function captureNodeMobileScreenshot(
  hubUrl: string,
  nodeId: string,
  body: {
    deviceId: string;
    format?: "jpeg" | "png";
    quality?: number;
    maxWidth?: number;
  },
  signal?: AbortSignal,
): Promise<MobileCuaMaterializedScreenshot> {
  return mobileApiFetch<MobileCuaMaterializedScreenshot>(
    hubUrl,
    `/api/v1/nodes/${encodeURIComponent(nodeId)}/mobile/screenshot`,
    { method: "POST", body: JSON.stringify(body), signal },
  );
}

export async function runNodeMobileAction(
  hubUrl: string,
  nodeId: string,
  body: MobileCuaActionRequest,
): Promise<MobileCuaActionResult> {
  return mobileApiFetch<MobileCuaActionResult>(
    hubUrl,
    `/api/v1/nodes/${encodeURIComponent(nodeId)}/mobile/action`,
    { method: "POST", body: JSON.stringify(body) },
  );
}

export async function fetchMobileFlows(
  hubUrl: string,
  signal?: AbortSignal,
): Promise<{ flows: MobileCuaFlowSummary[] }> {
  return mobileApiFetch<{ flows: MobileCuaFlowSummary[] }>(hubUrl, `/api/v1/mobile/flows`, {
    signal,
  });
}

export async function runNodeMobileFlow(
  hubUrl: string,
  nodeId: string,
  slug: string,
  body: {
    deviceId: string;
    inputs?: Record<string, string | number | boolean>;
    finalObserve?: "delta_snapshot" | "snapshot" | "screenshot" | "none";
  },
): Promise<MobileCuaFlowRunResult> {
  return mobileApiFetch<MobileCuaFlowRunResult>(
    hubUrl,
    `/api/v1/nodes/${encodeURIComponent(nodeId)}/mobile/flows/${encodeURIComponent(slug)}/run`,
    { method: "POST", body: JSON.stringify(body) },
  );
}

export function buildMobileStreamWsUrl(
  hubUrl: string,
  nodeId: string,
  deviceId: string,
  opts?: {
    maxFps?: number;
    quality?: number;
    maxWidth?: number;
    format?: "jpeg" | "png";
    token?: string | null;
  },
): string {
  const params = new URLSearchParams();
  if (opts?.maxFps !== undefined) params.set("maxFps", String(Math.max(1, Math.min(15, Math.trunc(opts.maxFps)))));
  if (opts?.quality !== undefined) params.set("quality", String(Math.max(30, Math.min(90, Math.trunc(opts.quality)))));
  if (opts?.maxWidth !== undefined) params.set("maxWidth", String(Math.max(320, Math.min(1280, Math.trunc(opts.maxWidth)))));
  if (opts?.format) params.set("format", opts.format);
  const qs = params.toString() ? `?${params.toString()}` : "";
  const path = `/ws/mobile/${encodeURIComponent(nodeId)}/${encodeURIComponent(deviceId)}${qs}`;
  return toWsUrl(hubUrl, path, opts?.token !== undefined ? opts.token : getHubApiToken());
}

export interface FlattenedMobileNode {
  node: MobileCuaElementNode;
  depth: number;
}

export function flattenMobileA11yTree(
  nodes: readonly MobileCuaElementNode[],
  maxNodes = 250,
): FlattenedMobileNode[] {
  const out: FlattenedMobileNode[] = [];
  const walk = (list: readonly MobileCuaElementNode[], depth: number) => {
    for (const item of list) {
      if (out.length >= maxNodes) return;
      out.push({ node: item, depth });
      if (item.children && item.children.length > 0) {
        walk(item.children, depth + 1);
      }
    }
  };
  walk(nodes, 0);
  return out;
}

/**
 * Dynamic SVG typography sizing for HiDPI/Retina overlay boxes so `@eN` / `@mN`
 * labels stay crisp regardless of 1x, 2x Retina, or 4K viewBox dimensions.
 */
export function computeOverlayLabelTypography(viewBoxWidth: number): {
  fontSize: number;
  padX: number;
  padY: number;
  labelHeight: number;
  charWidth: number;
  strokeWidth: number;
  radius: number;
} {
  const safeWidth = Number.isFinite(viewBoxWidth) && viewBoxWidth > 0 ? viewBoxWidth : 1080;
  const fontSize = Math.max(12, Math.round(safeWidth / 85));
  const padX = Math.max(5, Math.round(fontSize * 0.45));
  const padY = Math.max(3, Math.round(fontSize * 0.28));
  const labelHeight = fontSize + padY * 2;
  const charWidth = Math.max(7, Math.round(fontSize * 0.64));
  const strokeWidth = Math.max(2, Math.round(safeWidth / 720));
  const radius = Math.max(3, Math.round(fontSize * 0.25));
  return { fontSize, padX, padY, labelHeight, charWidth, strokeWidth, radius };
}

export function resolveSafeMobileScreenshotUrl(
  hubUrl: string,
  downloadUrl?: string | null,
): string | null {
  if (!downloadUrl || typeof downloadUrl !== "string") return null;
  const trimmed = downloadUrl.trim();
  if (!trimmed || trimmed.startsWith("data:") || trimmed.startsWith("javascript:")) return null;
  try {
    const hubOrigin = new URL(hubUrl).origin;
    const resolved = new URL(trimmed, hubOrigin);
    if (resolved.protocol !== "http:" && resolved.protocol !== "https:") return null;
    if (resolved.origin !== hubOrigin) return null;
    return resolved.toString();
  } catch {
    return null;
  }
}

export function formatMobileNodeLabel(node: MobileCuaElementNode): string {
  if (node.isPassword) return "[REDACTED_PASSWORD]";
  return (
    node.text?.trim() ||
    node.contentDesc?.trim() ||
    node.accessibilityId?.trim() ||
    node.resourceId?.split("/").pop()?.trim() ||
    node.role
  );
}
