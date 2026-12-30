import { readFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { describe, expect, it, vi } from "vitest";

vi.hoisted(() => {
  // `@xterm/addon-fit` UMD bundle references `self` at module evaluation time in Node Vitest.
  if (typeof globalThis.self === "undefined") {
    (globalThis as unknown as Record<string, unknown>).self = globalThis;
  }
});
import {
  decodeWebPreviewDispatch,
  encodeWebPreviewDispatch,
  extractClickableFilePath,
  formatClickableFileRef,
  isLocalDevPreviewUrl,
  isPreviewableHttpUrl,
  MarkdownRenderer,
  parseClickableFileRef,
} from "./components/MarkdownRenderer.js";
import {
  arrayBufferToBase64,
  buildBreadcrumbSegments,
  InspectorFilesPane,
  isLocalDesktopNode,
  MAX_LOCAL_REMOTE_PREVIEW_BYTES,
  normalizeDesktopPlatform,
  normalizeLineHighlightRange,
  resolveInitialMarkdownViewMode,
  upsertRecentPreviewFiles,
} from "./components/inspector/InspectorFilesPane.js";
import {
  canGoBackWebPreview,
  canGoForwardWebPreview,
  createWebPreviewHistory,
  currentWebPreviewUrl,
  goBackWebPreviewHistory,
  goForwardWebPreviewHistory,
  hasVisibleOverlayInDocument,
  InspectorWebPreviewPane,
  pushWebPreviewHistory,
  validateWebPreviewUrl,
  WEB_PREVIEW_IFRAME_SANDBOX,
  WEB_PREVIEW_OVERLAY_SELECTOR,
} from "./components/inspector/InspectorWebPreviewPane.js";
import { RightInspector } from "./components/RightInspector.js";

describe("@nous/web Wave B1: Universal File Preview & Built-in Webpage Preview Tab", () => {
  it("parses file:// (POSIX, Windows drive, percent-encoded), absolute paths, relative paths, and #L12-L34 while rejecting dangerous schemes", () => {
    // POSIX file:// with line range
    expect(parseClickableFileRef("file:///abs/path/to/file.md#L12-L34")).toEqual({
      path: "/abs/path/to/file.md",
      isAbsolute: true,
      startLine: 12,
      endLine: 34,
    });
    expect(extractClickableFilePath("file:///abs/path/to/file.md#L12-L34")).toBe(
      "/abs/path/to/file.md",
    );

    // Windows file:///C:/... with percent-encoded spaces and line range
    expect(
      parseClickableFileRef("file:///C:/Users/dev/My%20Docs/notes%20(1).md#L5-L18"),
    ).toEqual({
      path: "C:/Users/dev/My Docs/notes (1).md",
      isAbsolute: true,
      startLine: 5,
      endLine: 18,
    });

    // file://localhost/...
    expect(parseClickableFileRef("file://localhost/workspace/src/index.ts#L42")).toEqual({
      path: "/workspace/src/index.ts",
      isAbsolute: true,
      startLine: 42,
    });

    // Absolute POSIX paths with :line or #Lstart-Lend
    expect(parseClickableFileRef("/path/to/file.ts:42")).toEqual({
      path: "/path/to/file.ts",
      isAbsolute: true,
      startLine: 42,
    });
    expect(parseClickableFileRef("/path/to/file.ts#L10-L20")).toEqual({
      path: "/path/to/file.ts",
      isAbsolute: true,
      startLine: 10,
      endLine: 20,
    });

    // Absolute Windows path
    expect(parseClickableFileRef("C:\\repo\\src\\main.rs:99")).toEqual({
      path: "C:/repo/src/main.rs",
      isAbsolute: true,
      startLine: 99,
    });

    // Relative workspace paths
    expect(parseClickableFileRef("apps/web/src/App.tsx#L50")).toEqual({
      path: "apps/web/src/App.tsx",
      isAbsolute: false,
      startLine: 50,
    });
    expect(parseClickableFileRef("./packages/protocol/src/common.ts#L10-L25")).toEqual({
      path: "packages/protocol/src/common.ts",
      isAbsolute: false,
      startLine: 10,
      endLine: 25,
    });
    expect(formatClickableFileRef({ path: "/abs/doc.md", startLine: 12, endLine: 34 })).toBe(
      "/abs/doc.md#L12-L34",
    );

    // Dangerous schemes, traversal, remote file hosts, protocol-relative URLs strictly rejected
    for (const dangerous of [
      "javascript:alert(1)",
      "JAVASCRIPT:void(0)",
      "data:text/html,<script>alert(1)</script>",
      "vbscript:msgbox(1)",
      "https://example.com/a.ts",
      "http://localhost:5173/app.ts",
      "//cdn.example.com/script.js",
      "file://evil.example.com/share/a.txt",
      "file:///etc/../etc/passwd",
      "../etc/passwd",
      "/api/v1/sessions",
    ]) {
      expect(parseClickableFileRef(dangerous), `should reject ${dangerous}`).toBeNull();
      expect(extractClickableFilePath(dangerous), `should reject ${dangerous}`).toBeNull();
    }
  });

  it("renders file:// links into in-app preview targets and wires smooth http(s) & localhost webpage preview entry in MarkdownRenderer", () => {
    const md = [
      "查看 [说明文档](file:///workspace/docs/plan.md#L12-L34)",
      "查看 [Windows文档](file:///C:/Users/dev/notes.md#L5)",
      "禁止 [XSS](javascript:alert(1))",
      "本地预览 [Dev Server](http://localhost:5173/dashboard)",
      "外部文档 [Official Docs](https://docs.example.com/guide)",
    ].join("\n\n");

    const html = renderToStaticMarkup(
      createElement(MarkdownRenderer, {
        content: md,
        eventId: "evt_b1_md",
        onFileClick: () => {},
        onWebPreviewClick: () => {},
      }),
    );

    // file:// links (POSIX & Windows) route to in-app previewer (NOT target="_blank")
    expect(html).toContain('data-file-preview="/workspace/docs/plan.md#L12-L34"');
    expect(html).toContain('data-file-preview="C:/Users/dev/notes.md#L5"');
    expect(html).not.toMatch(/data-file-preview="[^"]+"[^>]*target="_blank"/);
    expect(html).not.toContain("javascript:alert");

    // localhost dev link and external https link render cleanly without jumping hover pills
    expect(html).toContain('href="http://localhost:5173/dashboard"');
    expect(html).toContain('href="https://docs.example.com/guide"');
    expect(html).not.toContain('data-testid="md-open-external-btn"');
    expect(html).not.toContain('data-testid="md-web-preview-btn"');

    // Web preview dispatch encoding/decoding roundtrip and safety
    expect(isLocalDevPreviewUrl("http://localhost:3000/test")).toBe(true);
    expect(isLocalDevPreviewUrl("http://127.0.0.1:5173")).toBe(true);
    expect(isLocalDevPreviewUrl("https://docs.example.com")).toBe(false);
    expect(isPreviewableHttpUrl("javascript:alert(1)")).toBeNull();
    expect(isPreviewableHttpUrl("http://tauri.localhost/")).toBeNull();

    const encoded = encodeWebPreviewDispatch("https://docs.example.com/guide");
    expect(encoded).toBe("nous-web-preview:https://docs.example.com/guide");
    expect(decodeWebPreviewDispatch(encoded)).toBe("https://docs.example.com/guide");
    expect(decodeWebPreviewDispatch("nous-web-preview:javascript:alert(1)")).toBeNull();
  });

  it("supports Markdown rendered/source toggle, line highlight normalization, recent files, and no-worktree InspectorFilesPane rendering", () => {
    // Markdown view mode defaults to rendered unless a line range is requested
    expect(resolveInitialMarkdownViewMode("markdown", null)).toBe("rendered");
    expect(
      resolveInitialMarkdownViewMode("markdown", { startLine: 12, endLine: 34 }),
    ).toBe("source");
    expect(resolveInitialMarkdownViewMode("text", null)).toBe("source");

    // Line highlight clamping
    expect(normalizeLineHighlightRange(12, 34, 100)).toEqual({ startLine: 12, endLine: 34 });
    expect(normalizeLineHighlightRange(50, 999, 80)).toEqual({ startLine: 50, endLine: 80 });
    expect(normalizeLineHighlightRange(0, 5)).toBeNull();

    // Recent files dedup & cap
    let recent = upsertRecentPreviewFiles([], { path: "/a/1.md", name: "1.md", openedAt: 1 }, 2);
    recent = upsertRecentPreviewFiles(recent, { path: "/a/2.ts", name: "2.ts", openedAt: 2 }, 2);
    recent = upsertRecentPreviewFiles(recent, { path: "/a/1.md", name: "1.md", openedAt: 3 }, 2);
    expect(recent.map((r) => r.path)).toEqual(["/a/1.md", "/a/2.ts"]);
    recent = upsertRecentPreviewFiles(recent, { path: "/a/3.pdf", name: "3.pdf", openedAt: 4 }, 2);
    expect(recent.map((r) => r.path)).toEqual(["/a/3.pdf", "/a/1.md"]);

    expect(buildBreadcrumbSegments("/workspace/docs/report.md")).toEqual([
      "workspace",
      "docs",
      "report.md",
    ]);

    // Renders seamlessly when session has NO git worktree (cwd = null, nodeId present)
    const noWorktreeHtml = renderToStaticMarkup(
      createElement(InspectorFilesPane, {
        hubUrl: "http://127.0.0.1:8787",
        sessionId: "sess_no_wt",
        nodeId: "node_1",
        cwd: null,
        maximized: false,
        active: true,
        requestedFilePath: null,
        onConsumedRequestedFilePath: () => {},
      }),
    );
    expect(noWorktreeHtml).toContain('data-testid="inspector-files-pane"');
    expect(noWorktreeHtml).toContain("无需绑定 Git Worktree 也可使用");
    expect(noWorktreeHtml).toContain('data-testid="files-recent-popover-trigger"');
    expect(noWorktreeHtml).not.toContain("当前视图未关联代码仓库");

    // Verify source invariants: Markdown rendered/source toggle, <img> only (no dangerous SVG HTML),
    // PDF viewer + download fallback, smooth scrollIntoView, VS Code & System Default buttons
    const srcRoot = dirname(fileURLToPath(import.meta.url));
    const filesPaneSrc = readFileSync(
      join(srcRoot, "components", "inspector", "InspectorFilesPane.tsx"),
      "utf-8",
    );
    expect(filesPaneSrc).toContain('data-testid="files-quick-open-input"');
    expect(filesPaneSrc).toContain("渲染");
    expect(filesPaneSrc).toContain("源码");
    expect(filesPaneSrc).toContain("在 VS Code 中打开");
    expect(filesPaneSrc).toContain("系统默认");
    expect(filesPaneSrc).toContain("scrollIntoView");
    expect(filesPaneSrc).toContain('data-highlighted={isHighlighted ? "true" : "false"}');
    expect(filesPaneSrc).toContain('type="application/pdf"');
    expect(filesPaneSrc).not.toContain("dangerouslySetInnerHTML");
  });

  it("validates http(s)-only URLs, manages back/forward history stack, and renders sandboxed InspectorWebPreviewPane + RightInspector tab", () => {
    // URL validation: allows http/https/localhost, strictly rejects javascript:/file:/data:/vbscript:/internal hosts
    expect(validateWebPreviewUrl("https://example.com/docs")).toEqual({
      ok: true,
      url: "https://example.com/docs",
    });
    expect(validateWebPreviewUrl("http://localhost:5173/app")).toEqual({
      ok: true,
      url: "http://localhost:5173/app",
    });
    expect(validateWebPreviewUrl("localhost:3000/preview")).toEqual({
      ok: true,
      url: "http://localhost:3000/preview",
    });

    for (const bad of [
      "",
      "javascript:alert(1)",
      "file:///etc/passwd",
      "data:text/html,<h1>x</h1>",
      "vbscript:msgbox(1)",
      "ftp://files.example.com/a",
      "nous-visual://localhost/abc",
      "http://tauri.localhost/",
      "http://nous-app.localhost/",
    ]) {
      const res = validateWebPreviewUrl(bad);
      expect(res.ok, `expected rejection for ${bad}`).toBe(false);
    }

    // History stack back / forward / branch truncation
    let hist = createWebPreviewHistory();
    expect(currentWebPreviewUrl(hist)).toBeNull();
    expect(canGoBackWebPreview(hist)).toBe(false);
    expect(canGoForwardWebPreview(hist)).toBe(false);

    hist = pushWebPreviewHistory(hist, "https://one.example.com/");
    hist = pushWebPreviewHistory(hist, "https://two.example.com/");
    hist = pushWebPreviewHistory(hist, "https://three.example.com/");
    expect(currentWebPreviewUrl(hist)).toBe("https://three.example.com/");
    expect(canGoBackWebPreview(hist)).toBe(true);
    expect(canGoForwardWebPreview(hist)).toBe(false);

    hist = goBackWebPreviewHistory(hist);
    expect(currentWebPreviewUrl(hist)).toBe("https://two.example.com/");
    expect(canGoBackWebPreview(hist)).toBe(true);
    expect(canGoForwardWebPreview(hist)).toBe(true);

    // Navigating to a new URL after going back truncates forward branch
    hist = pushWebPreviewHistory(hist, "https://four.example.com/");
    expect(currentWebPreviewUrl(hist)).toBe("https://four.example.com/");
    expect(canGoForwardWebPreview(hist)).toBe(false);
    expect(hist.entries).toEqual([
      "https://one.example.com/",
      "https://two.example.com/",
      "https://four.example.com/",
    ]);

    hist = goBackWebPreviewHistory(hist);
    hist = goForwardWebPreviewHistory(hist);
    expect(currentWebPreviewUrl(hist)).toBe("https://four.example.com/");

    // Sandbox attribute matches specification and never allows top navigation
    expect(WEB_PREVIEW_IFRAME_SANDBOX).toBe(
      "allow-same-origin allow-scripts allow-forms allow-popups",
    );
    expect(WEB_PREVIEW_IFRAME_SANDBOX).not.toContain("allow-top-navigation");

    // SSR of InspectorWebPreviewPane renders controls and external-browser escape hatch
    const webPaneHtml = renderToStaticMarkup(
      createElement(InspectorWebPreviewPane, {
        active: true,
        requestedUrl: null,
        onConsumedRequestedUrl: () => {},
      }),
    );
    expect(webPaneHtml).toContain('data-testid="inspector-web-preview-pane"');
    expect(webPaneHtml).toContain("在外部浏览器打开");
    expect(webPaneHtml).toContain("内置网页预览");
    expect(webPaneHtml).toContain("http://localhost:5173");

    // RightInspector renders the new 网页预览 tab alongside 文件
    const inspectorHtml = renderToStaticMarkup(
      createElement(RightInspector, {
        hubUrl: "http://127.0.0.1:8787",
        theme: "light",
        tab: "web",
        onChangeTab: () => {},
        maximized: false,
        onToggleMaximize: () => {},
        onClose: () => {},
        session: null,
        bot: null,
        node: null,
        nodes: [],
        bots: [],
        childSessions: [],
        activeChildSessionId: null,
        onSelectChildSession: () => {},
        onPromoteChildToMain: () => {},
        onEditBotKnowledge: () => {},
        onRefresh: () => {},
      }),
    );
    expect(inspectorHtml).toContain("网页预览");
    expect(inspectorHtml).toContain("文件");
  });

  it("supports Tauri native child webview overlay occlusion detection and local-vs-remote desktop file open helpers", () => {
    // Overlay occlusion selector covers dialogs, menus, poppers, and Needs You drawer backdrop
    expect(WEB_PREVIEW_OVERLAY_SELECTOR).toContain('[role="dialog"]');
    expect(WEB_PREVIEW_OVERLAY_SELECTOR).toContain('[role="menu"]');
    expect(WEB_PREVIEW_OVERLAY_SELECTOR).toContain('[data-testid="needs-you-drawer-backdrop"]');
    expect(WEB_PREVIEW_OVERLAY_SELECTOR).toContain('[data-state="open"][data-radix-popper-content-wrapper]');

    // Ignores inspector's own ancestor wrapper while detecting sibling dialogs/menus
    const hostEl = { id: "host" } as unknown as Element;
    const ancestorInspectorDialog = {
      contains: (node: Node | null) => node === (hostEl as unknown as Node),
      getAttribute: () => null,
      hidden: false,
      style: {},
    } as unknown as Element;
    const modalDialog = {
      contains: () => false,
      getAttribute: (name: string) => (name === "data-state" ? "open" : null),
      hidden: false,
      style: {},
    } as unknown as Element;
    const closedDialog = {
      contains: () => false,
      getAttribute: (name: string) => (name === "data-state" ? "closed" : null),
      hidden: false,
      style: {},
    } as unknown as Element;

    expect(
      hasVisibleOverlayInDocument(
        { querySelectorAll: () => [ancestorInspectorDialog] } as unknown as Document,
        hostEl,
      ),
    ).toBe(false);
    expect(
      hasVisibleOverlayInDocument(
        { querySelectorAll: () => [ancestorInspectorDialog, closedDialog] } as unknown as Document,
        hostEl,
      ),
    ).toBe(false);
    expect(
      hasVisibleOverlayInDocument(
        { querySelectorAll: () => [ancestorInspectorDialog, modalDialog] } as unknown as Document,
        hostEl,
      ),
    ).toBe(true);

    // Local-vs-remote desktop node matching
    expect(normalizeDesktopPlatform("macos")).toBe("darwin");
    expect(normalizeDesktopPlatform("windows")).toBe("win32");
    expect(normalizeDesktopPlatform("linux")).toBe("linux");

    expect(
      isLocalDesktopNode(
        { platform: "macos", hostname: "MacBook-Pro.local" },
        { id: "node-mac", name: "macbook-pro", platform: "darwin" },
      ),
    ).toBe(true);
    expect(
      isLocalDesktopNode(
        { platform: "macos", hostname: "MacBook-Pro.local" },
        { id: "node-linux", name: "macbook-pro", platform: "linux" },
      ),
    ).toBe(false);
    expect(
      isLocalDesktopNode(
        { platform: "macos", hostname: "MacBook-Pro.local" },
        { id: "node-other", name: "remote-mac", platform: "darwin" },
      ),
    ).toBe(false);

    // Chunked base64 helper & 25 MiB cap constant
    expect(MAX_LOCAL_REMOTE_PREVIEW_BYTES).toBe(25 * 1024 * 1024);
    const bytes = new TextEncoder().encode("hello-nous-remote-file");
    expect(arrayBufferToBase64(bytes.buffer)).toBe(Buffer.from(bytes).toString("base64"));
  });
});
