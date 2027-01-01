import { existsSync, readFileSync, statSync } from "node:fs";
import { createServer } from "node:http";
import type { AddressInfo } from "node:net";
import { dirname, extname, join, normalize, resolve, sep } from "node:path";
import { fileURLToPath } from "node:url";
import { afterEach, describe, expect, it } from "vitest";

const cleanupCallbacks: Array<() => Promise<void> | void> = [];

afterEach(async () => {
  for (const fn of cleanupCallbacks.splice(0).reverse()) {
    try {
      await fn();
    } catch {
      // ignore teardown errors
    }
  }
}, 30_000);

const MIME_BY_EXT: Record<string, string> = {
  ".html": "text/html; charset=utf-8",
  ".js": "application/javascript; charset=utf-8",
  ".css": "text/css; charset=utf-8",
  ".svg": "image/svg+xml",
  ".png": "image/png",
  ".json": "application/json; charset=utf-8",
  ".woff2": "font/woff2",
};

// Minimal valid 4x4 PNG (blue square)
const TINY_PNG_BYTES = Buffer.from(
  "iVBORw0KGgoAAAANSUhEUgAAAAQAAAAECAIAAAAmkwkpAAAAEklEQVR4nGP4z8DAwMDAwMDAAAAfAAH/7N7WAAAAAElFTkSuQmCC",
  "base64",
);

const SAMPLE_UNIFIED_DIFF = [
  "diff --git a/apps/web/src/demo.ts b/apps/web/src/demo.ts",
  "index 1111111..2222222 100644",
  "--- a/apps/web/src/demo.ts",
  "+++ b/apps/web/src/demo.ts",
  "@@ -1,3 +1,5 @@",
  " export const version = 2;",
  "-export const label = 'old';",
  "+export const label = 'craft-3.0';",
  "+export const elevation = 4;",
].join("\n");

function findChromiumExecutable(): string | undefined {
  const candidates = [
    process.env.NOUS_CHROME_PATH,
    "/usr/bin/google-chrome",
    "/usr/bin/chromium",
    "/usr/bin/chromium-browser",
    "/Applications/Google Chrome.app/Contents/MacOS/Google Chrome",
  ].filter((p): p is string => Boolean(p));
  for (const p of candidates) {
    if (existsSync(p)) return p;
  }
  return undefined;
}

describe("@nous/web real-browser Playwright E2E: Craft 3.0 Design System & Right Inspector Overhaul", () => {
  it(
    "verifies 5 non-clipping tabs, <=100px Files/Web chrome, floating image toolbar, <=140px Diff chrome with collapsed Ship dock & hidden 0-comment Review bar across Light/Dark & 1440x900/1280x760",
    async (ctx) => {
      const here = dirname(fileURLToPath(import.meta.url));
      const webDistDir = resolve(here, "..", "dist");
      if (!existsSync(join(webDistDir, "index.html"))) {
        throw new Error(`Built web bundle missing at ${webDistDir}; run pnpm --filter @nous/web build first`);
      }

      const { chromium } = await import("playwright-core");
      const executablePath = findChromiumExecutable();
      let browser;
      try {
        browser = await chromium.launch({
          headless: true,
          ...(executablePath ? { executablePath } : {}),
          args: ["--no-sandbox", "--disable-setuid-sandbox"],
        });
      } catch (err) {
        console.warn("[playwright test] Chromium unavailable, skipping browser E2E:", err);
      }
      if (!browser) {
        ctx.skip();
        return;
      }
      cleanupCallbacks.push(() => browser.close());

      const now = Date.now();
      const nodeId = "node-local-craft";
      const botId = "bot-craft";
      const sessionId = "sess-craft-1";
      const worktreePath = "/workspace/craft-repo";

      const sampleNode = {
        id: nodeId,
        name: "Ubuntu-Dev",
        platform: "linux",
        arch: "x64",
        status: "online",
        lastHeartbeat: now,
        capabilities: {
          acpProviders: ["codex-acp"],
          herdrCore: true,
          agentBrowser: false,
          osSandbox: "none",
          cow: "none",
        },
      };

      const sampleBot = {
        id: botId,
        name: "CraftBot",
        slug: "craft-bot",
        defaultNodeId: nodeId,
        provider: "codex-acp",
        model: "gpt-5.3-codex",
        permissionMode: "L1",
        status: "active",
        createdAt: now - 60_000,
        updatedAt: now,
      };

      const sampleSession = {
        id: sessionId,
        title: "Nous Craft 3.0 Inspector Verification",
        botId,
        nodeId,
        provider: "codex-acp",
        model: "gpt-5.3-codex",
        permissionMode: "L1",
        status: "idle",
        worktreePath,
        branchName: "feat/craft-3-inspector-overhaul",
        projectId: "proj-craft",
        turnCount: 1,
        createdAt: now - 60_000,
        updatedAt: now,
      };

      const sampleWorkspace = {
        sessionId,
        sessionTitle: sampleSession.title,
        botId,
        origin: "session",
        nodeId,
        repoPath: worktreePath,
        repoName: "craft-repo",
        worktreePath,
        projectId: "proj-craft",
        worktreeId: "wt-craft",
        branchName: "feat/craft-3-inspector-overhaul",
        baseRef: "main",
        isPrimary: true,
        source: "session_init",
        firstSeenAt: now - 60_000,
        lastSeenAt: now,
        currentBranch: "feat/craft-3-inspector-overhaul",
        ahead: 1,
        behind: 0,
        dirtyCount: 1,
        availableBaseRefs: ["main", "feat/craft-3-inspector-overhaul", "origin/main", "HEAD"],
        liveGit: {
          currentBranch: "feat/craft-3-inspector-overhaul",
          ahead: 1,
          behind: 0,
          dirtyCount: 1,
          availableBaseRefs: ["main", "feat/craft-3-inspector-overhaul", "origin/main", "HEAD"],
        },
      };

      const mockHub = createServer((req, res) => {
        const parsed = new URL(req.url ?? "/", "http://127.0.0.1");
        const pathname = parsed.pathname;

        const reqOrigin = req.headers.origin;
        const corsHeaders: Record<string, string> = {
          ...(reqOrigin
            ? {
                "access-control-allow-origin": reqOrigin,
                "access-control-allow-credentials": "true",
                vary: "Origin",
              }
            : { "access-control-allow-origin": "*" }),
          "access-control-allow-methods": "GET,POST,PUT,PATCH,DELETE,OPTIONS",
          "access-control-allow-headers":
            (req.headers["access-control-request-headers"] as string | undefined) ||
            "content-type,authorization,x-nous-client,x-nous-token",
        };
        if (req.method === "OPTIONS") {
          res.writeHead(204, corsHeaders);
          res.end();
          return;
        }

        const sendJson = (body: unknown, status = 200) => {
          const payload = Buffer.from(JSON.stringify(body), "utf8");
          res.writeHead(status, {
            ...corsHeaders,
            "content-type": "application/json; charset=utf-8",
            "content-length": payload.byteLength,
          });
          res.end(payload);
        };

        if (pathname === "/demo-preview") {
          const html = Buffer.from(
            "<!doctype html><html><body style='font-family:sans-serif;padding:16px'><h1>Craft 3.0 Preview Target</h1></body></html>",
            "utf8",
          );
          res.writeHead(200, {
            ...corsHeaders,
            "content-type": "text/html; charset=utf-8",
            "content-length": html.byteLength,
          });
          res.end(html);
          return;
        }

        const sampleProject = {
          id: "proj-craft",
          name: "craft-repo",
          nodeId,
          repoPath: worktreePath,
          defaultBranch: "main",
          createdAt: now - 60_000,
          updatedAt: now,
        };
        const emptyInbox = {
          totalPending: 0,
          approvals: [],
          interruptedSessions: [],
          waitingSessions: [],
          failedSessions: [],
        };

        if (pathname === "/health") return sendJson({ ok: true, version: "0.9.0" });
        if (pathname === "/api/v1/bootstrap") {
          return sendJson({
            authenticated: true,
            nodes: [sampleNode],
            bots: [sampleBot],
            sessions: [sampleSession],
            projects: [sampleProject],
            workstreams: [],
            inbox: emptyInbox,
          });
        }
        if (pathname === "/api/v1/inbox") return sendJson(emptyInbox);
        if (pathname === "/api/v1/auth/status") return sendJson({ authRequired: false, authenticated: true });
        if (pathname === "/api/v1/nodes") return sendJson({ nodes: [sampleNode] });
        if (pathname === "/api/v1/bots") return sendJson({ bots: [sampleBot] });
        if (pathname === "/api/v1/projects") {
          return sendJson({ projects: [sampleProject] });
        }
        if (pathname === "/api/v1/workstreams") return sendJson({ workstreams: [] });
        if (pathname === "/api/v1/approvals") return sendJson({ approvals: [] });
        if (pathname === "/api/v1/sessions") return sendJson({ sessions: [sampleSession] });
        if (pathname === `/api/v1/sessions/${sessionId}`) return sendJson({ session: sampleSession });
        if (pathname === `/api/v1/sessions/${sessionId}/events`) {
          return sendJson({
            events: [
              {
                eventId: "ev_1",
                seq: 1,
                sessionId,
                turnIndex: 1,
                ts: now - 20_000,
                type: "user_message",
                text: "Verify Craft 3.0 Inspector",
              },
              {
                eventId: "ev_2",
                seq: 2,
                sessionId,
                turnIndex: 1,
                ts: now - 10_000,
                type: "assistant_final",
                finalText:
                  "Preview ready:\n- [hero-banner-very-long-architecture-screenshot.png](/workspace/craft-repo/assets/hero-banner-very-long-architecture-screenshot.png)\n- [README.md](/workspace/craft-repo/README.md)",
              },
            ],
            nextCursor: 2,
          });
        }
        if (pathname === `/api/v1/sessions/${sessionId}/workspaces`) {
          return sendJson({ workspaces: [sampleWorkspace] });
        }
        if (pathname === `/api/v1/sessions/${sessionId}/checkpoints`) {
          return sendJson({ checkpoints: [] });
        }
        if (pathname === `/api/v1/sessions/${sessionId}/sidechats`) {
          return sendJson({ sidechats: [] });
        }
        if (pathname === `/api/v1/sessions/${sessionId}/trace`) {
          return sendJson({
            rootSessionId: sessionId,
            summary: {
              botCount: 1,
              sessionCount: 1,
              delegationCount: 0,
              stepCount: 2,
              rolloverCount: 0,
              tokens: {
                grossInput: 1200,
                cachedInput: 600,
                uncachedInput: 600,
                output: 300,
                weightedCostUnits: 1860,
              },
            },
            bots: [
              {
                botId,
                name: "CraftBot",
                nodeId,
                nodeName: "Ubuntu-Dev",
                status: "idle",
                stepCount: 2,
                rolloverCount: 0,
                tokens: {
                  grossInput: 1200,
                  cachedInput: 600,
                  uncachedInput: 600,
                  output: 300,
                  weightedCostUnits: 1860,
                },
                sessions: [
                  {
                    sessionId,
                    title: sampleSession.title,
                    status: "idle",
                    generationIndex: 1,
                    turnCount: 1,
                    stepCount: 2,
                    tokens: {
                      grossInput: 1200,
                      cachedInput: 600,
                      uncachedInput: 600,
                      output: 300,
                      weightedCostUnits: 1860,
                    },
                  },
                ],
              },
            ],
            edges: [],
            anomalies: [],
            externalDelegations: [],
          });
        }
        if (pathname.endsWith("/repo/tree")) {
          return sendJson({
            cwd: worktreePath,
            dir: "",
            truncated: false,
            entries: [
              {
                name: "hero-banner-very-long-architecture-screenshot.png",
                path: "assets/hero-banner-very-long-architecture-screenshot.png",
                type: "file",
                size: TINY_PNG_BYTES.byteLength,
              },
              {
                name: "README.md",
                path: "README.md",
                type: "file",
                size: 128,
              },
            ],
          });
        }
        if (pathname.endsWith("/files/preview")) {
          const reqPath = parsed.searchParams.get("path") ?? "";
          if (reqPath.endsWith(".png")) {
            return sendJson({
              path: `${worktreePath}/assets/hero-banner-very-long-architecture-screenshot.png`,
              name: "hero-banner-very-long-architecture-screenshot.png",
              kind: "image",
              mimeType: "image/png",
              size: TINY_PNG_BYTES.byteLength,
              maxBytes: 25 * 1024 * 1024,
              truncated: false,
              tooLarge: false,
            });
          }
          return sendJson({
            path: `${worktreePath}/README.md`,
            name: "README.md",
            kind: "markdown",
            mimeType: "text/markdown",
            size: 128,
            maxBytes: 1024 * 1024,
            truncated: false,
            tooLarge: false,
            content: "# Craft 3.0\n\nClean 40px file header.\n",
          });
        }
        if (pathname.endsWith("/files/raw") || pathname.endsWith("/files/preview/raw")) {
          res.writeHead(200, {
            ...corsHeaders,
            "content-type": "image/png",
            "content-length": TINY_PNG_BYTES.byteLength,
          });
          res.end(TINY_PNG_BYTES);
          return;
        }
        if (pathname.endsWith("/worktrees/status")) {
          return sendJson({
            branch: "feat/craft-3-inspector-overhaul",
            upstream: "origin/feat/craft-3-inspector-overhaul",
            ahead: 1,
            behind: 0,
            stagedCount: 1,
            unstagedCount: 1,
            untrackedCount: 0,
            availableBaseRefs: ["main", "feat/craft-3-inspector-overhaul", "origin/main", "HEAD"],
            files: [
              {
                path: "apps/web/src/demo.ts",
                stagedStatus: "M",
                unstagedStatus: "M",
                untracked: false,
              },
            ],
          });
        }
        if (pathname.endsWith("/worktrees/diff") || pathname.endsWith("/diff")) {
          return sendJson({
            diff: SAMPLE_UNIFIED_DIFF,
            mergeBaseOid: "927dd3c9de576817f79cebe2004ab6880cbfd33d",
            truncated: false,
          });
        }
        if (pathname.endsWith("/worktrees/pr-status")) {
          return sendJson({ hasPr: false, pr: null });
        }
        if (pathname.endsWith("/worktrees/commits")) {
          return sendJson({ commits: [], totalAhead: 1, baseRef: "main" });
        }
        if (pathname.endsWith("/capabilities") || pathname.includes("/provider-capabilities")) {
          return sendJson({ providers: [], slashCommands: [], modes: [] });
        }
        return sendJson({});
      });

      await new Promise<void>((r) => mockHub.listen(0, "127.0.0.1", () => r()));
      cleanupCallbacks.push(
        () => new Promise<void>((r) => mockHub.close(() => r())),
      );
      const hubPort = (mockHub.address() as AddressInfo).port;
      const hubUrl = `http://127.0.0.1:${hubPort}`;

      const webServer = createServer((req, res) => {
        const reqPath = (req.url ?? "/").split("?")[0] || "/";
        const rel = reqPath === "/" ? "/index.html" : reqPath;
        const safeRel = normalize(rel).replace(/^(\.\.(\/|\\|$))+/, "");
        let filePath = resolve(webDistDir, `.${safeRel.startsWith("/") ? safeRel : `/${safeRel}`}`);
        if (
          (filePath !== webDistDir && !filePath.startsWith(`${webDistDir}${sep}`)) ||
          !existsSync(filePath) ||
          !statSync(filePath).isFile()
        ) {
          filePath = join(webDistDir, "index.html");
        }
        const bytes = readFileSync(filePath);
        const mime = MIME_BY_EXT[extname(filePath).toLowerCase()] ?? "application/octet-stream";
        res.writeHead(200, { "content-type": mime, "content-length": bytes.byteLength });
        res.end(bytes);
      });

      await new Promise<void>((r) => webServer.listen(0, "127.0.0.1", () => r()));
      cleanupCallbacks.push(
        () => new Promise<void>((r) => webServer.close(() => r())),
      );
      const webPort = (webServer.address() as AddressInfo).port;
      const webUrl = `http://127.0.0.1:${webPort}`;

      const matrix: Array<{ theme: "light" | "dark"; width: number; height: number }> = [
        { theme: "light", width: 1440, height: 900 },
        { theme: "dark", width: 1440, height: 900 },
        { theme: "light", width: 1280, height: 760 },
        { theme: "dark", width: 1280, height: 760 },
      ];

      for (const spec of matrix) {
        const context = await browser.newContext({
          viewport: { width: spec.width, height: spec.height },
        });
        const page = await context.newPage();
        const pageErrors: string[] = [];
        page.on("pageerror", (err) => pageErrors.push(err.message));

        await page.addInitScript(
          ({ url, theme }) => {
            localStorage.setItem("nous_hub_base_url", url);
            localStorage.setItem("nous_saved_hubs_v1", JSON.stringify([url]));
            localStorage.setItem("nous_cockpit_theme", theme);
            localStorage.setItem("nous.inspector.open", "1");
            localStorage.setItem("nous.inspector.tab", "files");
          },
          { url: hubUrl, theme: spec.theme },
        );

        await page.goto(`${webUrl}/#/session/${sessionId}`, { waitUntil: "domcontentloaded" });
        try {
          await page.waitForSelector('[data-testid="inspector-tablist"]', { timeout: 12_000 });
        } catch (err) {
          const debugState = await page.evaluate(() => ({
            hash: window.location.hash,
            text: document.body.innerText.slice(0, 600),
            testIds: Array.from(document.querySelectorAll("[data-testid]"))
              .slice(0, 25)
              .map((el) => el.getAttribute("data-testid")),
          }));
          throw new Error(
            `inspector-tablist not visible (${spec.theme} ${spec.width}x${spec.height}): ${JSON.stringify({ debugState, pageErrors })}`,
            { cause: err },
          );
        }

        // 0. Verify Craft 3.0 4-Plane Design Tokens
        const tokenCheck = await page.evaluate(() => {
          const style = getComputedStyle(document.documentElement);
          return {
            theme: document.documentElement.getAttribute("data-theme"),
            bgCanvas: style.getPropertyValue("--bg-canvas").trim().toLowerCase(),
            bgSurface: style.getPropertyValue("--bg-surface").trim().toLowerCase(),
            space1: style.getPropertyValue("--space-1").trim(),
            space6: style.getPropertyValue("--space-6").trim(),
          };
        });
        expect(tokenCheck.theme).toBe(spec.theme);
        if (spec.theme === "light") {
          expect(tokenCheck.bgCanvas).toBe("#f8f8fa");
          expect(["#fff", "#ffffff"]).toContain(tokenCheck.bgSurface);
        } else {
          expect(tokenCheck.bgCanvas).toBe("#090a0d");
          expect(tokenCheck.bgSurface).toBe("#14171f");
        }
        expect(tokenCheck.space1).toBe("4px");
        expect(tokenCheck.space6).toBe("32px");

        // 1. Verify 5 fixed top tabs do NOT clip or overflow (scrollWidth <= clientWidth)
        const tabAudit = await page.evaluate(() => {
          const list = document.querySelector('[data-testid="inspector-tablist"]') as HTMLElement | null;
          if (!list) return null;
          const tabIds = ["files", "web", "diff", "sidechat", "deliverables"];
          const tabs = tabIds.map((id) => {
            const el = document.querySelector(`[data-testid="inspector-tab-${id}"]`) as HTMLElement | null;
            return {
              id,
              exists: Boolean(el),
              rect: el ? el.getBoundingClientRect() : null,
            };
          });
          return {
            scrollWidth: list.scrollWidth,
            clientWidth: list.clientWidth,
            hasPreviewSubbar: Boolean(document.querySelector('[data-testid="inspector-preview-subbar"]')),
            tabs,
          };
        });
        expect(tabAudit).not.toBeNull();
        expect(tabAudit!.hasPreviewSubbar).toBe(false);
        expect(tabAudit!.scrollWidth).toBeLessThanOrEqual(tabAudit!.clientWidth + 1);
        for (const t of tabAudit!.tabs) {
          expect(t.exists).toBe(true);
          expect(t.rect!.width).toBeGreaterThan(24);
        }

        // 2. Verify Files tab: open image via Recent/Quick-Open popover -> chrome <= 100px, popover no clipping, floating pill zero wrap
        await page.click('[data-testid="inspector-tab-files"]');
        await page.waitForSelector('[data-testid="files-recent-popover-trigger"]');
        await page.click('[data-testid="files-recent-popover-trigger"]');
        await page.waitForSelector('[data-testid="files-quick-open-input"]');
        await page.fill(
          '[data-testid="files-quick-open-input"]',
          `${worktreePath}/assets/hero-banner-very-long-architecture-screenshot.png`,
        );
        await page.keyboard.press("Enter");
        await page.waitForSelector('[data-testid="file-image-floating-toolbar"]', { timeout: 10_000 });

        const filesAudit = await page.evaluate(() => {
          const header = document.querySelector('[data-testid="inspector-header"]') as HTMLElement | null;
          const filesHeader = document.querySelector('[data-testid="file-preview-header"]') as HTMLElement | null;
          const imgContainer = document.querySelector('[data-testid="file-preview-image-container"]') as HTMLElement | null;
          const pill = document.querySelector('[data-testid="file-image-floating-toolbar"]') as HTMLElement | null;
          const headerTop = header?.getBoundingClientRect().top ?? 0;
          const canvasTop = imgContainer?.getBoundingClientRect().top ?? 0;
          const pillHeight = pill?.getBoundingClientRect().height ?? 999;
          const pillButtons = pill ? Array.from(pill.querySelectorAll("button")) : [];
          const maxBtnHeight = pillButtons.reduce(
            (m, b) => Math.max(m, b.getBoundingClientRect().height),
            0,
          );
          return {
            headerHeight: header?.getBoundingClientRect().height ?? 0,
            filesHeaderHeight: filesHeader?.getBoundingClientRect().height ?? 0,
            chromeAboveCanvas: canvasTop - headerTop,
            pillHeight,
            maxBtnHeight,
            hasDupMaxBtn: Boolean(document.querySelector('[data-testid="files-toggle-maximize-btn"]')),
          };
        });
        expect(filesAudit.hasDupMaxBtn).toBe(false);
        expect(filesAudit.chromeAboveCanvas).toBeLessThanOrEqual(100);
        expect(filesAudit.pillHeight).toBeLessThanOrEqual(40);
        expect(filesAudit.maxBtnHeight).toBeLessThanOrEqual(28);

        // Open Recent popover again and verify recent chip renders cleanly with zero clipping
        await page.click('[data-testid="files-recent-popover-trigger"]');
        await page.waitForSelector('[data-testid="recent-preview-file-chip"]');
        const recentAudit = await page.evaluate(() => {
          const pop = document.querySelector('[data-testid="files-recent-popover"]') as HTMLElement | null;
          const chip = document.querySelector('[data-testid="recent-preview-file-chip"]') as HTMLElement | null;
          if (!pop || !chip) return null;
          const popRect = pop.getBoundingClientRect();
          const chipRect = chip.getBoundingClientRect();
          return {
            chipInsidePopover: chipRect.left >= popRect.left - 1 && chipRect.right <= popRect.right + 1,
            chipScrollOk: chip.scrollWidth <= chip.clientWidth + 1,
            hasSelectedClass: chip.classList.contains("ui-btn-selected"),
          };
        });
        expect(recentAudit).not.toBeNull();
        expect(recentAudit!.chipInsidePopover).toBe(true);
        expect(recentAudit!.chipScrollOk).toBe(true);
        expect(recentAudit!.hasSelectedClass).toBe(true);
        await page.keyboard.press("Escape");

        // 3. Verify Web preview tab: chrome <= 100px, PC/Mobile viewport toggle works, single external-open button
        await page.click('[data-testid="inspector-tab-web"]');
        await page.waitForSelector('[data-testid="web-preview-toolbar"]');
        const urlInput = page.locator('[data-testid="web-preview-toolbar"] input');
        await urlInput.fill(`${hubUrl}/demo-preview`);
        await urlInput.press("Enter");
        await page.waitForSelector('[data-testid="web-preview-viewport-frame"]', { timeout: 10_000 });

        const webDesktopAudit = await page.evaluate(() => {
          const header = document.querySelector('[data-testid="inspector-header"]') as HTMLElement | null;
          const host = document.querySelector('[data-testid="web-preview-host"]') as HTMLElement | null;
          const openBtns = document.querySelectorAll('[data-testid="web-preview-open-external-btn"]');
          const legacyBanner = document.querySelector('[data-testid="web-preview-remote-proxy-banner"]');
          return {
            chromeAboveCanvas:
              (host?.getBoundingClientRect().top ?? 0) - (header?.getBoundingClientRect().top ?? 0),
            openBtnCount: openBtns.length,
            hasLegacyBanner: Boolean(legacyBanner),
          };
        });
        expect(webDesktopAudit.chromeAboveCanvas).toBeLessThanOrEqual(100);
        expect(webDesktopAudit.openBtnCount).toBe(1);
        expect(webDesktopAudit.hasLegacyBanner).toBe(false);

        await page.click('[data-testid="web-preview-viewport-mobile"]');
        await page.waitForFunction(
          () => {
            const frame = document.querySelector('[data-testid="web-preview-viewport-frame"]') as HTMLElement | null;
            return Boolean(frame && frame.getBoundingClientRect().width <= 376);
          },
          undefined,
          { timeout: 3_000 },
        );
        const mobileFrameWidth = await page.evaluate(() => {
          const frame = document.querySelector('[data-testid="web-preview-viewport-frame"]') as HTMLElement | null;
          return {
            attr: frame?.getAttribute("data-viewport-width"),
            width: frame?.getBoundingClientRect().width ?? 0,
          };
        });
        expect(mobileFrameWidth.attr).toBe("375");
        expect(mobileFrameWidth.width).toBeLessThanOrEqual(376);

        // 4. Verify Diff tab: header chrome <= 140px, Ship dock collapsed by default, Review bar hidden when 0 comments
        await page.click('[data-testid="inspector-tab-diff"]');
        await page.waitForSelector('[data-testid="diff-viewer-toolbar"]', { timeout: 10_000 });

        const diffAudit = await page.evaluate(() => {
          const header = document.querySelector('[data-testid="inspector-header"]') as HTMLElement | null;
          const diffCard = document.querySelector('[data-testid="diff-file-card"]') as HTMLElement | null;
          const shipBar = document.querySelector('[data-testid="git-ship-bar"]') as HTMLElement | null;
          const reviewToolbar = document.querySelector('[data-testid="diff-review-toolbar"]');
          return {
            chromeAboveDiffCards:
              (diffCard?.getBoundingClientRect().top ?? 0) - (header?.getBoundingClientRect().top ?? 0),
            shipExpanded: shipBar?.getAttribute("data-expanded"),
            shipExists: Boolean(shipBar),
            reviewToolbarHidden: reviewToolbar === null,
          };
        });
        expect(diffAudit.shipExists).toBe(true);
        expect(diffAudit.shipExpanded).toBe("false");
        expect(diffAudit.reviewToolbarHidden).toBe(true);
        // chromeAboveDiffCards includes the 12px scroll container top padding, so header chrome itself is chromeAboveDiffCards - 12
        expect(diffAudit.chromeAboveDiffCards - 12).toBeLessThanOrEqual(140);

        // Verify compact density visibly reduces inspector header height
        const densityHeights = await page.evaluate(() => {
          const header = document.querySelector('[data-testid="inspector-header"]') as HTMLElement;
          const comfortableH = header.getBoundingClientRect().height;
          document.documentElement.setAttribute("data-density", "compact");
          const compactH = header.getBoundingClientRect().height;
          return { comfortableH, compactH };
        });
        expect(densityHeights.compactH).toBeLessThan(densityHeights.comfortableH);

        expect(pageErrors).toEqual([]);
        await context.close();
      }
    },
    120_000,
  );
});
