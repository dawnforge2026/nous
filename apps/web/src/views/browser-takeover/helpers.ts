import {
  scaleCanvasPoint,
  type BrowserSsoHealth,
  type BrowserTabInfo,
  type NodeSummary,
} from "../../lib/api.js";
import {
  computeCdpModifiers,
  type BrowserOsPlatform,
  type BrowserTakeoverRouteParams,
} from "../../lib/browser-takeover-ux.js";

export interface ActiveBotLeaseInfo {
  leaseId?: string;
  sessionId: string;
  paused: boolean;
}

export interface ProfileSsoBadgeMeta {
  label: string;
  cls: string;
}

export function isBrowserReadyNode(node: NodeSummary | null | undefined): boolean {
  return Boolean(node && node.status === "online" && node.capabilities?.agentBrowser);
}

export function normalizeRemotePlatform(raw: string | undefined): BrowserOsPlatform {
  if (raw === "darwin") return "darwin";
  if (raw === "win32") return "win32";
  return "linux";
}

export function isSafeHttpUrl(raw: string | null | undefined): raw is string {
  if (!raw) return false;
  return /^https?:\/\//i.test(raw.trim());
}

export function formatTabTitle(tab: BrowserTabInfo): string {
  if (tab.title && tab.title.trim()) return tab.title.trim();
  if (tab.url && tab.url !== "about:blank") {
    try {
      const parsed = new URL(tab.url);
      return parsed.hostname || tab.url;
    } catch {
      return tab.url;
    }
  }
  return tab.label || tab.tabId || "新标签页";
}

export function unwrapSsoHealthResult(raw: unknown): BrowserSsoHealth | null {
  if (!raw || typeof raw !== "object") return null;
  const obj = raw as Record<string, unknown>;
  const candidate =
    obj.health && typeof obj.health === "object"
      ? (obj.health as Record<string, unknown>)
      : obj;
  if (
    typeof candidate.status === "string" &&
    (candidate.status === "healthy" ||
      candidate.status === "expired" ||
      candidate.status === "error")
  ) {
    return {
      profileId: typeof candidate.profileId === "string" ? candidate.profileId : "",
      status: candidate.status,
      ...(typeof candidate.currentUrl === "string" ? { currentUrl: candidate.currentUrl } : {}),
      checkedAt: typeof candidate.checkedAt === "number" ? candidate.checkedAt : Date.now(),
      ...(typeof candidate.detail === "string" ? { detail: candidate.detail } : {}),
    };
  }
  return null;
}

export function formatRouteSig(p?: BrowserTakeoverRouteParams): string {
  return [
    p?.nodeId ?? "",
    p?.profileId ?? "",
    p?.leaseId ?? "",
    p?.takeoverId ?? "",
    p?.mode ?? "",
  ].join("|");
}

export function getProfileSsoStatusBadge(
  ssoStatus: BrowserSsoHealth["status"] | string | null | undefined,
): ProfileSsoBadgeMeta {
  if (ssoStatus === "healthy") return { label: "正常", cls: "ui-badge-ok" };
  if (ssoStatus === "expired") return { label: "过期", cls: "ui-badge-warn" };
  if (ssoStatus === "error") return { label: "异常", cls: "ui-badge-danger" };
  return { label: "未检查", cls: "" };
}

export function buildMouseInputPayload(
  eventType: "mousePressed" | "mouseReleased" | "mouseMoved" | "mouseWheel",
  e: React.MouseEvent<HTMLCanvasElement> | React.WheelEvent<HTMLCanvasElement>,
  rect: DOMRect,
  deviceSize: { w: number; h: number },
) {
  const { x, y } = scaleCanvasPoint({
    clientX: e.clientX,
    clientY: e.clientY,
    rectLeft: rect.left,
    rectTop: rect.top,
    rectWidth: rect.width,
    rectHeight: rect.height,
    deviceWidth: deviceSize.w,
    deviceHeight: deviceSize.h,
  });
  const button = e.button === 2 ? "right" : e.button === 1 ? "middle" : "left";
  const modifiers = computeCdpModifiers(e);
  const wheel = "deltaY" in e ? { deltaX: e.deltaX, deltaY: e.deltaY } : {};
  return {
    type: "input_mouse" as const,
    eventType,
    x,
    y,
    button: eventType === "mouseMoved" ? "none" : button,
    buttons: e.buttons,
    clickCount: eventType === "mousePressed" ? Math.max(1, e.detail || 1) : 0,
    modifiers,
    ...wheel,
  };
}

export function buildTouchInputPayload(
  eventType: "touchStart" | "touchMove" | "touchEnd",
  sourceTouches: React.TouchList,
  rect: DOMRect,
  deviceSize: { w: number; h: number },
) {
  const touchPoints: Array<{ x: number; y: number }> = [];
  for (let i = 0; i < sourceTouches.length; i += 1) {
    const t = sourceTouches.item(i);
    if (!t) continue;
    touchPoints.push(
      scaleCanvasPoint({
        clientX: t.clientX,
        clientY: t.clientY,
        rectLeft: rect.left,
        rectTop: rect.top,
        rectWidth: rect.width,
        rectHeight: rect.height,
        deviceWidth: deviceSize.w,
        deviceHeight: deviceSize.h,
      }),
    );
  }
  return {
    type: "input_touch" as const,
    eventType,
    touchPoints,
    modifiers: 0,
  };
}
