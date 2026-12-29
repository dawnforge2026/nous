import type {
  DesktopCuaA11yNode,
  DesktopCuaCapabilitiesSummary,
  DesktopCuaRect,
  DesktopCuaVerifiedAppIdentity,
} from "./api.js";

export const DESKTOP_CUA_PASSWORD_REDACTED = "[REDACTED_PASSWORD]" as const;

export interface FlattenedA11yNode {
  node: DesktopCuaA11yNode;
  depth: number;
  parentRef: string | null;
}

export interface DesktopCuaOverlayMetrics {
  viewBoxWidth: number;
  viewBoxHeight: number;
  scaleX: number;
  scaleY: number;
  effectiveDpr: number;
}

export interface ProjectedSvgHitBox {
  ref: string;
  x: number;
  y: number;
  width: number;
  height: number;
  clipped: boolean;
}

export interface DesktopCuaAppPolicyBadge {
  level: "l1" | "l2" | "denylisted";
  label: string;
  badgeClass: "ui-badge-ok" | "ui-badge-warn" | "ui-badge-danger";
  blocked: boolean;
}

export interface DesktopCuaCapabilityBannerInfo {
  kind:
    | "headless"
    | "permission"
    | "insecure_transport"
    | "disabled"
    | "session_locked"
    | "offline"
    | "error";
  code: string;
  title: string;
  description: string;
  showMacPermissionPanel: boolean;
}

/**
 * Resolves a signed TTL ArtifactRef download URL against `hubUrl` while strictly rejecting
 * raw `data:` / base64 URIs or non-HTTP(S) schemes so screenshot payloads never leak into DOM.
 */
export function resolveSafeDesktopCuaScreenshotUrl(
  hubUrl: string,
  rawDownloadUrl: string | null | undefined,
): string | null {
  if (typeof rawDownloadUrl !== "string") return null;
  const trimmed = rawDownloadUrl.trim();
  if (!trimmed) return null;
  if (/^data:/i.test(trimmed) || /^javascript:/i.test(trimmed)) {
    return null;
  }
  if (/^https?:\/\//i.test(trimmed)) {
    return trimmed;
  }
  if (trimmed.startsWith("/")) {
    const cleanBase = hubUrl.trim().replace(/\/+$/, "");
    return cleanBase ? `${cleanBase}${trimmed}` : trimmed;
  }
  return null;
}

/**
 * Recursively flattens an AX tree while preserving traversal order, depth, and parent refs.
 */
export function flattenDesktopCuaA11yTree(
  tree: readonly DesktopCuaA11yNode[],
  depth = 0,
  parentRef: string | null = null,
): FlattenedA11yNode[] {
  const out: FlattenedA11yNode[] = [];
  for (const node of tree) {
    out.push({ node, depth, parentRef });
    if (Array.isArray(node.children) && node.children.length > 0) {
      out.push(...flattenDesktopCuaA11yTree(node.children, depth + 1, node.ref));
    }
  }
  return out;
}

/**
 * Computes exact SVG `viewBox` dimensions and logical->pixel scaling factors from a captured
 * window screenshot's `imageSizePx` and `windowBoundsLogical` (handling both Retina/HiDPI
 * scaling and `maxWidth` downscaling cleanly).
 */
export function computeDesktopCuaOverlayMetrics(
  windowBoundsLogical: DesktopCuaRect,
  imageSizePx?: { width: number; height: number } | null,
  fallbackDpiScale = 1,
): DesktopCuaOverlayMetrics {
  const safeDpr =
    Number.isFinite(fallbackDpiScale) && fallbackDpiScale > 0 ? fallbackDpiScale : 1;
  const logicalW =
    Number.isFinite(windowBoundsLogical.width) && windowBoundsLogical.width > 0
      ? windowBoundsLogical.width
      : 1;
  const logicalH =
    Number.isFinite(windowBoundsLogical.height) && windowBoundsLogical.height > 0
      ? windowBoundsLogical.height
      : 1;

  const viewBoxWidth =
    imageSizePx && Number.isFinite(imageSizePx.width) && imageSizePx.width > 0
      ? imageSizePx.width
      : Math.max(1, Math.round(logicalW * safeDpr));
  const viewBoxHeight =
    imageSizePx && Number.isFinite(imageSizePx.height) && imageSizePx.height > 0
      ? imageSizePx.height
      : Math.max(1, Math.round(logicalH * safeDpr));

  const scaleX = viewBoxWidth / logicalW;
  const scaleY = viewBoxHeight / logicalH;

  return {
    viewBoxWidth,
    viewBoxHeight,
    scaleX,
    scaleY,
    effectiveDpr: (scaleX + scaleY) / 2,
  };
}

/**
 * Projects a screen-space logical AX bounding rect onto the screenshot's SVG `viewBox`
 * coordinate space, clamping neatly to `[0, viewBoxWidth] x [0, viewBoxHeight]`.
 */
export function projectA11yBoundsToSvgBox(
  ref: string,
  nodeBounds: DesktopCuaRect | undefined,
  windowBoundsLogical: DesktopCuaRect,
  imageSizePx?: { width: number; height: number } | null,
  fallbackDpiScale = 1,
): ProjectedSvgHitBox | null {
  if (!nodeBounds) return null;
  if (
    !Number.isFinite(nodeBounds.x) ||
    !Number.isFinite(nodeBounds.y) ||
    !Number.isFinite(nodeBounds.width) ||
    !Number.isFinite(nodeBounds.height) ||
    nodeBounds.width <= 0 ||
    nodeBounds.height <= 0
  ) {
    return null;
  }

  const metrics = computeDesktopCuaOverlayMetrics(
    windowBoundsLogical,
    imageSizePx,
    fallbackDpiScale,
  );
  const rawX = (nodeBounds.x - windowBoundsLogical.x) * metrics.scaleX;
  const rawY = (nodeBounds.y - windowBoundsLogical.y) * metrics.scaleY;
  const rawRight = rawX + nodeBounds.width * metrics.scaleX;
  const rawBottom = rawY + nodeBounds.height * metrics.scaleY;

  const x1 = Math.max(0, Math.min(metrics.viewBoxWidth, rawX));
  const y1 = Math.max(0, Math.min(metrics.viewBoxHeight, rawY));
  const x2 = Math.max(0, Math.min(metrics.viewBoxWidth, rawRight));
  const y2 = Math.max(0, Math.min(metrics.viewBoxHeight, rawBottom));

  const width = x2 - x1;
  const height = y2 - y1;
  if (width < 1 || height < 1) {
    return null;
  }

  const clipped = x1 !== rawX || y1 !== rawY || x2 !== rawRight || y2 !== rawBottom;
  return {
    ref,
    x: Math.round(x1 * 100) / 100,
    y: Math.round(y1 * 100) / 100,
    width: Math.round(width * 100) / 100,
    height: Math.round(height * 100) / 100,
    clipped,
  };
}

/**
 * Returns true if the AX element represents a protected password / secure-text input.
 */
export function isDesktopCuaPasswordNode(
  node: Pick<DesktopCuaA11yNode, "isPassword" | "value" | "role"> | null | undefined,
): boolean {
  if (!node) return false;
  if (node.isPassword === true) return true;
  if (node.value === DESKTOP_CUA_PASSWORD_REDACTED) return true;
  return /securetextfield|password/i.test(node.role ?? "");
}

/**
 * Maps verified app identity metadata to a clear security policy badge (`L1 白名单` / `L2 需审批` / `硬黑名单 APP_DENYLISTED`).
 */
export function classifyDesktopCuaAppPolicy(
  app: Pick<DesktopCuaVerifiedAppIdentity, "sensitiveCategory" | "elevated"> | null | undefined,
): DesktopCuaAppPolicyBadge {
  const cat = app?.sensitiveCategory ?? "none";
  if (cat === "password_manager" || cat === "security_agent") {
    return {
      level: "denylisted",
      label: "硬黑名单 APP_DENYLISTED",
      badgeClass: "ui-badge-danger",
      blocked: true,
    };
  }
  if (cat !== "none" || app?.elevated === true) {
    return {
      level: "l2",
      label: "L2 需审批",
      badgeClass: "ui-badge-warn",
      blocked: false,
    };
  }
  return {
    level: "l1",
    label: "L1 白名单",
    badgeClass: "ui-badge-ok",
    blocked: false,
  };
}

/**
 * Derives an actionable, OS-aware guidance banner from live Desktop CUA capabilities or REST errors.
 */
export function classifyDesktopCuaBanner(opts: {
  capabilities?: DesktopCuaCapabilitiesSummary | null;
  errorCode?: string | null;
  errorMessage?: string | null;
  nodePlatform?: "linux" | "darwin" | "win32" | null;
  nodeOnline?: boolean;
}): DesktopCuaCapabilityBannerInfo | null {
  const { capabilities, errorCode, errorMessage, nodePlatform, nodeOnline = true } = opts;
  const rawCode = (errorCode?.trim() || capabilities?.unavailableReason?.trim() || "").toUpperCase();
  const isMac = nodePlatform === "darwin" || capabilities?.provider === "macos-ax";

  if (!nodeOnline || rawCode === "NODE_OFFLINE") {
    return {
      kind: "offline",
      code: "NODE_OFFLINE",
      title: "目标节点当前离线",
      description: "请待该节点重新连上 Hub 后再进行远程桌面快照与操控。",
      showMacPermissionPanel: false,
    };
  }

  if (
    rawCode === "HEADLESS_NODE" ||
    rawCode === "NO_ACTIVE_DISPLAY" ||
    rawCode === "DESKTOP_SESSION_DISCONNECTED" ||
    rawCode === "WINDOWS_SESSION_0_UNSUPPORTED" ||
    capabilities?.sessionState === "disconnected" ||
    capabilities?.sessionState === "session0"
  ) {
    const code = rawCode || (capabilities?.sessionState === "session0" ? "WINDOWS_SESSION_0_UNSUPPORTED" : "HEADLESS_NODE");
    return {
      kind: "headless",
      code,
      title: `无头节点 / 无活动桌面会话 (${code})`,
      description:
        nodePlatform === "win32"
          ? "当前节点运行在无桌面会话（Session 0 或已断开 RDP）。请通过 Windows Task Scheduler 的 InteractiveToken 以交互桌面身份启动 node-agent。"
          : "当前节点未检测到活动图形显示器（Headless / 无 X11/Wayland/Aqua 桌面会话），无法采集窗口截图或无障碍树；请切换至带图形界面的 macOS / Windows / 桌面 Linux 节点。",
      showMacPermissionPanel: false,
    };
  }

  if (
    rawCode === "PERMISSION_DENIED" ||
    (isMac &&
      capabilities &&
      (capabilities.permissions?.accessibility === "denied" ||
        capabilities.permissions?.screenRecording === "denied"))
  ) {
    return {
      kind: "permission",
      code: "PERMISSION_DENIED",
      title: "缺少桌面自动化系统授权 (PERMISSION_DENIED)",
      description: isMac
        ? "请在下方 macOS 权限面板中为 NousCuaHelper 勾选「辅助功能」与「屏幕录制」权限后重新检测。"
        : "目标节点缺少桌面无障碍/截屏系统权限，请检查当前用户交互会话授权状态。",
      showMacPermissionPanel: isMac,
    };
  }

  if (rawCode === "INSECURE_TRANSPORT_BLOCKED") {
    return {
      kind: "insecure_transport",
      code: "INSECURE_TRANSPORT_BLOCKED",
      title: "已拦截非加密远程传输 (INSECURE_TRANSPORT_BLOCKED)",
      description:
        "Desktop CUA 禁止在非本机回环（loopback）的明文 ws:// 连接上传输桌面截图与控制指令。请为 Hub 配置 HTTPS/WSS 反向代理（wss://），或仅在本机回环连接。",
      showMacPermissionPanel: false,
    };
  }

  if (
    rawCode === "DESKTOP_SESSION_LOCKED" ||
    rawCode === "SECURE_DESKTOP_ACTIVE" ||
    rawCode === "SECURE_INPUT_ACTIVE" ||
    capabilities?.sessionState === "locked"
  ) {
    const code = rawCode || "DESKTOP_SESSION_LOCKED";
    return {
      kind: "session_locked",
      code,
      title: `目标桌面已锁屏或处于安全输入状态 (${code})`,
      description: "操作系统在锁屏、UAC 安全桌面或密码输入保护期间会阻断远程截图与键鼠事件，请解锁桌面后重试。",
      showMacPermissionPanel: false,
    };
  }

  if (
    rawCode === "DESKTOP_CUA_DISABLED" ||
    rawCode === "HELPER_UNAVAILABLE" ||
    (capabilities && !capabilities.available)
  ) {
    const code = rawCode || "DESKTOP_CUA_DISABLED";
    return {
      kind: "disabled",
      code,
      title:
        code === "HELPER_UNAVAILABLE"
          ? "未检测到原生 Desktop CUA Helper (HELPER_UNAVAILABLE)"
          : `桌面 CUA 未启用 (${code})`,
      description:
        code === "HELPER_UNAVAILABLE"
          ? "请在节点管理页运行「节点体检 / Doctor Sync」安装与当前平台匹配的原生 CUA Helper。"
          : "Desktop CUA 默认关闭（Opt-In）。请在目标节点的 profile 配置中启用 node.desktopCua.enabled 并配置应用白名单后重试。",
      showMacPermissionPanel: isMac && code === "HELPER_UNAVAILABLE",
    };
  }

  if (errorCode || errorMessage) {
    return {
      kind: "error",
      code: rawCode || "DESKTOP_CUA_ERROR",
      title: `桌面 CUA 请求失败 (${rawCode || "ERROR"})`,
      description: errorMessage || "无法连接到目标节点的 Desktop CUA 服务。",
      showMacPermissionPanel: false,
    };
  }

  return null;
}
