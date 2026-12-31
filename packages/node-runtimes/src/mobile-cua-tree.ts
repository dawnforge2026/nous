import {
  MOBILE_CUA_PASSWORD_REDACTED,
  type MobileCuaElementNode,
  type MobileCuaRect,
  type MobileCuaScreenSize,
  type MobileCuaSnapshotFilter,
  type MobileCuaTreeDiff,
  type MobileCuaTreeDiffChange,
} from "@nous/protocol";

export interface MobileCuaParsedTree {
  tree: MobileCuaElementNode[];
  redactedPasswordCount: number;
  nodeCount: number;
}

export interface MobileCuaParseOptions {
  maxDepth?: number;
  interactiveOnly?: boolean;
}

export interface MobileCuaElementQuery {
  role?: string;
  text?: string;
  textContains?: string;
  resourceId?: string;
  accessibilityId?: string;
  contentDescContains?: string;
  interactiveOnly?: boolean;
  index?: number;
  limit?: number;
}

interface RawParsedNode {
  role: string;
  resourceId?: string;
  accessibilityId?: string;
  text?: string;
  contentDesc?: string;
  bounds?: MobileCuaRect;
  clickable?: boolean;
  longClickable?: boolean;
  checkable?: boolean;
  editable?: boolean;
  scrollable?: boolean;
  enabled?: boolean;
  focused?: boolean;
  selected?: boolean;
  checked?: boolean;
  isPassword?: boolean;
  interactive?: boolean;
  children: RawParsedNode[];
}

function decodeXmlEntities(raw: string): string {
  return raw
    .replace(/&#x([0-9a-fA-F]+);/g, (_m, hex: string) => {
      const code = Number.parseInt(hex, 16);
      return Number.isFinite(code) ? String.fromCodePoint(code) : "";
    })
    .replace(/&#(\d+);/g, (_m, dec: string) => {
      const code = Number.parseInt(dec, 10);
      return Number.isFinite(code) ? String.fromCodePoint(code) : "";
    })
    .replace(/&quot;/g, '"')
    .replace(/&apos;/g, "'")
    .replace(/&lt;/g, "<")
    .replace(/&gt;/g, ">")
    .replace(/&amp;/g, "&");
}

function parseXmlAttributes(attrChunk: string): Record<string, string> {
  const attrs: Record<string, string> = {};
  const attrRe = /([A-Za-z0-9_.:-]+)\s*=\s*(?:"([^"]*)"|'([^']*)')/g;
  let match: RegExpExecArray | null;
  while ((match = attrRe.exec(attrChunk)) !== null) {
    const key = match[1]!;
    const val = match[2] ?? match[3] ?? "";
    attrs[key] = decodeXmlEntities(val);
  }
  return attrs;
}

function parseAndroidBounds(raw?: string): MobileCuaRect | undefined {
  if (!raw) return undefined;
  const m = /^\[\s*(-?\d+)\s*,\s*(-?\d+)\s*\]\[\s*(-?\d+)\s*,\s*(-?\d+)\s*\]$/.exec(raw.trim());
  if (!m) return undefined;
  const x1 = Number(m[1]);
  const y1 = Number(m[2]);
  const x2 = Number(m[3]);
  const y2 = Number(m[4]);
  if (!Number.isFinite(x1) || !Number.isFinite(y1) || !Number.isFinite(x2) || !Number.isFinite(y2)) {
    return undefined;
  }
  return {
    x: x1,
    y: y1,
    width: Math.max(0, x2 - x1),
    height: Math.max(0, y2 - y1),
  };
}

function normalizeAndroidRole(className?: string): string {
  const raw = (className ?? "").trim();
  if (!raw) return "view";
  const lastDot = raw.lastIndexOf(".");
  const short = (lastDot >= 0 ? raw.slice(lastDot + 1) : raw).toLowerCase();
  if (short.includes("edittext") || short.includes("autocompletetextview")) return "text_field";
  if (short.includes("imagebutton")) return "image_button";
  if (short.includes("button")) return "button";
  if (short.includes("checkbox")) return "checkbox";
  if (short.includes("radiobutton")) return "radio_button";
  if (short.includes("switch") || short.includes("togglebutton")) return "switch";
  if (short.includes("textview")) return "text";
  if (short.includes("imageview")) return "image";
  if (short.includes("scrollview") || short.includes("recyclerview") || short.includes("listview")) {
    return "scroll_view";
  }
  if (short.includes("webview")) return "web_view";
  if (short.includes("layout") || short.includes("framelayout") || short.includes("viewgroup")) {
    return "container";
  }
  return short || "view";
}

function normalizeIosRole(rawType?: string): string {
  const clean = (rawType ?? "")
    .trim()
    .replace(/^XCUIElementType/i, "")
    .replace(/^AX/i, "");
  if (!clean) return "view";
  const lower = clean.toLowerCase();
  if (lower === "securetextfield") return "secure_text_field";
  if (lower === "textfield" || lower === "textview") return "text_field";
  if (lower === "searchfield") return "search_field";
  if (lower === "statictext") return "text";
  if (lower === "button") return "button";
  if (lower === "popupbutton" || lower === "pop_up_button") return "pop_up_button";
  if (lower === "switch" || lower === "toggle") return "switch";
  if (lower === "checkbox") return "checkbox";
  if (lower === "cell") return "cell";
  if (lower === "scrollview" || lower === "table" || lower === "collectionview") return "scroll_view";
  if (lower === "navigationbar") return "navigation_bar";
  if (lower === "tabbar") return "tab_bar";
  if (lower === "tab") return "tab";
  if (lower === "icon") return "icon";
  if (lower === "slider") return "slider";
  if (lower === "segmentedcontrol") return "segmented_control";
  if (lower === "menuitem") return "menu_item";
  if (lower === "image") return "image";
  if (lower === "link") return "link";
  if (lower === "application") return "application";
  if (lower === "window") return "window";
  return clean
    .replace(/([a-z0-9])([A-Z])/g, "$1_$2")
    .toLowerCase();
}

const HARMONY_PASSWORD_HINT_RE =
  /(?:^|[^a-z])(password|passwd|passcode|pwd|pin_?code)(?:$|[^a-z])|密码|口令/i;

function normalizeHarmonyRole(rawType?: string): string {
  const clean = (rawType ?? "").trim();
  if (!clean) return "view";
  const lower = clean.toLowerCase();
  if (lower.includes("password") || lower.includes("securetext") || lower === "pininput") {
    return "secure_text_field";
  }
  if (lower === "textinput" || lower === "textarea" || lower === "richeditor" || lower === "textfield") {
    return "text_field";
  }
  if (lower === "search" || lower === "searchbar" || lower === "searchfield") {
    return "search_field";
  }
  if (lower === "button" || lower === "imagebutton") return "button";
  if (lower === "checkbox" || lower === "checkboxgroup") return "checkbox";
  if (lower === "radio" || lower === "radiobutton") return "radio_button";
  if (lower === "toggle" || lower === "switch") return "switch";
  if (lower === "griditem") return "grid_item";
  if (lower === "listitem") return "list_item";
  if (lower === "appicon") return "app_icon";
  if (lower === "bubbletextview") return "bubble_text_view";
  if (lower === "menuitem") return "menu_item";
  if (lower === "tabbar") return "tab_bar";
  if (lower === "tabcontent") return "tab_content";
  if (lower === "card") return "card";
  if (lower === "slider") return "slider";
  if (lower === "text" || lower === "span" || lower === "textclock") return "text";
  if (lower === "image" || lower === "symbolglyph") return "image";
  if (
    lower === "list" ||
    lower === "scroll" ||
    lower === "scroller" ||
    lower === "grid" ||
    lower === "waterflow" ||
    lower === "swiper"
  ) {
    return "scroll_view";
  }
  if (lower === "web" || lower === "webview") return "web_view";
  if (
    lower === "column" ||
    lower === "row" ||
    lower === "stack" ||
    lower === "flex" ||
    lower === "relativecontainer" ||
    lower === "root" ||
    lower === "windowscene" ||
    lower === "stage" ||
    lower === "page" ||
    lower === "container"
  ) {
    return "container";
  }
  return clean
    .replace(/([a-z0-9])([A-Z])/g, "$1_$2")
    .toLowerCase();
}

function parseHarmonyBounds(raw: unknown): MobileCuaRect | undefined {
  if (typeof raw === "string") {
    return parseAndroidBounds(raw);
  }
  if (raw && typeof raw === "object" && !Array.isArray(raw)) {
    const rec = raw as Record<string, unknown>;
    if (rec.left !== undefined && rec.top !== undefined && rec.right !== undefined && rec.bottom !== undefined) {
      const x1 = Number(rec.left);
      const y1 = Number(rec.top);
      const x2 = Number(rec.right);
      const y2 = Number(rec.bottom);
      if (Number.isFinite(x1) && Number.isFinite(y1) && Number.isFinite(x2) && Number.isFinite(y2)) {
        return { x: x1, y: y1, width: Math.max(0, x2 - x1), height: Math.max(0, y2 - y1) };
      }
    }
    const x = Number(rec.x);
    const y = Number(rec.y);
    const width = Number(rec.width);
    const height = Number(rec.height);
    if (
      Number.isFinite(x) &&
      Number.isFinite(y) &&
      Number.isFinite(width) &&
      Number.isFinite(height) &&
      width >= 0 &&
      height >= 0
    ) {
      return { x, y, width, height };
    }
  }
  return undefined;
}

function parseHarmonyUitestNode(raw: unknown): RawParsedNode | null {
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) return null;
  const rec = raw as Record<string, unknown>;
  const attrs =
    rec.attributes && typeof rec.attributes === "object" && !Array.isArray(rec.attributes)
      ? (rec.attributes as Record<string, unknown>)
      : rec;

  const rawType =
    (typeof attrs.type === "string" && attrs.type.trim()) ||
    (typeof rec.type === "string" && rec.type.trim()) ||
    "view";
  const role = normalizeHarmonyRole(rawType);

  const idStr =
    (typeof attrs.id === "string" && attrs.id.trim()) ||
    (typeof attrs.key === "string" && attrs.key.trim()) ||
    undefined;
  const accessibilityId =
    typeof attrs.accessibilityId === "string" && attrs.accessibilityId.trim()
      ? attrs.accessibilityId.trim()
      : undefined;
  const text =
    typeof attrs.text === "string" && attrs.text.length > 0 ? attrs.text : undefined;
  const description =
    (typeof attrs.description === "string" && attrs.description.trim()) ||
    (typeof attrs.accessibilityText === "string" && attrs.accessibilityText.trim()) ||
    undefined;
  const hint = typeof attrs.hint === "string" && attrs.hint.trim() ? attrs.hint.trim() : undefined;
  const inputType = typeof attrs.inputType === "string" ? attrs.inputType.trim() : "";

  const isTextInputLike =
    role === "text_field" ||
    role === "secure_text_field" ||
    role === "search_field" ||
    parseBoolAttr(attrs.editable) === true;

  const hintHaystack = [idStr, accessibilityId, description, hint]
    .filter((v): v is string => typeof v === "string" && v.length > 0)
    .join(" ");

  const isPassword =
    parseBoolAttr(attrs.password) === true ||
    parseBoolAttr(attrs.isPassword) === true ||
    role === "secure_text_field" ||
    /password|secure/i.test(inputType) ||
    (isTextInputLike && HARMONY_PASSWORD_HINT_RE.test(hintHaystack));

  const clickable = parseBoolAttr(attrs.clickable);
  const longClickable = parseBoolAttr(attrs.longClickable);
  const checkable = parseBoolAttr(attrs.checkable);
  const scrollable = parseBoolAttr(attrs.scrollable);
  const enabled = parseBoolAttr(attrs.enabled);
  const focused = parseBoolAttr(attrs.focused);
  const selected = parseBoolAttr(attrs.selected);
  const checked = parseBoolAttr(attrs.checked);
  const editable = parseBoolAttr(attrs.editable) ?? (isTextInputLike || isPassword ? true : undefined);
  const bounds = parseHarmonyBounds(attrs.bounds ?? attrs.origBounds);

  const children: RawParsedNode[] = [];
  if (Array.isArray(rec.children)) {
    for (const child of rec.children) {
      const parsedChild = parseHarmonyUitestNode(child);
      if (parsedChild) children.push(parsedChild);
    }
  }

  const node: RawParsedNode = {
    role: isPassword && role === "text_field" ? "secure_text_field" : role,
    ...(idStr ? { resourceId: idStr } : {}),
    ...(accessibilityId ? { accessibilityId } : {}),
    ...(text !== undefined ? { text } : {}),
    ...(description !== undefined ? { contentDesc: description } : {}),
    ...(bounds ? { bounds } : {}),
    ...(clickable !== undefined ? { clickable } : {}),
    ...(longClickable !== undefined ? { longClickable } : {}),
    ...(checkable !== undefined ? { checkable } : {}),
    ...(editable !== undefined ? { editable } : {}),
    ...(scrollable !== undefined ? { scrollable } : {}),
    ...(enabled !== undefined ? { enabled } : {}),
    ...(focused !== undefined ? { focused } : {}),
    ...(selected !== undefined ? { selected } : {}),
    ...(checked !== undefined ? { checked } : {}),
    ...(isPassword ? { isPassword: true } : {}),
    children,
  };
  node.interactive = isInteractiveNode(node);
  return node;
}

function parseBoolAttr(val: unknown): boolean | undefined {
  if (typeof val === "boolean") return val;
  if (typeof val === "string") {
    const lower = val.trim().toLowerCase();
    if (lower === "true" || lower === "1") return true;
    if (lower === "false" || lower === "0") return false;
  }
  return undefined;
}

const INTERACTIVE_ROLES = new Set([
  "button",
  "pop_up_button",
  "image_button",
  "text_field",
  "secure_text_field",
  "search_field",
  "checkbox",
  "radio_button",
  "switch",
  "link",
  "cell",
  "icon",
  "tab",
  "tab_bar",
  "tab_content",
  "slider",
  "segmented_control",
  "menu_item",
  "grid_item",
  "list_item",
  "app_icon",
  "bubble_text_view",
  "card",
]);

function isInteractiveNode(node: RawParsedNode): boolean {
  if (
    node.clickable ||
    node.longClickable ||
    node.checkable ||
    node.editable ||
    node.scrollable ||
    node.isPassword
  ) {
    return true;
  }
  return INTERACTIVE_ROLES.has(node.role);
}

/**
 * Collects visible non-password descendant text/contentDesc labels for an interactive container
 * (e.g. a clickable ArkUI `GridItem` / `ListItem` / `Column` wrapping an icon + `Text`),
 * strictly skipping password subtrees so sensitive inputs never leak into aggregated labels.
 */
function aggregateDescendantLabels(node: RawParsedNode, maxLen = 200): string | undefined {
  const parts: string[] = [];
  const seen = new Set<string>();
  const walk = (children: readonly RawParsedNode[], depth: number): void => {
    if (depth > 8 || parts.length >= 8) return;
    for (const child of children) {
      if (child.isPassword || child.role === "secure_text_field") continue;
      // Avoid pulling labels from nested distinct interactive controls unless they are text-like
      const candidate = child.text?.trim() || child.contentDesc?.trim();
      if (candidate && !seen.has(candidate)) {
        seen.add(candidate);
        parts.push(candidate);
      }
      if (child.children.length > 0) {
        walk(child.children, depth + 1);
      }
    }
  };
  walk(node.children, 0);
  if (parts.length === 0) return undefined;
  const joined = parts.join(" ").trim();
  return joined.length > maxLen ? `${joined.slice(0, maxLen - 1)}…` : joined;
}

const MAX_RAW_DOM_RECURSION_DEPTH = 64;

function finalizeTree(
  roots: RawParsedNode[],
  opts: MobileCuaParseOptions = {},
): MobileCuaParsedTree {
  const maxDepth = Math.max(1, Math.min(24, Math.trunc(opts.maxDepth ?? 12)));
  const interactiveOnly = opts.interactiveOnly ?? true;
  let nextRefNum = 1;
  let redactedPasswordCount = 0;
  let nodeCount = 0;

  const visit = (raw: RawParsedNode, emittedDepth: number, rawDepth: number): MobileCuaElementNode[] => {
    if (emittedDepth > maxDepth || rawDepth > MAX_RAW_DOM_RECURSION_DEPTH) return [];

    const isPassword = Boolean(raw.isPassword || raw.role === "secure_text_field");
    if (isPassword) {
      redactedPasswordCount += 1;
    }

    const interactive = raw.interactive ?? isInteractiveNode(raw);
    const hasMeaningfulIdentity = Boolean(
      interactive ||
        isPassword ||
        (raw.text && raw.text.length > 0) ||
        (raw.contentDesc && raw.contentDesc.length > 0) ||
        (raw.resourceId && raw.resourceId.length > 0) ||
        (raw.accessibilityId && raw.accessibilityId.length > 0),
    );

    const isPureLayoutWrapper =
      raw.role === "container" || raw.role === "view" || raw.role === "other";

    // Collapse skipped / pure-layout wrappers BEFORE incrementing `emittedDepth`
    // so deeply nested ArkUI Column/Row/Stack hierarchies do not exhaust `maxDepth: 12`.
    if (interactiveOnly && !interactive && !isPassword) {
      const promoted: MobileCuaElementNode[] = [];
      for (const child of raw.children) {
        promoted.push(...visit(child, emittedDepth, rawDepth + 1));
      }
      return promoted;
    }
    if (!interactiveOnly && !hasMeaningfulIdentity && isPureLayoutWrapper && raw.children.length > 0) {
      const promoted: MobileCuaElementNode[] = [];
      for (const child of raw.children) {
        promoted.push(...visit(child, emittedDepth, rawDepth + 1));
      }
      return promoted;
    }

    const childNodes: MobileCuaElementNode[] = [];
    if (emittedDepth < maxDepth) {
      for (const child of raw.children) {
        childNodes.push(...visit(child, emittedDepth + 1, rawDepth + 1));
      }
    }

    const ref = `@m${nextRefNum++}`;
    nodeCount += 1;

    let rawText = raw.text !== undefined && raw.text.length > 0 ? raw.text : undefined;
    const rawDesc =
      raw.contentDesc !== undefined && raw.contentDesc.length > 0 ? raw.contentDesc : undefined;

    if (!isPassword && interactive && rawText === undefined && rawDesc === undefined && raw.children.length > 0) {
      rawText = aggregateDescendantLabels(raw);
    }

    const text = isPassword ? MOBILE_CUA_PASSWORD_REDACTED : rawText;
    const contentDesc = isPassword ? undefined : rawDesc;

    const out: MobileCuaElementNode = {
      ref,
      role: raw.role,
      ...(raw.resourceId ? { resourceId: raw.resourceId } : {}),
      ...(raw.accessibilityId ? { accessibilityId: raw.accessibilityId } : {}),
      ...(text !== undefined ? { text } : {}),
      ...(contentDesc !== undefined ? { contentDesc } : {}),
      ...(raw.bounds ? { bounds: raw.bounds } : {}),
      ...(raw.clickable !== undefined ? { clickable: raw.clickable } : {}),
      ...(raw.editable !== undefined ? { editable: raw.editable } : {}),
      ...(raw.scrollable !== undefined ? { scrollable: raw.scrollable } : {}),
      ...(raw.enabled !== undefined ? { enabled: raw.enabled } : {}),
      ...(raw.focused !== undefined ? { focused: raw.focused } : {}),
      ...(raw.selected !== undefined ? { selected: raw.selected } : {}),
      ...(raw.checked !== undefined ? { checked: raw.checked } : {}),
      ...(isPassword ? { isPassword: true } : {}),
      ...(interactive !== undefined ? { interactive } : {}),
      ...(childNodes.length > 0 ? { children: childNodes } : {}),
    };
    return [out];
  };

  const tree: MobileCuaElementNode[] = [];
  for (const root of roots) {
    tree.push(...visit(root, 1, 1));
  }
  return { tree, redactedPasswordCount, nodeCount };
}

/**
 * Pure-TS zero-dependency Android UIAutomator XML parser.
 * Normalizes `<node ...>` elements into `MobileCuaElementNode[]` with `@mN` refs and
 * unconditional password redaction (`[REDACTED_PASSWORD]`).
 */
export function parseAndroidUiAutomatorXml(
  xml: string,
  opts: MobileCuaParseOptions = {},
): MobileCuaParsedTree {
  const roots: RawParsedNode[] = [];
  const stack: RawParsedNode[] = [];
  const tagRe = /<\s*(\/?)\s*([A-Za-z0-9_.:-]+)([^<>]*?)(\/?)\s*>/g;

  let match: RegExpExecArray | null;
  while ((match = tagRe.exec(xml)) !== null) {
    const isClosing = match[1] === "/";
    const tagName = match[2]!;
    const attrPart = match[3] ?? "";
    const isSelfClosing = match[4] === "/";

    if (tagName !== "node") continue;

    if (isClosing) {
      stack.pop();
      continue;
    }

    const attrs = parseXmlAttributes(attrPart);
    const role = normalizeAndroidRole(attrs["class"]);
    const isPassword = parseBoolAttr(attrs["password"]) === true;
    const clickable = parseBoolAttr(attrs["clickable"]);
    const longClickable = parseBoolAttr(attrs["long-clickable"]);
    const checkable = parseBoolAttr(attrs["checkable"]);
    const scrollable = parseBoolAttr(attrs["scrollable"]);
    const enabled = parseBoolAttr(attrs["enabled"]);
    const focused = parseBoolAttr(attrs["focused"]);
    const selected = parseBoolAttr(attrs["selected"]);
    const checked = parseBoolAttr(attrs["checked"]);
    const editable = role === "text_field" || isPassword ? true : undefined;
    const resourceId = attrs["resource-id"]?.trim() || undefined;
    const text = attrs["text"] !== undefined && attrs["text"].length > 0 ? attrs["text"] : undefined;
    const contentDesc =
      attrs["content-desc"] !== undefined && attrs["content-desc"].length > 0
        ? attrs["content-desc"]
        : undefined;
    const bounds = parseAndroidBounds(attrs["bounds"]);

    const node: RawParsedNode = {
      role,
      ...(resourceId ? { resourceId } : {}),
      ...(text !== undefined ? { text } : {}),
      ...(contentDesc !== undefined ? { contentDesc } : {}),
      ...(bounds ? { bounds } : {}),
      ...(clickable !== undefined ? { clickable } : {}),
      ...(longClickable !== undefined ? { longClickable } : {}),
      ...(checkable !== undefined ? { checkable } : {}),
      ...(editable !== undefined ? { editable } : {}),
      ...(scrollable !== undefined ? { scrollable } : {}),
      ...(enabled !== undefined ? { enabled } : {}),
      ...(focused !== undefined ? { focused } : {}),
      ...(selected !== undefined ? { selected } : {}),
      ...(checked !== undefined ? { checked } : {}),
      ...(isPassword ? { isPassword: true } : {}),
      children: [],
    };
    node.interactive = isInteractiveNode(node);

    const parent = stack[stack.length - 1];
    if (parent) {
      parent.children.push(node);
    } else {
      roots.push(node);
    }
    if (!isSelfClosing) {
      stack.push(node);
    }
  }

  return finalizeTree(roots, opts);
}

function parseIosXmlToRawNodes(xml: string): RawParsedNode[] {
  const roots: RawParsedNode[] = [];
  const stack: Array<{ tag: string; node: RawParsedNode | null }> = [];
  const tagRe = /<\s*(\/?)\s*([A-Za-z0-9_.:-]+)([^<>]*?)(\/?)\s*>/g;

  let match: RegExpExecArray | null;
  while ((match = tagRe.exec(xml)) !== null) {
    const isClosing = match[1] === "/";
    const tagName = match[2]!;
    const attrPart = match[3] ?? "";
    const isSelfClosing = match[4] === "/";

    if (tagName.startsWith("?") || tagName.startsWith("!")) continue;
    if (isClosing) {
      for (let i = stack.length - 1; i >= 0; i -= 1) {
        if (stack[i]!.tag === tagName) {
          stack.splice(i, stack.length - i);
          break;
        }
      }
      continue;
    }

    if (tagName === "AppiumAUT") {
      if (!isSelfClosing) stack.push({ tag: tagName, node: null });
      continue;
    }

    const attrs = parseXmlAttributes(attrPart);
    const rawType = attrs["type"] || tagName;
    const role = normalizeIosRole(rawType);
    const isPassword =
      role === "secure_text_field" ||
      rawType.toLowerCase().includes("securetextfield") ||
      parseBoolAttr(attrs["isPassword"]) === true;

    const x = Number(attrs["x"]);
    const y = Number(attrs["y"]);
    const width = Number(attrs["width"]);
    const height = Number(attrs["height"]);
    const bounds: MobileCuaRect | undefined =
      Number.isFinite(x) &&
      Number.isFinite(y) &&
      Number.isFinite(width) &&
      Number.isFinite(height) &&
      width >= 0 &&
      height >= 0
        ? { x, y, width, height }
        : undefined;

    const accessibilityId = attrs["name"]?.trim() || attrs["accessibilityId"]?.trim() || undefined;
    const label = attrs["label"]?.trim() || undefined;
    const value = attrs["value"] !== undefined && attrs["value"].length > 0 ? attrs["value"] : undefined;
    const text = value ?? label;
    const contentDesc = label && value && label !== value ? label : undefined;
    const enabled = parseBoolAttr(attrs["enabled"]);
    const focused = parseBoolAttr(attrs["focused"]) ?? parseBoolAttr(attrs["hasKeyboardFocus"]);
    const selected = parseBoolAttr(attrs["selected"]);
    const editable =
      role === "text_field" || role === "secure_text_field" || role === "search_field"
        ? true
        : undefined;
    const clickable =
      role === "button" ||
      role === "pop_up_button" ||
      role === "link" ||
      role === "cell" ||
      role === "switch" ||
      role === "checkbox"
        ? true
        : parseBoolAttr(attrs["accessible"]);
    const scrollable = role === "scroll_view" ? true : undefined;

    const node: RawParsedNode = {
      role,
      ...(accessibilityId ? { accessibilityId } : {}),
      ...(text !== undefined ? { text } : {}),
      ...(contentDesc !== undefined ? { contentDesc } : {}),
      ...(bounds ? { bounds } : {}),
      ...(clickable !== undefined ? { clickable } : {}),
      ...(editable !== undefined ? { editable } : {}),
      ...(scrollable !== undefined ? { scrollable } : {}),
      ...(enabled !== undefined ? { enabled } : {}),
      ...(focused !== undefined ? { focused } : {}),
      ...(selected !== undefined ? { selected } : {}),
      ...(isPassword ? { isPassword: true } : {}),
      children: [],
    };
    node.interactive = isInteractiveNode(node);

    let parentNode: RawParsedNode | null = null;
    for (let i = stack.length - 1; i >= 0; i -= 1) {
      if (stack[i]!.node) {
        parentNode = stack[i]!.node;
        break;
      }
    }
    if (parentNode) {
      parentNode.children.push(node);
    } else {
      roots.push(node);
    }
    if (!isSelfClosing) {
      stack.push({ tag: tagName, node });
    }
  }
  return roots;
}

function parseGenericJsonNode(raw: unknown): RawParsedNode | null {
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) return null;
  const rec = raw as Record<string, unknown>;
  const rawType =
    (typeof rec.type === "string" && rec.type) ||
    (typeof rec.role === "string" && rec.role) ||
    (typeof rec.class === "string" && rec.class) ||
    "view";
  const role = rawType.startsWith("android.")
    ? normalizeAndroidRole(rawType)
    : normalizeIosRole(rawType);
  const isPassword =
    role === "secure_text_field" ||
    rawType.toLowerCase().includes("securetextfield") ||
    parseBoolAttr(rec.isPassword) === true ||
    parseBoolAttr(rec.password) === true;

  const rectObj =
    (rec.bounds && typeof rec.bounds === "object"
      ? (rec.bounds as Record<string, unknown>)
      : rec.rect && typeof rec.rect === "object"
        ? (rec.rect as Record<string, unknown>)
        : rec.frame && typeof rec.frame === "object"
          ? (rec.frame as Record<string, unknown>)
          : null);
  let bounds: MobileCuaRect | undefined;
  if (rectObj) {
    const x = Number(rectObj.x);
    const y = Number(rectObj.y);
    const width = Number(rectObj.width);
    const height = Number(rectObj.height);
    if (
      Number.isFinite(x) &&
      Number.isFinite(y) &&
      Number.isFinite(width) &&
      Number.isFinite(height) &&
      width >= 0 &&
      height >= 0
    ) {
      bounds = { x, y, width, height };
    }
  }
  if (!bounds) {
    bounds = parseAxFrameString(rec.AXFrame ?? rec.frame);
  }

  const accessibilityId =
    (typeof rec.accessibilityId === "string" && rec.accessibilityId.trim()) ||
    (typeof rec.AXUniqueId === "string" && rec.AXUniqueId.trim()) ||
    (typeof rec.name === "string" && rec.name.trim()) ||
    undefined;
  const resourceId =
    typeof rec.resourceId === "string" && rec.resourceId.trim() ? rec.resourceId.trim() : undefined;
  const rawLabel =
    (typeof rec.AXLabel === "string" && rec.AXLabel.trim()) ||
    (typeof rec.label === "string" && rec.label.trim()) ||
    (typeof rec.title === "string" && rec.title.trim()) ||
    undefined;
  const rawVal =
    typeof rec.text === "string" && rec.text.length > 0
      ? rec.text
      : typeof rec.value === "string" && rec.value.length > 0
        ? rec.value
        : typeof rec.AXValue === "string" && rec.AXValue.length > 0
          ? rec.AXValue
          : undefined;
  const text = rawVal ?? rawLabel;
  const contentDesc =
    (typeof rec.contentDesc === "string" && rec.contentDesc.trim()) ||
    (rawLabel && rawVal && rawLabel !== rawVal ? rawLabel : undefined);

  const enabled = parseBoolAttr(rec.enabled);
  const focused = parseBoolAttr(rec.focused);
  const selected = parseBoolAttr(rec.selected);
  const checked = parseBoolAttr(rec.checked);
  const editable =
    parseBoolAttr(rec.editable) ??
    (role === "text_field" || role === "secure_text_field" || role === "search_field"
      ? true
      : undefined);
  const clickable =
    parseBoolAttr(rec.clickable) ??
    (role === "button" ||
    role === "pop_up_button" ||
    role === "link" ||
    role === "cell" ||
    role === "switch" ||
    role === "checkbox"
      ? true
      : undefined);
  const scrollable = parseBoolAttr(rec.scrollable) ?? (role === "scroll_view" ? true : undefined);

  const children: RawParsedNode[] = [];
  if (Array.isArray(rec.children)) {
    for (const child of rec.children) {
      const parsedChild = parseGenericJsonNode(child);
      if (parsedChild) children.push(parsedChild);
    }
  }

  const node: RawParsedNode = {
    role,
    ...(resourceId ? { resourceId } : {}),
    ...(accessibilityId ? { accessibilityId } : {}),
    ...(text !== undefined ? { text } : {}),
    ...(contentDesc !== undefined ? { contentDesc } : {}),
    ...(bounds ? { bounds } : {}),
    ...(clickable !== undefined ? { clickable } : {}),
    ...(editable !== undefined ? { editable } : {}),
    ...(scrollable !== undefined ? { scrollable } : {}),
    ...(enabled !== undefined ? { enabled } : {}),
    ...(focused !== undefined ? { focused } : {}),
    ...(selected !== undefined ? { selected } : {}),
    ...(checked !== undefined ? { checked } : {}),
    ...(isPassword ? { isPassword: true } : {}),
    children,
  };
  node.interactive = parseBoolAttr(rec.interactive) ?? isInteractiveNode(node);
  return node;
}

/**
 * Pure-TS parser normalizing iOS WDA XML, WDA JSON, or `idb describe-all --json` trees
 * into unified `MobileCuaElementNode[]` with `@mN` refs and unconditional password scrubbing.
 */
export function parseIosWdaOrIdbTree(
  raw: string | unknown,
  opts: MobileCuaParseOptions = {},
): MobileCuaParsedTree {
  if (typeof raw === "string") {
    const trimmed = raw.trim();
    if (trimmed.startsWith("<")) {
      return finalizeTree(parseIosXmlToRawNodes(trimmed), opts);
    }
    try {
      const parsed = JSON.parse(trimmed) as unknown;
      return parseIosWdaOrIdbTree(parsed, opts);
    } catch {
      return { tree: [], redactedPasswordCount: 0, nodeCount: 0 };
    }
  }
  const roots: RawParsedNode[] = [];
  if (Array.isArray(raw)) {
    for (const item of raw) {
      const parsed = parseGenericJsonNode(item);
      if (parsed) roots.push(parsed);
    }
  } else {
    const parsed = parseGenericJsonNode(raw);
    if (parsed) roots.push(parsed);
  }
  return finalizeTree(roots, opts);
}

function parseAxFrameString(raw: unknown): MobileCuaRect | undefined {
  if (typeof raw !== "string") return undefined;
  const m =
    /^\{\{\s*(-?\d+(?:\.\d+)?)\s*,\s*(-?\d+(?:\.\d+)?)\s*\}\s*,\s*\{\s*(\d+(?:\.\d+)?)\s*,\s*(\d+(?:\.\d+)?)\s*\}\}$/.exec(
      raw.trim(),
    );
  if (!m) return undefined;
  const x = Number(m[1]);
  const y = Number(m[2]);
  const width = Number(m[3]);
  const height = Number(m[4]);
  if (
    !Number.isFinite(x) ||
    !Number.isFinite(y) ||
    !Number.isFinite(width) ||
    !Number.isFinite(height) ||
    width <= 0 ||
    height <= 0
  ) {
    return undefined;
  }
  return { x, y, width, height };
}

function extractRectFromIosJsonNode(rec: Record<string, unknown>): MobileCuaRect | undefined {
  const rectObj =
    rec.frame && typeof rec.frame === "object" && !Array.isArray(rec.frame)
      ? (rec.frame as Record<string, unknown>)
      : rec.bounds && typeof rec.bounds === "object" && !Array.isArray(rec.bounds)
        ? (rec.bounds as Record<string, unknown>)
        : rec.rect && typeof rec.rect === "object" && !Array.isArray(rec.rect)
          ? (rec.rect as Record<string, unknown>)
          : null;
  if (rectObj) {
    const x = Number(rectObj.x ?? 0);
    const y = Number(rectObj.y ?? 0);
    const width = Number(rectObj.width);
    const height = Number(rectObj.height);
    if (
      Number.isFinite(x) &&
      Number.isFinite(y) &&
      Number.isFinite(width) &&
      Number.isFinite(height) &&
      width > 0 &&
      height > 0
    ) {
      return { x, y, width, height };
    }
  }
  return parseAxFrameString(rec.AXFrame);
}

/**
 * Extracts the iOS logical-point screen size from an `idb ui describe-all --json` payload
 * or WDA XML/JSON hierarchy, preferring the root `Application` frame and falling back to
 * the largest positive `Window` frame.
 */
export function extractIosLogicalScreenSizeFromTree(
  raw: string | unknown,
): MobileCuaScreenSize | undefined {
  let payload: unknown = raw;
  if (typeof payload === "string") {
    const trimmed = payload.trim();
    if (!trimmed) return undefined;
    if (trimmed.startsWith("<")) {
      const roots = parseIosXmlToRawNodes(trimmed);
      let bestApp: MobileCuaScreenSize | undefined;
      let bestWin: MobileCuaScreenSize | undefined;
      const walkRaw = (nodes: readonly RawParsedNode[]): void => {
        for (const n of nodes) {
          if (n.bounds && n.bounds.width > 0 && n.bounds.height > 0) {
            const candidate = {
              width: Math.round(n.bounds.width),
              height: Math.round(n.bounds.height),
            };
            if (candidate.width > 0 && candidate.height > 0) {
              const area = candidate.width * candidate.height;
              if (n.role === "application") {
                if (!bestApp || area > bestApp.width * bestApp.height) bestApp = candidate;
              } else if (n.role === "window") {
                if (!bestWin || area > bestWin.width * bestWin.height) bestWin = candidate;
              }
            }
          }
          if (n.children.length > 0) walkRaw(n.children);
        }
      };
      walkRaw(roots);
      return bestApp ?? bestWin;
    }
    try {
      payload = JSON.parse(trimmed) as unknown;
    } catch {
      return undefined;
    }
  }

  let bestApp: MobileCuaScreenSize | undefined;
  let bestWin: MobileCuaScreenSize | undefined;

  const visit = (item: unknown): void => {
    if (!item || typeof item !== "object") return;
    if (Array.isArray(item)) {
      for (const el of item) visit(el);
      return;
    }
    const rec = item as Record<string, unknown>;
    const rawType =
      (typeof rec.type === "string" && rec.type) ||
      (typeof rec.role === "string" && rec.role) ||
      "";
    const role = normalizeIosRole(rawType);
    if (role === "application" || role === "window") {
      const rect = extractRectFromIosJsonNode(rec);
      if (rect) {
        const candidate = {
          width: Math.round(rect.width),
          height: Math.round(rect.height),
        };
        if (candidate.width > 0 && candidate.height > 0) {
          const area = candidate.width * candidate.height;
          if (role === "application") {
            if (!bestApp || area > bestApp.width * bestApp.height) bestApp = candidate;
          } else if (!bestWin || area > bestWin.width * bestWin.height) {
            bestWin = candidate;
          }
        }
      }
    }
    if (Array.isArray(rec.children)) {
      for (const child of rec.children) visit(child);
    }
  };

  visit(payload);
  return bestApp ?? bestWin;
}

/**
 * Pure-TS parser normalizing HarmonyOS / OpenHarmony `uitest dumpLayout` JSON trees
 * into unified `MobileCuaElementNode[]` with `@mN` refs and unconditional password redaction
 * (`[REDACTED_PASSWORD]`).
 */
export function parseHarmonyUitestLayoutJson(
  raw: string | unknown,
  opts: MobileCuaParseOptions = {},
): MobileCuaParsedTree {
  let payload: unknown = raw;
  if (typeof payload === "string") {
    const trimmed = payload.trim();
    if (!trimmed) {
      return { tree: [], redactedPasswordCount: 0, nodeCount: 0 };
    }
    try {
      payload = JSON.parse(trimmed) as unknown;
    } catch {
      return { tree: [], redactedPasswordCount: 0, nodeCount: 0 };
    }
  }
  const roots: RawParsedNode[] = [];
  if (Array.isArray(payload)) {
    for (const item of payload) {
      const parsed = parseHarmonyUitestNode(item);
      if (parsed) roots.push(parsed);
    }
  } else {
    const parsed = parseHarmonyUitestNode(payload);
    if (parsed) roots.push(parsed);
  }
  return finalizeTree(roots, opts);
}

/**
 * Re-normalizes an already-structured JSON node array (e.g. from `android_hot_http` or mock backend),
 * enforcing deterministic `@mN` refs and unconditional password scrubbing (`[REDACTED_PASSWORD]`).
 */
export function normalizeMobileElementNodes(
  rawNodes: unknown,
  opts: MobileCuaParseOptions = {},
): MobileCuaParsedTree {
  return parseIosWdaOrIdbTree(rawNodes, opts);
}

export function flattenMobileCuaTree(nodes: readonly MobileCuaElementNode[]): MobileCuaElementNode[] {
  const out: MobileCuaElementNode[] = [];
  const walk = (list: readonly MobileCuaElementNode[]) => {
    for (const node of list) {
      out.push(node);
      if (node.children && node.children.length > 0) {
        walk(node.children);
      }
    }
  };
  walk(nodes);
  return out;
}

function stripChildren(node: MobileCuaElementNode): MobileCuaElementNode {
  const { children: _children, ...rest } = node;
  return rest;
}

/**
 * Applies a post-redaction snapshot filter (`role`, `textContains`, `resourceId`, `accessibilityId`,
 * `maxNodes`), returning a compact flat array of matching nodes.
 */
export function applyMobileCuaSnapshotFilter(
  tree: readonly MobileCuaElementNode[],
  filter: MobileCuaSnapshotFilter,
): MobileCuaElementNode[] {
  const flat = flattenMobileCuaTree(tree);
  const roleNeedle = filter.role?.trim().toLowerCase();
  const textNeedle = filter.textContains?.trim().toLowerCase();
  const resourceNeedle = filter.resourceId?.trim().toLowerCase();
  const a11yNeedle = filter.accessibilityId?.trim().toLowerCase();

  const matched: MobileCuaElementNode[] = [];
  for (const node of flat) {
    if (roleNeedle && node.role.toLowerCase() !== roleNeedle) continue;
    if (resourceNeedle && !(node.resourceId ?? "").toLowerCase().includes(resourceNeedle)) continue;
    if (a11yNeedle && !(node.accessibilityId ?? "").toLowerCase().includes(a11yNeedle)) continue;
    if (textNeedle) {
      const hay = `${node.text ?? ""} ${node.contentDesc ?? ""}`.toLowerCase();
      if (!hay.includes(textNeedle)) continue;
    }
    matched.push(stripChildren(node));
    if (filter.maxNodes !== undefined && matched.length >= filter.maxNodes) {
      break;
    }
  }
  return matched;
}

function normalizeDiffText(node: MobileCuaElementNode): string {
  const raw = node.text ?? node.contentDesc ?? "";
  return raw.trim().toLowerCase().replace(/\s+/g, " ");
}

function quantizeDiffBounds(bounds?: MobileCuaRect, gridPx = 16): string {
  if (!bounds) return "";
  const q = (n: number) => Math.round(n / gridPx) * gridPx;
  return `${q(bounds.x)},${q(bounds.y)},${q(bounds.width)},${q(bounds.height)}`;
}

function buildStrongSemanticKey(node: MobileCuaElementNode): string | null {
  const role = node.role.trim().toLowerCase();
  const rid = node.resourceId?.trim().toLowerCase();
  if (rid) return `rid:${role}|${rid}`;
  const aid = node.accessibilityId?.trim().toLowerCase();
  if (aid) return `aid:${role}|${aid}`;
  return null;
}

/**
 * Computes incremental `MobileCuaTreeDiff` between a previous snapshot tree and the current tree
 * using stable semantic identity (`resourceId`, `accessibilityId`, `role + normalizedText`,
 * and `role + quantizedBounds`) with duplicate-sibling disambiguation so inserting a banner or
 * toast at index 0 produces a minimal accurate diff instead of cascading false `@mN` shifts.
 */
export function computeMobileCuaTreeDiff(
  baseSnapshotId: string,
  previousTree: readonly MobileCuaElementNode[],
  currentTree: readonly MobileCuaElementNode[],
): MobileCuaTreeDiff {
  const prevNodes = flattenMobileCuaTree(previousTree).map(stripChildren);
  const currNodes = flattenMobileCuaTree(currentTree).map(stripChildren);

  const matchedPrev = new Set<number>();
  const matchedCurr = new Set<number>();
  const pairs: Array<{ prevIdx: number; currIdx: number }> = [];

  const pairBucket = (prevIndices: number[], currIndices: number[]): void => {
    if (prevIndices.length === 0 || currIndices.length === 0) return;
    if (prevIndices.length === 1 && currIndices.length === 1) {
      const pIdx = prevIndices[0]!;
      const cIdx = currIndices[0]!;
      matchedPrev.add(pIdx);
      matchedCurr.add(cIdx);
      pairs.push({ prevIdx: pIdx, currIdx: cIdx });
      return;
    }

    const remPrev = [...prevIndices];
    const remCurr = [...currIndices];

    const subPairByKey = (keyFn: (n: MobileCuaElementNode) => string | null): void => {
      if (remPrev.length === 0 || remCurr.length === 0) return;
      const prevBySub = new Map<string, number[]>();
      for (const pIdx of remPrev) {
        const k = keyFn(prevNodes[pIdx]!);
        if (!k) continue;
        let arr = prevBySub.get(k);
        if (!arr) {
          arr = [];
          prevBySub.set(k, arr);
        }
        arr.push(pIdx);
      }
      const nextRemCurr: number[] = [];
      const consumedPrev = new Set<number>();
      for (const cIdx of remCurr) {
        const k = keyFn(currNodes[cIdx]!);
        const bucket = k ? prevBySub.get(k) : undefined;
        if (bucket && bucket.length > 0) {
          const pIdx = bucket.shift()!;
          consumedPrev.add(pIdx);
          matchedPrev.add(pIdx);
          matchedCurr.add(cIdx);
          pairs.push({ prevIdx: pIdx, currIdx: cIdx });
        } else {
          nextRemCurr.push(cIdx);
        }
      }
      if (consumedPrev.size > 0) {
        remPrev.splice(0, remPrev.length, ...remPrev.filter((idx) => !consumedPrev.has(idx)));
        remCurr.splice(0, remCurr.length, ...nextRemCurr);
      }
    };

    // Disambiguate duplicate siblings: exact (text + quantizedBounds) -> text -> quantizedBounds -> ordinal
    subPairByKey((n) => {
      const t = normalizeDiffText(n);
      const b = quantizeDiffBounds(n.bounds);
      return t && b ? `${t}|${b}` : null;
    });
    subPairByKey((n) => {
      const t = normalizeDiffText(n);
      return t || null;
    });
    subPairByKey((n) => {
      const b = quantizeDiffBounds(n.bounds);
      return b || null;
    });

    const count = Math.min(remPrev.length, remCurr.length);
    for (let i = 0; i < count; i += 1) {
      const pIdx = remPrev[i]!;
      const cIdx = remCurr[i]!;
      matchedPrev.add(pIdx);
      matchedCurr.add(cIdx);
      pairs.push({ prevIdx: pIdx, currIdx: cIdx });
    }
  };

  const runPass = (keyFn: (node: MobileCuaElementNode) => string | null): void => {
    const prevBuckets = new Map<string, number[]>();
    const currBuckets = new Map<string, number[]>();
    for (let i = 0; i < prevNodes.length; i += 1) {
      if (matchedPrev.has(i)) continue;
      const k = keyFn(prevNodes[i]!);
      if (!k) continue;
      let arr = prevBuckets.get(k);
      if (!arr) {
        arr = [];
        prevBuckets.set(k, arr);
      }
      arr.push(i);
    }
    for (let j = 0; j < currNodes.length; j += 1) {
      if (matchedCurr.has(j)) continue;
      const k = keyFn(currNodes[j]!);
      if (!k) continue;
      let arr = currBuckets.get(k);
      if (!arr) {
        arr = [];
        currBuckets.set(k, arr);
      }
      arr.push(j);
    }
    for (const [k, cList] of currBuckets.entries()) {
      const pList = prevBuckets.get(k);
      if (pList && pList.length > 0) {
        pairBucket(pList, cList);
      }
    }
  };

  // Pass 1: Strong IDs (`resourceId` / `accessibilityId`)
  runPass(buildStrongSemanticKey);
  // Pass 2: Semantic `role + normalizedText`
  runPass((n) => {
    const t = normalizeDiffText(n);
    return t ? `rt:${n.role.trim().toLowerCase()}|${t}` : null;
  });
  // Pass 3: `role + quantizedBounds` fallback (covers icon-only controls & text-changed nodes without IDs)
  runPass((n) => {
    const b = quantizeDiffBounds(n.bounds);
    return b ? `rb:${n.role.trim().toLowerCase()}|${b}` : null;
  });

  // Sort matched pairs in current-tree document order for deterministic `changed` output
  pairs.sort((a, b) => a.currIdx - b.currIdx);

  const added: MobileCuaElementNode[] = [];
  const removedRefs: string[] = [];
  const changed: MobileCuaTreeDiffChange[] = [];

  const comparedKeys: Array<keyof MobileCuaElementNode> = [
    "role",
    "resourceId",
    "accessibilityId",
    "text",
    "contentDesc",
    "bounds",
    "enabled",
    "focused",
    "selected",
    "checked",
    "isPassword",
  ];

  for (const { prevIdx, currIdx } of pairs) {
    const prev = prevNodes[prevIdx]!;
    const curr = currNodes[currIdx]!;
    const diffFields: Record<string, unknown> = {};
    for (const key of comparedKeys) {
      if (JSON.stringify(prev[key]) !== JSON.stringify(curr[key])) {
        diffFields[key] = curr[key] ?? null;
      }
    }
    if (Object.keys(diffFields).length > 0) {
      changed.push({ ref: curr.ref, fields: diffFields });
    }
  }

  for (let j = 0; j < currNodes.length; j += 1) {
    if (!matchedCurr.has(j)) {
      added.push(currNodes[j]!);
    }
  }
  for (let i = 0; i < prevNodes.length; i += 1) {
    if (!matchedPrev.has(i)) {
      removedRefs.push(prevNodes[i]!.ref);
    }
  }

  return { baseSnapshotId, added, removedRefs, changed };
}

function mobileRectArea(bounds?: MobileCuaRect): number {
  if (!bounds || bounds.width <= 0 || bounds.height <= 0) {
    return Number.POSITIVE_INFINITY;
  }
  return bounds.width * bounds.height;
}

function strictlyEnclosesMobileBounds(outer?: MobileCuaRect, inner?: MobileCuaRect): boolean {
  if (
    !outer ||
    !inner ||
    outer.width <= 0 ||
    outer.height <= 0 ||
    inner.width <= 0 ||
    inner.height <= 0
  ) {
    return false;
  }
  if (outer.width * outer.height <= inner.width * inner.height) {
    return false;
  }
  return (
    outer.x <= inner.x &&
    outer.y <= inner.y &&
    outer.x + outer.width >= inner.x + inner.width &&
    outer.y + outer.height >= inner.y + inner.height
  );
}

function isActionableMobileNode(node: MobileCuaElementNode): boolean {
  if (node.clickable === true || node.editable === true) return true;
  return (
    node.role === "button" ||
    node.role === "image_button" ||
    node.role === "pop_up_button" ||
    node.role === "link" ||
    node.role === "switch" ||
    node.role === "checkbox" ||
    node.role === "radio_button" ||
    node.role === "text_field" ||
    node.role === "secure_text_field" ||
    node.role === "search_field"
  );
}

/**
 * Semantic element matcher used by Code-Mode `dev.find`, `dev.exists`, `dev.waitFor`, and `dev.tapMatch`.
 * Ranks leaf / non-enclosing matches ahead of ancestor containers (which often aggregate descendant
 * text), preferring exact text matches, actionable controls, and deeper specificity while keeping
 * stable document order among same-level siblings so `index` remains deterministic across platforms.
 */
export function findMobileCuaElements(
  tree: readonly MobileCuaElementNode[],
  query: MobileCuaElementQuery,
): MobileCuaElementNode[] {
  const roleNeedle = query.role?.trim().toLowerCase();
  const textExact = query.text?.trim().toLowerCase();
  const textContains = query.textContains?.trim().toLowerCase();
  const resourceIdNeedle = query.resourceId?.trim().toLowerCase();
  const accessibilityIdNeedle = query.accessibilityId?.trim().toLowerCase();
  const contentDescContains = query.contentDescContains?.trim().toLowerCase();
  const interactiveOnly = query.interactiveOnly === true;
  const limit = query.limit !== undefined ? Math.max(1, Math.min(200, Math.trunc(query.limit))) : 25;

  const matchesQuery = (node: MobileCuaElementNode): boolean => {
    if (
      interactiveOnly &&
      !node.interactive &&
      !node.clickable &&
      !node.editable &&
      !node.scrollable
    ) {
      return false;
    }
    if (roleNeedle && node.role.toLowerCase() !== roleNeedle) return false;
    if (textExact !== undefined) {
      const t = (node.text ?? "").trim().toLowerCase();
      const cd = (node.contentDesc ?? "").trim().toLowerCase();
      if (t !== textExact && cd !== textExact) return false;
    }
    if (textContains) {
      const hay = `${node.text ?? ""} ${node.contentDesc ?? ""}`.toLowerCase();
      if (!hay.includes(textContains)) return false;
    }
    if (resourceIdNeedle && !(node.resourceId ?? "").toLowerCase().includes(resourceIdNeedle)) {
      return false;
    }
    if (
      accessibilityIdNeedle &&
      !(node.accessibilityId ?? "").toLowerCase().includes(accessibilityIdNeedle)
    ) {
      return false;
    }
    if (
      contentDescContains &&
      !(node.contentDesc ?? "").toLowerCase().includes(contentDescContains)
    ) {
      return false;
    }
    return true;
  };

  const isExactTextMatch = (node: MobileCuaElementNode): boolean => {
    const t = (node.text ?? "").trim().toLowerCase();
    const cd = (node.contentDesc ?? "").trim().toLowerCase();
    if (textExact !== undefined) {
      return t === textExact || cd === textExact;
    }
    if (textContains) {
      return t === textContains || cd === textContains;
    }
    if (contentDescContains) {
      return cd === contentDescContains;
    }
    return false;
  };

  interface RankedCandidate {
    node: MobileCuaElementNode;
    depth: number;
    docOrder: number;
    hasMatchingDescendant: boolean;
    isEnclosingMatch: boolean;
    exactTextMatch: boolean;
    isActionable: boolean;
    area: number;
  }

  const candidates: RankedCandidate[] = [];
  let docOrder = 0;

  const walk = (nodes: readonly MobileCuaElementNode[], depth: number): boolean => {
    let anyMatchInList = false;
    for (const node of nodes) {
      const order = docOrder++;
      const selfMatches = matchesQuery(node);
      const childMatched =
        node.children && node.children.length > 0 ? walk(node.children, depth + 1) : false;
      if (selfMatches) {
        candidates.push({
          node,
          depth,
          docOrder: order,
          hasMatchingDescendant: childMatched,
          isEnclosingMatch: childMatched,
          exactTextMatch: isExactTextMatch(node),
          isActionable: isActionableMobileNode(node),
          area: mobileRectArea(node.bounds),
        });
      }
      if (selfMatches || childMatched) {
        anyMatchInList = true;
      }
    }
    return anyMatchInList;
  };

  walk(tree, 0);

  // Also detect spatial containment for flat/promoted trees where an outer container's bounds
  // strictly enclose another matched target.
  if (candidates.length > 1) {
    for (let i = 0; i < candidates.length; i += 1) {
      const outer = candidates[i]!;
      if (outer.isEnclosingMatch || !outer.node.bounds) continue;
      for (let j = 0; j < candidates.length; j += 1) {
        if (i === j) continue;
        if (strictlyEnclosesMobileBounds(outer.node.bounds, candidates[j]!.node.bounds)) {
          outer.isEnclosingMatch = true;
          break;
        }
      }
    }
  }

  candidates.sort((a, b) => {
    // 1. Leaf / non-enclosing matches always precede ancestor / enclosing containers
    if (a.isEnclosingMatch !== b.isEnclosingMatch) {
      return a.isEnclosingMatch ? 1 : -1;
    }
    // 2. Exact text / contentDesc match precedes partial substring match
    if (a.exactTextMatch !== b.exactTextMatch) {
      return a.exactTextMatch ? -1 : 1;
    }
    // 3. Actionable / clickable control precedes non-clickable node
    if (a.isActionable !== b.isActionable) {
      return a.isActionable ? -1 : 1;
    }
    // 4. Deeper nesting precedes shallower nesting
    if (a.depth !== b.depth) {
      return b.depth - a.depth;
    }
    // 5. Among enclosing containers at the same depth, prefer the smaller / tighter container
    if (a.isEnclosingMatch && b.isEnclosingMatch && a.area !== b.area) {
      return a.area - b.area;
    }
    // 6. Preserve stable document order for same-level siblings
    return a.docOrder - b.docOrder;
  });

  return candidates.slice(0, limit).map((c) => stripChildren(c.node));
}
