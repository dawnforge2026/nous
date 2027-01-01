import { existsSync, mkdtempSync, readFileSync, rmSync, statSync } from "node:fs";
import { createServer } from "node:http";
import type { AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import { dirname, extname, join, normalize, resolve, sep } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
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
  ".webmanifest": "application/manifest+json; charset=utf-8",
  ".json": "application/json; charset=utf-8",
  ".woff2": "font/woff2",
};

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

interface HubServerLike {
  baseUrl: string;
  wsNodeUrl: string;
  start(): Promise<{ baseUrl: string; wsNodeUrl: string }>;
  stop(): Promise<void>;
  orchestrator: {
    createBot(input: Record<string, unknown>): { id: string };
    createSession(input: Record<string, unknown>): { id: string };
    createWorkstream(input: Record<string, unknown>): { id: string };
  };
}

interface HubAuthLike {
  generateEd25519KeyPair(): { publicKeyPem: string; privateKeyPem: string };
  signChallenge(nonce: string, nodeId: string, privateKeyPem: string): string;
}

const MATRIX_VIEWPORTS = [
  { name: "desktop-1440", width: 1440, height: 900, mobile: false },
  { name: "laptop-1280", width: 1280, height: 760, mobile: false },
  { name: "phone-390", width: 390, height: 844, mobile: true },
] as const;

const MATRIX_THEMES = ["light", "dark"] as const;

describe("Wave 4B · Multi-Viewport (1440/1280/390) × Dual-Theme (Light/Dark) Playwright Matrix", () => {
  it("verifies zero errors, zero horizontal overflow, mobile 52px header + 4-tab nav + 44px targets + 16px textarea, and clean desktop topbar/inspector", async (ctx) => {
    const here = dirname(fileURLToPath(import.meta.url));
    const webDistDir = resolve(here, "..", "dist");
    const hubDistEntry = resolve(here, "..", "..", "hub", "dist", "hub-server.js");
    const hubAuthEntry = resolve(here, "..", "..", "hub", "dist", "auth.js");

    if (!existsSync(join(webDistDir, "index.html"))) {
      throw new Error(`Built web bundle missing at ${webDistDir}; run pnpm --filter @nous/web build first`);
    }
    if (!existsSync(hubDistEntry) || !existsSync(hubAuthEntry)) {
      throw new Error(`Built Hub dist missing at ${hubDistEntry}; run pnpm --filter @nous/hub... build first`);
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
      console.warn("[wave4 playwright matrix] Chromium unavailable, skipping browser matrix:", err);
    }
    if (!browser) {
      ctx.skip();
      return;
    }
    cleanupCallbacks.push(() => browser.close());

    const hubMod = (await import(pathToFileURL(hubDistEntry).href)) as {
      HubServer: new (opts: Record<string, unknown>) => HubServerLike;
    };
    const authMod = (await import(pathToFileURL(hubAuthEntry).href)) as HubAuthLike;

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
      () =>
        new Promise<void>((r) => {
          webServer.close(() => r());
          webServer.closeAllConnections?.();
        }),
    );
    const webPort = (webServer.address() as AddressInfo).port;
    const webUrl = `http://localhost:${webPort}`;

    const tmpWorkDir = mkdtempSync(join(tmpdir(), "nous-wave4-matrix-"));
    cleanupCallbacks.push(() => rmSync(tmpWorkDir, { recursive: true, force: true }));

    const hub = new hubMod.HubServer({
      host: "127.0.0.1",
      port: 0,
      dbPath: ":memory:",
      artifactDir: join(tmpWorkDir, "artifacts"),
      knowledgeDir: join(tmpWorkDir, "knowledge"),
      apiToken: "wave4-matrix-token",
      profileName: "home",
      networkBoundary: "local_only",
      allowedOrigins: [webUrl],
      outboxPollMs: 40,
      artifactPruneIntervalMs: 0,
      browserLeaseSweepIntervalMs: 0,
      lifecycleResumeDelayMs: 0,
    });
    const hubInfo = await hub.start();
    cleanupCallbacks.push(() => hub.stop());

    const { publicKeyPem, privateKeyPem } = authMod.generateEd25519KeyPair();
    const nodeWs = new WebSocket(hubInfo.wsNodeUrl);
    cleanupCallbacks.push(() => {
      try {
        nodeWs.close();
      } catch {
        // ignore
      }
    });

    await new Promise<void>((resolveReady, rejectReady) => {
      const timer = setTimeout(() => rejectReady(new Error("Mock node registration timed out")), 8_000);
      nodeWs.addEventListener("message", (evt: MessageEvent) => {
        const msg = JSON.parse(String(evt.data)) as {
          id?: string;
          method?: string;
          params?: Record<string, unknown>;
        };
        if (msg.method === "node.challenge" && typeof msg.params?.nonce === "string") {
          const sig = authMod.signChallenge(msg.params.nonce, "node-w4-matrix", privateKeyPem);
          nodeWs.send(
            JSON.stringify({
              jsonrpc: "2.0",
              id: "reg-w4-1",
              priority: "control",
              method: "node.register",
              params: {
                nodeId: "node-w4-matrix",
                name: "Wave4 Matrix Node",
                platform: "linux",
                arch: "x64",
                publicKey: publicKeyPem,
                challengeSignature: sig,
                capabilities: {
                  acpProviders: ["codex-acp"],
                  herdrCore: false,
                  agentBrowser: false,
                  osSandbox: "none",
                  cow: "none",
                },
                allowedRoots: [tmpWorkDir],
                readOnlyRoots: [],
                activeRuns: [],
              },
            }),
          );
          return;
        }
        if (msg.id === "reg-w4-1") {
          clearTimeout(timer);
          resolveReady();
          return;
        }
        if (msg.id) {
          nodeWs.send(JSON.stringify({ jsonrpc: "2.0", id: msg.id, result: { ok: true } }));
        }
      });
      nodeWs.addEventListener("error", (e) => {
        clearTimeout(timer);
        rejectReady(e);
      });
    });

    const bot = hub.orchestrator.createBot({
      name: "Matrix Bot",
      defaultNodeId: "node-w4-matrix",
      defaultProvider: "codex-acp",
      defaultModel: "gpt-5.4",
      defaultEffort: "medium",
      permissionPolicy: "L1",
      homeDir: tmpWorkDir,
    });
    hub.orchestrator.createWorkstream({
      title: "Wave 4 Mobile QA Stream",
      summary: "Verify mobile PWA navigation and CI gates",
    });
    const session = hub.orchestrator.createSession({
      botId: bot.id,
      title: "Wave 4 Responsive Matrix Session",
    });

    for (const theme of MATRIX_THEMES) {
      for (const vp of MATRIX_VIEWPORTS) {
        const context = await browser.newContext({
          viewport: { width: vp.width, height: vp.height },
          hasTouch: vp.mobile,
          isMobile: vp.mobile,
          serviceWorkers: "block",
        });
        const page = await context.newPage();

        await page.addInitScript(
          ({ hubUrl, token, initialTheme }) => {
            localStorage.setItem("nous_hub_base_url", hubUrl);
            localStorage.setItem("nous_cockpit_theme", initialTheme);
            sessionStorage.setItem("nous_hub_api_token", token);
          },
          { hubUrl: hubInfo.baseUrl, token: "wave4-matrix-token", initialTheme: theme },
        );

        const pageErrors: string[] = [];
        const consoleErrors: string[] = [];
        page.on("pageerror", (err) => pageErrors.push(err.message));
        page.on("console", (msg) => {
          if (msg.type() === "error") consoleErrors.push(msg.text());
        });

        await page.goto(`${webUrl}/#/session/${encodeURIComponent(session.id)}`, {
          waitUntil: "domcontentloaded",
        });

        await page.locator("#turn-prompt-input").waitFor({ state: "visible", timeout: 15_000 });
        await page.waitForTimeout(160);

        const label = `${vp.name}/${theme}`;
        expect(pageErrors, `pageErrors on ${label}`).toEqual([]);
        expect(consoleErrors, `consoleErrors on ${label}`).toEqual([]);

        const themeAttr = await page.evaluate(() => document.documentElement.getAttribute("data-theme"));
        expect(themeAttr, `data-theme on ${label}`).toBe(theme);

        // Zero horizontal overflow across every viewport × theme
        const overflow = await page.evaluate(() => ({
          scrollWidth: document.documentElement.scrollWidth,
          innerWidth: window.innerWidth,
        }));
        expect(
          overflow.scrollWidth,
          `horizontal overflow on ${label}: scrollWidth=${overflow.scrollWidth} innerWidth=${overflow.innerWidth}`,
        ).toBeLessThanOrEqual(overflow.innerWidth + 1);

        if (vp.mobile) {
          // 1. Single unified mobile header (<= 60px) & inner conversation-header hidden
          const headerCheck = await page.evaluate(() => {
            const mobileHeader = document.querySelector<HTMLElement>('[data-testid="mobile-unified-header"]');
            const innerHeader = document.querySelector<HTMLElement>('[data-testid="conversation-header"]');
            const mobileRect = mobileHeader?.getBoundingClientRect() ?? null;
            const innerStyle = innerHeader ? window.getComputedStyle(innerHeader) : null;
            return {
              hasMobileHeader: Boolean(mobileHeader),
              mobileHeight: mobileRect?.height ?? 0,
              innerHidden: !innerHeader || innerStyle?.display === "none" || innerHeader.getBoundingClientRect().height === 0,
            };
          });
          expect(headerCheck.hasMobileHeader, `mobile header on ${label}`).toBe(true);
          expect(headerCheck.mobileHeight, `mobile header height on ${label}`).toBeGreaterThanOrEqual(48);
          expect(headerCheck.mobileHeight, `mobile header height <= 60px on ${label}`).toBeLessThanOrEqual(60);
          expect(headerCheck.innerHidden, `inner stacked topbar collapsed on ${label}`).toBe(true);

          // 2. Bottom 4-tab nav visible with >= 44px tap targets + header & composer >= 44px targets
          const targets = await page.evaluate(() => {
            const nav = document.querySelector<HTMLElement>('[data-testid="mobile-bottom-nav"]');
            const selectors = [
              '[data-testid="mobile-header-menu-btn"]',
              '[data-testid="mobile-header-search-btn"]',
              '[data-testid="mobile-header-inspector-btn"]',
              '[data-testid="mobile-tab-chats"]',
              '[data-testid="mobile-tab-inbox"]',
              '[data-testid="mobile-tab-workstreams"]',
              '[data-testid="mobile-tab-more"]',
              '[data-testid="composer-attach-btn"]',
              '[data-testid="composer-voice-btn"]',
              "#send-turn-btn",
            ];
            const measured = selectors.map((sel) => {
              const el = document.querySelector<HTMLElement>(sel);
              const r = el?.getBoundingClientRect();
              return { sel, width: r?.width ?? 0, height: r?.height ?? 0 };
            });
            const textarea = document.querySelector<HTMLTextAreaElement>("#turn-prompt-input");
            const fontSizePx = textarea ? parseFloat(window.getComputedStyle(textarea).fontSize) : 0;
            return {
              navVisible: Boolean(nav && nav.getBoundingClientRect().height >= 48),
              measured,
              fontSizePx,
            };
          });
          expect(targets.navVisible, `bottom nav visible on ${label}`).toBe(true);
          for (const item of targets.measured) {
            expect(item.width, `${item.sel} width >= 44px on ${label}`).toBeGreaterThanOrEqual(43.5);
            expect(item.height, `${item.sel} height >= 44px on ${label}`).toBeGreaterThanOrEqual(43.5);
          }
          expect(targets.fontSizePx, `textarea fontSize >= 16px on ${label}`).toBeGreaterThanOrEqual(16);

          // 3. Interactive mobile navigation & software-keyboard bottom-nav collapse (verified in light mode)
          if (theme === "light") {
            await page.getByTestId("mobile-tab-inbox").click();
            await page.waitForTimeout(100);
            expect(await page.getByTestId("mobile-header-title").textContent()).toContain("待处理");

            await page.getByTestId("mobile-tab-workstreams").click();
            await page.waitForTimeout(100);
            expect(await page.getByTestId("mobile-header-title").textContent()).toContain("需求");

            await page.getByTestId("mobile-tab-more").click();
            await page.getByTestId("mobile-more-sheet").waitFor({ state: "visible", timeout: 5_000 });
            await page.getByTestId("mobile-more-settings").click();
            await page.waitForTimeout(100);
            expect(await page.getByTestId("mobile-header-title").textContent()).toContain("设置");

            await page.getByTestId("mobile-tab-chats").click();
            await page.locator("#turn-prompt-input").waitFor({ state: "visible", timeout: 5_000 });

            // Keyboard-open smooth collapse check
            await page.evaluate(() => {
              document.documentElement.dataset.virtualKeyboard = "open";
              window.dispatchEvent(new Event("resize"));
            });
            await page.waitForTimeout(80);
            expect(await page.getByTestId("mobile-bottom-nav").getAttribute("data-keyboard-open")).toBe("true");
            await page.evaluate(() => {
              delete document.documentElement.dataset.virtualKeyboard;
              window.dispatchEvent(new Event("resize"));
            });
          }
        } else {
          // Desktop (1440x900 & 1280x760): bottom mobile nav hidden, zero clipped topbar or Right Inspector tabs
          const desktopCheck = await page.evaluate(() => {
            const bottomNav = document.querySelector<HTMLElement>('[data-testid="mobile-bottom-nav"]');
            const mobileHeader = document.querySelector<HTMLElement>('[data-testid="mobile-unified-header"]');
            const convHeader = document.querySelector<HTMLElement>('[data-testid="conversation-header"]');
            const convRect = convHeader?.getBoundingClientRect() ?? null;
            const actionsEl = document.querySelector<HTMLElement>('[data-testid="conversation-header-actions"]');
            const actionsRect = actionsEl?.getBoundingClientRect() ?? null;
            return {
              bottomNavHidden: !bottomNav || window.getComputedStyle(bottomNav).display === "none",
              mobileHeaderHidden: !mobileHeader || window.getComputedStyle(mobileHeader).display === "none",
              convHeaderVisible: Boolean(convRect && convRect.height >= 44),
              actionsNotClipped: Boolean(
                convRect && actionsRect && actionsRect.right <= convRect.right + 1.5 && actionsRect.left >= convRect.left - 1,
              ),
            };
          });
          expect(desktopCheck.bottomNavHidden, `bottom nav hidden on ${label}`).toBe(true);
          expect(desktopCheck.mobileHeaderHidden, `mobile header hidden on ${label}`).toBe(true);
          expect(desktopCheck.convHeaderVisible, `desktop conversation header visible on ${label}`).toBe(true);
          expect(desktopCheck.actionsNotClipped, `desktop topbar not clipped on ${label}`).toBe(true);

          // Open Right Inspector and verify zero clipped tabs & zero horizontal overflow
          await page.getByTestId("header-inspector-toggle-btn").click();
          await page.locator(".v2-inspector-header").waitFor({ state: "visible", timeout: 8_000 });
          await page.waitForTimeout(150);

          const inspectorCheck = await page.evaluate(() => {
            const header = document.querySelector<HTMLElement>(".v2-inspector-header");
            const headerRect = header?.getBoundingClientRect() ?? null;
            const tabs = Array.from(document.querySelectorAll<HTMLElement>(".v2-inspector-header [role='tab'], .v2-inspector-tabs button"));
            const clippedTabs = tabs.filter((el) => {
              const r = el.getBoundingClientRect();
              if (r.width === 0 || r.height === 0) return false;
              return headerRect ? r.right > headerRect.right + 1.5 || r.left < headerRect.left - 1.5 : false;
            });
            return {
              hasInspectorHeader: Boolean(headerRect && headerRect.height >= 36),
              tabCount: tabs.length,
              clippedCount: clippedTabs.length,
              scrollWidth: document.documentElement.scrollWidth,
              innerWidth: window.innerWidth,
            };
          });
          expect(inspectorCheck.hasInspectorHeader, `inspector header visible on ${label}`).toBe(true);
          expect(inspectorCheck.clippedCount, `inspector tabs clipped on ${label}`).toBe(0);
          expect(inspectorCheck.scrollWidth, `overflow with inspector open on ${label}`).toBeLessThanOrEqual(
            inspectorCheck.innerWidth + 1,
          );
        }

        await context.close();
      }
    }
  }, 90_000);
});
