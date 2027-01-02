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
  coreDb: {
    db: {
      prepare(sql: string): { run(...args: unknown[]): unknown };
    };
  };
  orchestrator: {
    createBot(input: Record<string, unknown>): { id: string };
    createSession(input: Record<string, unknown>): { id: string };
  };
}

interface HubAuthLike {
  generateEd25519KeyPair(): { publicKeyPem: string; privateKeyPem: string };
  signChallenge(nonce: string, nodeId: string, privateKeyPem: string): string;
}

describe("@nous/web real-browser Playwright E2E: SideChat Selection Scroll Anchor & Cross-CLI Model Switcher", () => {
  it("preserves scroll position + highlights cited text when opening docked SideChat and switches live ACP providers (agy-acp <-> pi-acp) with honest effort tiers", async (ctx) => {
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
      console.warn("[playwright test] Chromium unavailable, skipping browser E2E:", err);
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
    const crossOriginWebUrl = `http://localhost:${webPort}`;

    const tmpWorkDir = mkdtempSync(join(tmpdir(), "nous-sidechat-anchor-e2e-"));
    cleanupCallbacks.push(() => rmSync(tmpWorkDir, { recursive: true, force: true }));

    const hub = new hubMod.HubServer({
      host: "127.0.0.1",
      port: 0,
      dbPath: ":memory:",
      artifactDir: join(tmpWorkDir, "artifacts"),
      knowledgeDir: join(tmpWorkDir, "knowledge"),
      apiToken: "playwright-anchor-token",
      profileName: "home",
      networkBoundary: "local_only",
      allowedOrigins: [crossOriginWebUrl],
      outboxPollMs: 40,
      artifactPruneIntervalMs: 0,
      browserLeaseSweepIntervalMs: 0,
      lifecycleResumeDelayMs: 0,
    });
    const hubInfo = await hub.start();
    cleanupCallbacks.push(() => hub.stop());

    // Connect mock node advertising agy-acp & pi-acp ONLY (codex-acp uninstalled!)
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
      const timer = setTimeout(() => rejectReady(new Error("Mock node registration timed out")), 10_000);
      nodeWs.addEventListener("message", (ev) => {
        const msg = JSON.parse(String(ev.data)) as {
          id?: string | number;
          method?: string;
          params?: Record<string, unknown>;
        };
        if (msg.method === "node.challenge" && typeof msg.params?.nonce === "string") {
          const sig = authMod.signChallenge(msg.params.nonce, "node-e2e-anchor", privateKeyPem);
          nodeWs.send(
            JSON.stringify({
              jsonrpc: "2.0",
              id: "reg-anchor-1",
              priority: "control",
              method: "node.register",
              params: {
                nodeId: "node-e2e-anchor",
                name: "Anchor E2E Node",
                platform: "linux",
                arch: "x64",
                publicKey: publicKeyPem,
                challengeSignature: sig,
                allowedRoots: [tmpWorkDir],
                readOnlyRoots: [],
                activeRuns: [],
                capabilities: {
                  acpProviders: ["agy-acp", "pi-acp", "claude-acp", "codex-acp"],
                  providerModels: {
                    "pi-acp": [
                      {
                        id: "anthropic/claude-sonnet-4",
                        label: "Claude Sonnet 4 (Pi)",
                        contextWindowTokens: 200_000,
                      },
                      {
                        id: "pi-catalog/fast-non-reasoning",
                        label: "Pi Fast Non-Reasoning",
                        contextWindowTokens: 128_000,
                        supportedEfforts: [],
                        supportsEffort: false,
                      },
                      ...Array.from({ length: 12 }, (_, idx) => ({
                        id: `pi-catalog/model-${idx + 1}`,
                        label: `Pi Model ${idx + 1}`,
                        contextWindowTokens: idx % 2 === 0 ? 272_000 : 1_000_000,
                      })),
                    ],
                  },
                  osSandbox: "none",
                  cow: "none",
                  herdrCore: false,
                  agentBrowser: false,
                },
              },
            }),
          );
          return;
        }
        if (msg.id === "reg-anchor-1") {
          clearTimeout(timer);
          resolveReady();
        }
      });
      nodeWs.addEventListener("error", (err) => {
        clearTimeout(timer);
        rejectReady(err);
      });
    });

    const bot = hub.orchestrator.createBot({
      name: "AnchorBot",
      defaultNodeId: "node-e2e-anchor",
      defaultProvider: "agy-acp",
      defaultModel: "gemini-3-pro",
      defaultEffort: "high",
      permissionPolicy: "L1",
      homeDir: tmpWorkDir,
    });
    const session = hub.orchestrator.createSession({
      botId: bot.id,
      title: "Long Reflow & Cross-CLI Test",
    });

    // Push live agy-acp capabilities with real models & efforts (no fake `max`)
    nodeWs.send(
      JSON.stringify({
        jsonrpc: "2.0",
        priority: "normal",
        method: "session.native_meta",
        params: {
          nodeId: "node-e2e-anchor",
          sessionId: session.id,
          snapshot: {
            provider: "agy-acp",
            source: "live",
            availableCommands: [],
            availableModes: [
              { id: "default", name: "Default", semantic: "default", requiresWritePermission: false },
              { id: "plan", name: "Plan", semantic: "plan", requiresWritePermission: false },
            ],
            currentModeId: "default",
            extraConfigOptions: [],
            availableModels: [
              {
                id: "gemini-3-pro",
                label: "Gemini 3 Pro",
                supportedEfforts: ["low", "medium", "high", "xhigh"],
                supportsEffort: true,
              },
              {
                id: "gemini-3-flash",
                label: "Gemini 3 Flash",
                supportedEfforts: ["low", "medium", "high"],
                supportsEffort: true,
              },
              ...Array.from({ length: 14 }, (_, idx) => ({
                id: `agy-catalog-model-${idx + 1}`,
                label: `AGY Model ${idx + 1}`,
              })),
            ],
            availableEfforts: ["low", "medium", "high", "xhigh"],
            supportsEffort: true,
            supportsCompact: true,
            updatedAt: Date.now(),
          },
        },
      }),
    );

    // Push live claude-acp (Opus has `max`, Sonnet has `low/medium/high`, Haiku has `supportsEffort: false`)
    nodeWs.send(
      JSON.stringify({
        jsonrpc: "2.0",
        priority: "normal",
        method: "session.native_meta",
        params: {
          nodeId: "node-e2e-anchor",
          snapshot: {
            provider: "claude-acp",
            source: "live",
            availableCommands: [],
            availableModes: [],
            currentModeId: null,
            extraConfigOptions: [],
            availableModels: [
              {
                id: "claude-opus-4-6",
                label: "Claude Opus 4.6",
                supportedEfforts: ["low", "medium", "high", "max"],
                supportsEffort: true,
              },
              {
                id: "claude-sonnet-4-6",
                label: "Claude Sonnet 4.6",
                supportedEfforts: ["low", "medium", "high"],
                supportsEffort: true,
              },
              {
                id: "claude-haiku-4-5",
                label: "Claude Haiku 4.5",
                supportedEfforts: [],
                supportsEffort: false,
              },
            ],
            availableEfforts: ["low", "medium", "high", "max"],
            supportsEffort: true,
            supportsCompact: true,
            updatedAt: Date.now(),
          },
        },
      }),
    );

    // Push live codex-acp with explicit `supportsEffort: false` (verifying provider-level unsupported effort notice)
    nodeWs.send(
      JSON.stringify({
        jsonrpc: "2.0",
        priority: "normal",
        method: "session.native_meta",
        params: {
          nodeId: "node-e2e-anchor",
          snapshot: {
            provider: "codex-acp",
            source: "live",
            availableCommands: [],
            availableModes: [],
            currentModeId: null,
            extraConfigOptions: [],
            availableModels: [
              {
                id: "gpt-5.4",
                label: "GPT-5.4",
                supportedEfforts: [],
                supportsEffort: false,
              },
            ],
            supportsEffort: false,
            supportsCompact: false,
            updatedAt: Date.now(),
          },
        },
      }),
    );

    // Seed 14 rich multi-sentence turns so narrowing by 460px causes substantial vertical re-wrapping!
    const now = Date.now();
    const insertEvent = hub.coreDb.db.prepare(
      `INSERT INTO session_events (event_id, session_id, seq, turn_index, generation, kind, payload_json, created_at)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?)`,
    );
    const TARGET_PHRASE = "SIDECHAT_ANCHOR_TARGET_PHRASE_TURN_7";
    let seq = 1;
    for (let t = 1; t <= 14; t++) {
      insertEvent.run(
        `evt_u_${t}`,
        session.id,
        seq++,
        t,
        1,
        "user_msg",
        JSON.stringify({
          type: "user_msg",
          text: `Question ${t}: Please explain how distributed layout reflow compensation behaves when the right-hand inspector drawer expands across desktop viewports and causes long multi-sentence paragraphs to wrap onto additional vertical lines.`,
        }),
        now - (15 - t) * 10_000,
      );
      const longParagraph =
        `Turn ${t} analysis: ` +
        (t === 7 ? `${TARGET_PHRASE} — ` : "") +
        "When the docked right inspector opens at 460px width on desktop viewports, every prose paragraph above the active reading position narrows significantly and wraps into taller blocks. Because overflow-anchor is intentionally set to none to prevent WKWebView streaming scroll jumps, the scroll controller must synchronously compensate scrollTop using the selected passage anchor so the user never loses visual context while opening Side Chat.";
      insertEvent.run(
        `evt_a_${t}`,
        session.id,
        seq++,
        t,
        1,
        "assistant_final",
        JSON.stringify({
          type: "assistant_final",
          finalText: `${longParagraph}\n\n${longParagraph}`,
        }),
        now - (15 - t) * 10_000 + 2_000,
      );
    }
    hub.coreDb.db
      .prepare(`UPDATE sessions SET turn_count = 14, updated_at = ? WHERE id = ?`)
      .run(now, session.id);

    const context = await browser.newContext({ viewport: { width: 1440, height: 860 } });
    cleanupCallbacks.push(() => context.close());
    const page = await context.newPage();
    const pageErrors: string[] = [];
    page.on("pageerror", (err) => pageErrors.push(err.message));

    await page.addInitScript(
      ({ hubBaseUrl, token }: { hubBaseUrl: string; token: string }) => {
        localStorage.setItem("nous_hub_base_url", hubBaseUrl);
        sessionStorage.setItem("nous_hub_api_token", token);
      },
      { hubBaseUrl: hubInfo.baseUrl, token: "playwright-anchor-token" },
    );

    await page.goto(`${crossOriginWebUrl}/#/session/${encodeURIComponent(session.id)}`, {
      waitUntil: "domcontentloaded",
    });

    const stageScroll = page.locator(".nous-stage-scroll");
    await stageScroll.waitFor({ state: "visible", timeout: 15_000 });
    await page.waitForFunction(
      (phrase: string) => document.body.textContent?.includes(phrase) ?? false,
      TARGET_PHRASE,
      { timeout: 15_000 },
    );
    // Wait for bootstrap + live session.native_meta + initial scroll placement to settle before
    // scrolling & creating a text selection, so late header/composer layout updates never trigger
    // ResizeObserver/scroll events that dismiss SelectionSidechatPill right before clicking it.
    await page.waitForFunction(
      () => {
        const trigger = document.querySelector<HTMLElement>('[data-testid="composer-model-effort-trigger"]');
        const container = document.querySelector<HTMLElement>(".nous-stage-scroll");
        return Boolean(
          trigger &&
            trigger.getAttribute("data-provider") === "agy-acp" &&
            container &&
            container.scrollHeight > container.clientHeight &&
            container.scrollTop > 0,
        );
      },
      undefined,
      { timeout: 15_000 },
    );

    // 1. Verify overflow-anchor: none is preserved on .nous-stage-scroll
    const overflowAnchor = await stageScroll.evaluate(
      (el) => window.getComputedStyle(el).overflowAnchor,
    );
    expect(overflowAnchor).toBe("none");

    // 2. Scroll mid-conversation (with real wheel intent) so TARGET_PHRASE is comfortably centered in .nous-stage-scroll.
    // Wait for fonts + scroll event + layout frames to settle BEFORE creating the selection so an async
    // native `scroll` event on slower Linux/macOS CI runners never fires after the selection pill mounts and detaches it.
    await page.evaluate(async (phrase: string) => {
      await document.fonts?.ready;
      const container = document.querySelector<HTMLElement>(".nous-stage-scroll")!;
      const paragraphs = Array.from(container.querySelectorAll<HTMLElement>("[data-turn-index] p"));
      const targetP = paragraphs.find((p) => p.textContent?.includes(phrase))!;
      const containerRect = container.getBoundingClientRect();
      const targetRect = targetP.getBoundingClientRect();
      // Simulate explicit user upward scroll intent so reading lock engages cleanly
      container.dispatchEvent(new WheelEvent("wheel", { deltaY: -120, bubbles: true }));
      // Scroll target paragraph to ~38% down the scroll container viewport
      const desiredOffset = container.clientHeight * 0.38;
      container.scrollTop += targetRect.top - containerRect.top - desiredOffset;
      container.dispatchEvent(new Event("scroll"));
      await new Promise<void>((r) =>
        requestAnimationFrame(() =>
          requestAnimationFrame(() =>
            requestAnimationFrame(() => r()),
          ),
        ),
      );
    }, TARGET_PHRASE);
    // Ensure scrollTop has fully settled (no residual ResizeObserver/programmatic scroll drift)
    await page.waitForFunction(
      () => {
        const container = document.querySelector<HTMLElement>(".nous-stage-scroll");
        if (!container) return false;
        const w = window as unknown as { __lastStableScrollTop?: number; __stableScrollTicks?: number };
        const cur = Math.round(container.scrollTop);
        if (w.__lastStableScrollTop === cur) {
          w.__stableScrollTicks = (w.__stableScrollTicks ?? 0) + 1;
        } else {
          w.__lastStableScrollTop = cur;
          w.__stableScrollTicks = 0;
        }
        return (w.__stableScrollTicks ?? 0) >= 2;
      },
      undefined,
      { timeout: 5_000, polling: "raf" },
    );

    const selectTargetPhrase = async () =>
      page.evaluate((phrase: string) => {
        const container = document.querySelector<HTMLElement>(".nous-stage-scroll")!;
        const paragraphs = Array.from(container.querySelectorAll<HTMLElement>("[data-turn-index] p"));
        const targetP = paragraphs.find((p) => p.textContent?.includes(phrase))!;

        // Select the target phrase inside that paragraph after scroll has settled
        const walker = document.createTreeWalker(targetP, NodeFilter.SHOW_TEXT);
        let textNode: Text | null = null;
        while (walker.nextNode()) {
          const node = walker.currentNode as Text;
          if (node.nodeValue?.includes(phrase)) {
            textNode = node;
            break;
          }
        }
        if (!textNode) throw new Error("Target text node not found");
        const startOffset = textNode.nodeValue!.indexOf(phrase);
        const range = document.createRange();
        range.setStart(textNode, startOffset);
        range.setEnd(textNode, startOffset + phrase.length);
        const sel = window.getSelection()!;
        sel.removeAllRanges();
        sel.addRange(range);
        document.dispatchEvent(new MouseEvent("mouseup", { bubbles: true }));

        const updatedContainerRect = container.getBoundingClientRect();
        const updatedRangeRect = range.getBoundingClientRect();
        return {
          containerWidth: container.clientWidth,
          containerHeight: container.clientHeight,
          rangeTopRel: updatedRangeRect.top - updatedContainerRect.top,
          scrollTop: container.scrollTop,
        };
      }, TARGET_PHRASE);

    const beforeMetrics = await selectTargetPhrase();
    expect(beforeMetrics.rangeTopRel).toBeGreaterThan(50);
    expect(beforeMetrics.rangeTopRel).toBeLessThan(beforeMetrics.containerHeight * 0.7);

    // 3. Click floating `在旁聊中提问` pill to open docked 460px RightInspector
    const pill = page.getByTestId("sidechat-selection-pill");
    await pill.waitFor({ state: "visible", timeout: 8_000 });
    // Wait for pill geometry to settle across two animation frames (eliminates CI transient detach/stability race)
    await page.waitForFunction(
      () => {
        const el = document.querySelector<HTMLElement>('[data-testid="sidechat-selection-pill"]');
        if (!el || !el.isConnected) return false;
        const r = el.getBoundingClientRect();
        return r.width > 0 && r.height > 0;
      },
      undefined,
      { timeout: 5_000 },
    );
    await page.evaluate(
      () =>
        new Promise<void>((r) =>
          requestAnimationFrame(() => requestAnimationFrame(() => r())),
        ),
    );
    await pill.click({ timeout: 10_000 });

    await page.getByTestId("sidechat-pane").waitFor({ state: "visible", timeout: 8_000 });
    await page.getByTestId("sidechat-cite-pill").waitFor({ state: "visible", timeout: 5_000 });

    // Wait briefly for ResizeObserver + rAF settle frames
    await page.waitForTimeout(250);

    const afterMetrics = await page.evaluate((phrase: string) => {
      const container = document.querySelector<HTMLElement>(".nous-stage-scroll")!;
      const paragraphs = Array.from(container.querySelectorAll<HTMLElement>("[data-turn-index] p"));
      const targetP = paragraphs.find((p) => p.textContent?.includes(phrase))!;
      const containerRect = container.getBoundingClientRect();
      const targetRect = targetP.getBoundingClientRect();
      const citedBlock = container.querySelector('[data-sidechat-cited="true"]');
      return {
        containerWidth: container.clientWidth,
        containerHeight: container.clientHeight,
        targetTopRel: targetRect.top - containerRect.top,
        targetBottomRel: targetRect.bottom - containerRect.top,
        scrollTop: container.scrollTop,
        hasCitedHighlight: Boolean(citedBlock),
      };
    }, TARGET_PHRASE);

    // Docked inspector genuinely narrowed .nous-stage-scroll
    expect(beforeMetrics.containerWidth - afterMetrics.containerWidth).toBeGreaterThanOrEqual(300);
    // Selected passage stayed visible in viewport with minimal vertical drift (NOT pushed off-screen!)
    expect(afterMetrics.targetTopRel).toBeGreaterThanOrEqual(0);
    expect(afterMetrics.targetTopRel).toBeLessThanOrEqual(afterMetrics.containerHeight * 0.8);
    expect(Math.abs(afterMetrics.targetTopRel - beforeMetrics.rangeTopRel)).toBeLessThan(80);
    // Transient highlight applied on the cited block
    expect(afterMetrics.hasCitedHighlight).toBe(true);

    // 4. Verify Composer Toolbar pixel-perfect alignment (unified 28px height, centered baseline, icon-only provider + friendly label, provider tooltip)
    const modelTrigger = page.getByTestId("composer-model-effort-trigger");
    await modelTrigger.waitFor({ state: "visible", timeout: 5_000 });
    expect(await page.getByTestId("composer-provider-badge").count()).toBe(0);
    expect(await modelTrigger.getAttribute("data-provider")).toBe("agy-acp");
    // Friendly label shown on trigger (NO redundant `AGY` text badge, NOT raw `gemini-3-pro`), while title & aria-label mention provider + friendly label
    const triggerText = (await modelTrigger.textContent()) ?? "";
    expect(triggerText).toContain("Gemini 3 Pro");
    expect(triggerText).not.toContain("AGY");
    expect(triggerText).not.toContain("gemini-3-pro");
    expect(await modelTrigger.getAttribute("title")).toContain("AGY");
    expect(await modelTrigger.getAttribute("title")).toContain("Gemini 3 Pro");
    expect(await modelTrigger.getAttribute("aria-label")).toContain("Gemini 3 Pro");

    const toolbarMetrics = await page.evaluate(() => {
      const selectors = [
        '[data-testid="composer-attach-btn"]',
        '[data-testid="composer-model-effort-trigger"]',
        '[data-testid="composer-permission-trigger"]',
        '[data-testid="composer-voice-btn"]',
        "#send-turn-btn",
      ];
      const items = selectors.map((sel) => {
        const el = document.querySelector<HTMLElement>(sel);
        if (!el) throw new Error(`Missing toolbar control: ${sel}`);
        const r = el.getBoundingClientRect();
        const cs = window.getComputedStyle(el);
        return {
          sel,
          left: r.left,
          right: r.right,
          height: r.height,
          centerY: r.top + r.height / 2,
          fontFamily: cs.fontFamily,
          borderRadius: cs.borderRadius,
        };
      });
      const triggerEl = document.querySelector<HTMLElement>('[data-testid="composer-model-effort-trigger"]')!;
      const permEl = document.querySelector<HTMLElement>('[data-testid="composer-permission-trigger"]')!;
      const dividerEl = document.querySelector<HTMLElement>(".nous-composer-toolbar-divider");
      const slashEl = document.querySelector<HTMLElement>('[data-testid="composer-slash-btn"]');
      const voiceInActions = Boolean(
        document.querySelector('.nous-composer-actions [data-testid="composer-voice-btn"]'),
      );
      return {
        items,
        triggerFontMatchesPermission:
          window.getComputedStyle(triggerEl).fontFamily ===
          window.getComputedStyle(permEl).fontFamily,
        hasDivider: Boolean(dividerEl),
        hasStandaloneSlashBtn: Boolean(slashEl),
        voiceInActions,
        hasLegacyPlanPill: Boolean(document.querySelector('[data-testid="composer-plan-toggle"]')),
      };
    });
    expect(toolbarMetrics.hasDivider).toBe(false);
    expect(toolbarMetrics.hasStandaloneSlashBtn).toBe(false);
    expect(toolbarMetrics.triggerFontMatchesPermission).toBe(true);
    expect(toolbarMetrics.voiceInActions).toBe(true);
    expect(toolbarMetrics.hasLegacyPlanPill).toBe(false);
    const baselineHeight = toolbarMetrics.items[0]!.height;
    const baselineCenterY = toolbarMetrics.items[0]!.centerY;
    for (const item of toolbarMetrics.items) {
      expect(Math.abs(item.height - 28)).toBeLessThanOrEqual(1);
      expect(Math.abs(item.height - baselineHeight)).toBeLessThanOrEqual(1);
      expect(Math.abs(item.centerY - baselineCenterY)).toBeLessThanOrEqual(1.5);
    }

    // 5. Verify 3-zone non-clipping Popover with 20+ models across multiple providers, adaptive Effort bars, search, custom model target, uninstalled hint & cross-CLI switch
    const checkPopoverAndSidechatInTheme = async (themeMode: "light" | "dark") => {
      await page.evaluate((mode: "light" | "dark") => {
        document.documentElement.setAttribute("data-theme", mode);
      }, themeMode);

      await modelTrigger.click();
      const menu = page.getByTestId("composer-model-effort-menu");
      await menu.waitFor({ state: "visible" });

      // Top Provider tabs & bottom Effort bar remain completely unclipped while middle list scrolls!
      const popoverLayout = await page.evaluate(() => {
        const menuEl = document.querySelector<HTMLElement>('[data-testid="composer-model-effort-menu"]')!;
        const tabsEl = document.querySelector<HTMLElement>('[data-testid="composer-provider-tabs"]')!;
        const searchEl = document.querySelector<HTMLElement>('[data-testid="composer-model-search-input"]')!;
        const listEl = document.querySelector<HTMLElement>('[data-testid="composer-model-list"]')!;
        const effortBarEl = document.querySelector<HTMLElement>('[data-testid="composer-effort-bar"]')!;
        const effortBtns = Array.from(effortBarEl.querySelectorAll<HTMLElement>(".nous-composer-effort-btn"));
        const menuRect = menuEl.getBoundingClientRect();
        const tabsRect = tabsEl.getBoundingClientRect();
        const searchRect = searchEl.getBoundingClientRect();
        const effortRect = effortBarEl.getBoundingClientRect();
        const btnRects = effortBtns.map((b) => b.getBoundingClientRect());
        return {
          menuTop: menuRect.top,
          menuBottom: menuRect.bottom,
          tabsTop: tabsRect.top,
          searchTop: searchRect.top,
          effortTop: effortRect.top,
          effortBottom: effortRect.bottom,
          effortRight: effortRect.right,
          listScrollable: listEl.scrollHeight > listEl.clientHeight,
          effortCount: effortBtns.length,
          effortMinTop: Math.min(...btnRects.map((r) => r.top)),
          effortMaxTop: Math.max(...btnRects.map((r) => r.top)),
          effortMinWidth: Math.min(...btnRects.map((r) => r.width)),
          effortMaxWidth: Math.max(...btnRects.map((r) => r.width)),
          effortLastRight: btnRects[btnRects.length - 1]!.right,
        };
      });
      expect(popoverLayout.tabsTop).toBeGreaterThanOrEqual(popoverLayout.menuTop);
      expect(popoverLayout.searchTop).toBeGreaterThanOrEqual(popoverLayout.menuTop);
      expect(popoverLayout.effortBottom).toBeLessThanOrEqual(popoverLayout.menuBottom + 1);
      expect(popoverLayout.listScrollable).toBe(true);
      // 4-effort bar (low/medium/high/xhigh): single row, equal widths, zero trailing column gap
      expect(popoverLayout.effortCount).toBe(4);
      expect(popoverLayout.effortMaxTop - popoverLayout.effortMinTop).toBeLessThanOrEqual(1);
      expect(popoverLayout.effortMaxWidth - popoverLayout.effortMinWidth).toBeLessThanOrEqual(2);
      expect(popoverLayout.effortRight - popoverLayout.effortLastRight).toBeLessThanOrEqual(6);

      // Honest effort tiers for agy-acp: NO fake `max`
      expect(await page.getByTestId("composer-effort-btn-max").count()).toBe(0);
      await page.getByTestId("composer-model-option-agy-acp:gemini-3-pro").waitFor({ state: "visible" });
      await page.getByTestId("composer-model-option-agy-acp:gemini-3-flash").waitFor({ state: "visible" });

      // Default catalog has ONLY the 4 first-class providers (NO gemini-cli or opencode tabs)
      expect(await page.getByTestId("composer-provider-tab-gemini-cli").count()).toBe(0);
      expect(await page.getByTestId("composer-provider-tab-opencode").count()).toBe(0);

      // When all 4 first-class supported providers are installed on the node, NO uninstalled-CLI footer appears
      expect(await page.getByTestId("composer-uninstalled-providers-toggle").count()).toBe(0);

      // Search filters across all available providers
      const searchInput = page.getByTestId("composer-model-search-input");
      await searchInput.fill("Claude Sonnet 4");
      await page.getByTestId("composer-model-option-pi-acp:anthropic/claude-sonnet-4").waitFor({ state: "visible" });
      await searchInput.fill("");

      // Switch to Pi provider tab -> shows cross-CLI hint & conservative 5-effort single-row segmented bar (NO xhigh without live data!)
      await page.getByTestId("composer-provider-tab-pi-acp").click();
      await page.getByTestId("composer-cross-cli-hint").waitFor({ state: "visible" });
      expect((await page.getByTestId("composer-cross-cli-hint").textContent()) ?? "").toContain(
        "跨 CLI 交接",
      );

      const piEffortMetrics = await page.evaluate(() => {
        const effortBarEl = document.querySelector<HTMLElement>('[data-testid="composer-effort-bar"]')!;
        const effortBtns = Array.from(effortBarEl.querySelectorAll<HTMLElement>(".nous-composer-effort-btn"));
        const btnRects = effortBtns.map((b) => b.getBoundingClientRect());
        return {
          count: effortBtns.length,
          minTop: Math.min(...btnRects.map((r) => r.top)),
          maxTop: Math.max(...btnRects.map((r) => r.top)),
          barRight: effortBarEl.getBoundingClientRect().right,
          lastRight: btnRects[btnRects.length - 1]!.right,
        };
      });
      expect(piEffortMetrics.count).toBe(5);
      expect(await page.getByTestId("composer-effort-btn-xhigh").count()).toBe(0);
      expect(piEffortMetrics.maxTop - piEffortMetrics.minTop).toBeLessThanOrEqual(1);
      expect(piEffortMetrics.barRight - piEffortMetrics.lastRight).toBeLessThanOrEqual(6);

      await page.keyboard.press("Escape");
      await menu.waitFor({ state: "hidden" });

      // SideChat Model Picker alignment, icon-only CLI brand mark, compact empty textarea, hidden empty action bar, and unified L0/L1 shield pill
      const scPicker = page.getByTestId("sidechat-model-picker");
      await scPicker.waitFor({ state: "visible" });
      const scPickerText = (await scPicker.textContent()) ?? "";
      expect(scPickerText).toContain("Gemini 3 Pro");
      expect(scPickerText).not.toContain("AGY");
      expect(await scPicker.getAttribute("title")).toContain("AGY");
      expect(
        await scPicker.locator('[data-testid="provider-brand-icon"][data-provider-brand="agy"]').count(),
      ).toBe(1);
      expect(
        await modelTrigger.locator('[data-testid="provider-brand-icon"][data-provider-brand="agy"]').count(),
      ).toBe(1);
      // Empty SideChat hides `.sidechat-action-bar` completely (0px height) and renders L0/L1 shield pill in bottom toolbar
      expect(await page.getByTestId("sidechat-action-bar").count()).toBe(0);
      expect(await page.getByTestId("sidechat-can-run-switch").count()).toBe(0);
      const scPermTrigger = page.getByTestId("sidechat-permission-trigger");
      await scPermTrigger.waitFor({ state: "visible" });
      expect((await scPermTrigger.textContent()) ?? "").not.toContain("跟随");
      expect((await scPermTrigger.textContent()) ?? "").toContain("Full Access");
      // Empty SideChat textarea stays compact (<= 44px, never inflated to ~100-140px)
      const scEmptyMetrics = await page.evaluate(() => {
        const ta = document.querySelector<HTMLTextAreaElement>('[data-testid="sidechat-composer-input"]')!;
        const picker = document.querySelector<HTMLElement>('[data-testid="sidechat-model-picker"]')!;
        const perm = document.querySelector<HTMLElement>('[data-testid="sidechat-permission-trigger"]')!;
        const taRect = ta.getBoundingClientRect();
        const pickerRect = picker.getBoundingClientRect();
        const permRect = perm.getBoundingClientRect();
        return {
          taHeight: taRect.height,
          permRightOfPicker: permRect.left >= pickerRect.right - 1,
          sameRow: Math.abs(permRect.top + permRect.height / 2 - (pickerRect.top + pickerRect.height / 2)) <= 2,
          permHeight: permRect.height,
        };
      });
      expect(scEmptyMetrics.taHeight).toBeLessThanOrEqual(44);
      expect(scEmptyMetrics.taHeight).toBeGreaterThanOrEqual(32);
      expect(scEmptyMetrics.permRightOfPicker).toBe(true);
      expect(scEmptyMetrics.sameRow).toBe(true);
      expect(Math.abs(scEmptyMetrics.permHeight - 28)).toBeLessThanOrEqual(1);
      // Direct 1-click `+` in SideChat opens native file chooser with zero popover menu
      const [scFileChooser] = await Promise.all([
        page.waitForEvent("filechooser", { timeout: 5_000 }),
        page.getByTestId("sidechat-plus-menu-btn").click(),
      ]);
      expect(scFileChooser.isMultiple()).toBe(true);
      expect(await page.getByTestId("sidechat-plus-menu").count()).toBe(0);
      await scPicker.click();
      const scPopover = page.getByTestId("sidechat-model-popover");
      await scPopover.waitFor({ state: "visible" });
      const scLayout = await page.evaluate(() => {
        const pop = document.querySelector<HTMLElement>('[data-testid="sidechat-model-popover"]')!;
        const bar = document.querySelector<HTMLElement>('[data-testid="sidechat-effort-bar"]')!;
        const btns = Array.from(bar.querySelectorAll<HTMLElement>(".sidechat-effort-btn"));
        const popRect = pop.getBoundingClientRect();
        const barRect = bar.getBoundingClientRect();
        const btnRects = btns.map((b) => b.getBoundingClientRect());
        return {
          barInsidePop: barRect.bottom <= popRect.bottom + 1 && barRect.top >= popRect.top,
          singleRow: Math.max(...btnRects.map((r) => r.top)) - Math.min(...btnRects.map((r) => r.top)) <= 1,
          count: btns.length,
        };
      });
      expect(scLayout.barInsidePop).toBe(true);
      expect(scLayout.singleRow).toBe(true);
      expect(scLayout.count).toBe(4);
      await page.keyboard.press("Escape");
      await scPopover.waitFor({ state: "hidden" });
    };

    await checkPopoverAndSidechatInTheme("light");
    await checkPopoverAndSidechatInTheme("dark");

    // 5a. Main composer Radix permission dropdown (no native <select>) + parent-cap gating in SideChat
    const mainPermTrigger = page.getByTestId("composer-permission-trigger");
    expect(await mainPermTrigger.evaluate((el) => el.tagName)).toBe("BUTTON");
    expect(await page.locator('[data-testid="composer-card"] select').count()).toBe(0);
    await mainPermTrigger.click();
    const mainPermMenu = page.getByTestId("session-permission-mode-select");
    await mainPermMenu.waitFor({ state: "visible" });
    expect((await mainPermMenu.textContent()) ?? "").toContain("Full Access · 完全访问");
    expect((await mainPermMenu.textContent()) ?? "").toContain("Auto Edit · 自动编辑");
    expect((await mainPermMenu.textContent()) ?? "").toContain("Ask · 每次确认");
    expect((await mainPermMenu.textContent()) ?? "").toContain("Read Only · 只读");
    await page.getByTestId("composer-permission-option-auto_edit").click();
    await page.waitForFunction(
      () =>
        document
          .querySelector('[data-testid="composer-permission-trigger"]')
          ?.getAttribute("data-permission-mode") === "auto_edit",
      undefined,
      { timeout: 5_000 },
    );
    expect((await mainPermTrigger.textContent()) ?? "").toContain("Auto Edit");

    // Verify SideChat trigger pill immediately tracks Follow Parent -> Auto Edit (no stale Full Access)
    // and dropdown disables full_access when parent is auto_edit
    const scPermTriggerCapCheck = page.getByTestId("sidechat-permission-trigger");
    await page.waitForFunction(
      () =>
        document
          .querySelector('[data-testid="sidechat-permission-trigger"]')
          ?.getAttribute("data-effective-permission-mode") === "auto_edit",
      undefined,
      { timeout: 5_000 },
    );
    expect((await scPermTriggerCapCheck.textContent()) ?? "").toContain("Auto Edit");
    await scPermTriggerCapCheck.click();
    await page.getByTestId("sidechat-permission-menu").waitFor({ state: "visible" });
    expect(
      await page.getByTestId("sidechat-permission-option-full_access").getAttribute("data-exceeds-parent"),
    ).toBe("true");
    expect(
      await page.getByTestId("sidechat-permission-option-full_access").getAttribute("aria-disabled"),
    ).toBe("true");
    await page.keyboard.press("Escape");
    await page.getByTestId("sidechat-permission-menu").waitFor({ state: "hidden" });

    // Restore Main composer back to full_access for subsequent checks
    await mainPermTrigger.click();
    await page.getByTestId("composer-permission-option-full_access").click();
    await page.waitForFunction(
      () =>
        document
          .querySelector('[data-testid="composer-permission-trigger"]')
          ?.getAttribute("data-permission-mode") === "full_access",
      undefined,
      { timeout: 5_000 },
    );

    // 5b. Interactive SideChat permission mode pill toggle (full_access -> read_only -> full_access, no inherit item) + empty textarea height stability across resize & reopen
    const scPermTriggerInteractive = page.getByTestId("sidechat-permission-trigger");
    await scPermTriggerInteractive.click();
    const scPermMenu = page.getByTestId("sidechat-permission-menu");
    await scPermMenu.waitFor({ state: "visible" });
    expect(await page.getByTestId("sidechat-permission-option-inherit").count()).toBe(0);
    await page.getByTestId("sidechat-permission-option-read_only").click();
    await scPermMenu.waitFor({ state: "hidden", timeout: 5_000 });
    await page.waitForFunction(
      () =>
        document
          .querySelector('[data-testid="sidechat-permission-trigger"]')
          ?.getAttribute("data-permission-level") === "L0",
      undefined,
      { timeout: 5_000 },
    );
    expect((await scPermTriggerInteractive.textContent()) ?? "").toContain("Read Only");
    await scPermTriggerInteractive.click();
    await scPermMenu.waitFor({ state: "visible", timeout: 5_000 });
    await page.getByTestId("sidechat-permission-option-full_access").click();
    await scPermMenu.waitFor({ state: "hidden", timeout: 5_000 });
    await page.waitForFunction(
      () =>
        document
          .querySelector('[data-testid="sidechat-permission-trigger"]')
          ?.getAttribute("data-permission-level") === "L1",
      undefined,
      { timeout: 5_000 },
    );
    expect((await scPermTriggerInteractive.textContent()) ?? "").toContain("Full Access");
    expect((await scPermTriggerInteractive.textContent()) ?? "").not.toContain("跟随");

    // Narrow -> wide resize must NEVER leave empty SideChat textarea inflated
    const origViewport = page.viewportSize() ?? { width: 1360, height: 860 };
    await page.setViewportSize({ width: 920, height: 860 });
    await page.waitForTimeout(120);
    const narrowTaHeight = await page
      .getByTestId("sidechat-composer-input")
      .evaluate((el) => el.getBoundingClientRect().height);
    expect(narrowTaHeight).toBeLessThanOrEqual(44);
    await page.setViewportSize(origViewport);
    await page.waitForTimeout(120);
    const restoredTaHeight = await page
      .getByTestId("sidechat-composer-input")
      .evaluate((el) => el.getBoundingClientRect().height);
    expect(restoredTaHeight).toBeLessThanOrEqual(44);

    // 6. Verify custom model submits to the ACTIVE TAB's provider (`pi-acp`), NOT hardcoded `session.provider` (`agy-acp`)
    const switchRequests: Array<{ provider?: string; model?: string; effort?: string }> = [];
    page.on("request", (req) => {
      if (req.method() === "POST" && req.url().includes("/switch-model")) {
        try {
          switchRequests.push(JSON.parse(req.postData() || "{}"));
        } catch {
          // ignore
        }
      }
    });

    await modelTrigger.click();
    await page.getByTestId("composer-model-effort-menu").waitFor({ state: "visible" });
    await page.getByTestId("composer-provider-tab-pi-acp").click();
    await page.getByTestId("composer-effort-btn-minimal").click();
    await page.getByTestId("composer-custom-model-toggle").click();
    const customInput = page.getByTestId("composer-custom-model-input");
    await customInput.fill("pi-custom/my-model");
    await customInput.press("Enter");

    await page.waitForFunction(
      () =>
        document
          .querySelector('[data-testid="composer-model-effort-trigger"]')
          ?.getAttribute("data-provider") === "pi-acp" &&
        Boolean(
          document.querySelector(
            '[data-testid="composer-model-effort-trigger"] [data-provider-brand="pi"]',
          ),
        ),
      undefined,
      { timeout: 8_000 },
    );
    expect(switchRequests[switchRequests.length - 1]).toMatchObject({
      provider: "pi-acp",
      model: "pi-custom/my-model",
      effort: "minimal",
    });

    // 7. Reproduce & verify stale-catalog race fix:
    //    - Set agy-acp session to `xhigh` first
    //    - Push delayed live `pi-acp` probe snapshot (simulating post-restart probe completion) with ONLY off..high (NO xhigh!)
    //    - Open popover -> live-refreshes `/api/v1/providers/models` -> Pi tab shows ONLY 5 levels (NO xhigh!)
    //    - Switch from agy-acp (`xhigh`) to pi-acp (`anthropic/claude-sonnet-4`) -> lands on `high`, NEVER resurrects `xhigh`!
    await modelTrigger.click();
    await page.getByTestId("composer-provider-tab-agy-acp").click();
    await page.getByTestId("composer-effort-btn-xhigh").click();
    await page.getByTestId("composer-model-option-agy-acp:gemini-3-pro").click();
    await page.waitForFunction(
      () =>
        document
          .querySelector('[data-testid="composer-model-effort-trigger"]')
          ?.getAttribute("data-provider") === "agy-acp" &&
        (document.querySelector('[data-testid="composer-model-effort-trigger"]')?.textContent?.includes("xhigh") ?? false),
      undefined,
      { timeout: 8_000 },
    );

    let catalogRefetches = 0;
    page.on("request", (req) => {
      if (req.method() === "GET" && req.url().includes("/api/v1/providers/models")) {
        catalogRefetches += 1;
      }
    });

    // Delayed node probe finishes for pi-acp AFTER initial page load!
    nodeWs.send(
      JSON.stringify({
        jsonrpc: "2.0",
        priority: "normal",
        method: "session.native_meta",
        params: {
          nodeId: "node-e2e-anchor",
          snapshot: {
            provider: "pi-acp",
            source: "live",
            availableCommands: [],
            availableModes: [],
            currentModeId: null,
            extraConfigOptions: [],
            availableModels: [
              {
                id: "anthropic/claude-sonnet-4",
                label: "Claude Sonnet 4 (Pi)",
                supportedEfforts: ["off", "minimal", "low", "medium", "high"],
                supportsEffort: true,
              },
              {
                id: "pi-catalog/fast-non-reasoning",
                label: "Pi Fast Non-Reasoning",
                supportedEfforts: [],
                supportsEffort: false,
              },
            ],
            availableEfforts: ["off", "minimal", "low", "medium", "high"],
            supportsEffort: true,
            supportsCompact: true,
            updatedAt: Date.now(),
          },
        },
      }),
    );

    // Wait briefly for Hub to ingest delayed snapshot, then open popover to trigger live catalog refresh
    await page.waitForTimeout(250);
    await modelTrigger.click();
    await page.getByTestId("composer-model-effort-menu").waitFor({ state: "visible" });
    expect(catalogRefetches).toBeGreaterThanOrEqual(1);

    await page.getByTestId("composer-provider-tab-pi-acp").click();
    await page.getByTestId("composer-effort-btn-off").waitFor({ state: "visible" });
    await page.getByTestId("composer-effort-btn-minimal").waitFor({ state: "visible" });
    await page.getByTestId("composer-effort-btn-high").waitFor({ state: "visible" });
    expect(await page.getByTestId("composer-effort-btn-xhigh").count()).toBe(0);
    expect(await page.getByTestId("composer-effort-btn-max").count()).toBe(0);

    // Switch directly from agy-acp (`xhigh`) -> pi-acp (`anthropic/claude-sonnet-4`): MUST clamp to `high`!
    await page.getByTestId("composer-model-option-pi-acp:anthropic/claude-sonnet-4").click();
    await page.waitForFunction(
      () =>
        (document
          .querySelector('[data-testid="composer-model-effort-trigger"]')
          ?.textContent?.includes("Claude Sonnet 4 (Pi)") ?? false) &&
        (document
          .querySelector('[data-testid="composer-model-effort-trigger"]')
          ?.textContent?.includes("high") ?? false) &&
        !(document
          .querySelector('[data-testid="composer-model-effort-trigger"]')
          ?.textContent?.includes("xhigh") ?? false),
      undefined,
      { timeout: 8_000 },
    );
    expect(switchRequests[switchRequests.length - 1]).toMatchObject({
      provider: "pi-acp",
      model: "anthropic/claude-sonnet-4",
      effort: "high",
    });

    // Reopen on Pi: STILL only 5 buttons (off..high), ZERO `xhigh` button!
    await modelTrigger.click();
    await page.getByTestId("composer-effort-btn-high").waitFor({ state: "visible" });
    expect(await page.getByTestId("composer-effort-btn-xhigh").count()).toBe(0);
    await page.keyboard.press("Escape");
    await page.getByTestId("composer-model-effort-menu").waitFor({ state: "hidden", timeout: 5_000 });

    // 8. Verify real per-provider & per-model efforts across tabs:
    //    - Claude tab shows real `max` level (NOT hardcoded 4 levels!)
    //    - Gemini CLI tab shows muted unsupported notice (ZERO fake effort buttons!)
    //    - Switching to Claude Opus (max) -> Claude Sonnet (low/medium/high) clamps `max -> high` automatically
    //    - Switching to non-reasoning Pi model hides trigger effort label & shows model-level unsupported notice
    await modelTrigger.click();
    await page.getByTestId("composer-model-effort-menu").waitFor({ state: "visible" });

    // 8a. Codex tab with supportsEffort === false => muted notice, 0 effort buttons
    await page.getByTestId("composer-provider-tab-codex-acp").click();
    const codexNotice = page.getByTestId("composer-effort-unsupported");
    await codexNotice.waitFor({ state: "visible" });
    expect((await codexNotice.textContent()) ?? "").toContain("暂不支持调节推理深度");
    expect(await page.getByTestId("composer-effort-bar").count()).toBe(0);

    // 8b. Claude tab: shows real `max` level & switching to Opus with `max` -> then Sonnet clamps `max -> high`
    await page.getByTestId("composer-provider-tab-claude-acp").click();
    await page.getByTestId("composer-effort-btn-max").waitFor({ state: "visible" });
    await page.getByTestId("composer-effort-btn-max").click();
    await page.getByTestId("composer-model-option-claude-acp:claude-opus-4-6").click();
    await page.waitForFunction(
      () =>
        document
          .querySelector('[data-testid="composer-model-effort-trigger"]')
          ?.getAttribute("data-provider") === "claude-acp" &&
        Boolean(
          document.querySelector(
            '[data-testid="composer-model-effort-trigger"] [data-provider-brand="claude"]',
          ),
        ) &&
        (document.querySelector('[data-testid="composer-model-effort-trigger"]')?.textContent?.includes("max") ?? false),
      undefined,
      { timeout: 8_000 },
    );

    // Switch same-provider from Claude Opus (`max`) -> Claude Sonnet (`["low","medium","high"]`): MUST clamp `max -> high`!
    await modelTrigger.click();
    await page.getByTestId("composer-model-option-claude-acp:claude-sonnet-4-6").click();
    await page.waitForFunction(
      () =>
        (document.querySelector('[data-testid="composer-model-effort-trigger"]')?.textContent?.includes("Claude Sonnet 4.6") ?? false) &&
        (document.querySelector('[data-testid="composer-model-effort-trigger"]')?.textContent?.includes("high") ?? false),
      undefined,
      { timeout: 8_000 },
    );
    expect(switchRequests[switchRequests.length - 1]).toMatchObject({
      provider: "claude-acp",
      model: "claude-sonnet-4-6",
      effort: "high",
    });

    // 8c. Switch to non-reasoning Pi model -> trigger omits effort label & popover shows model-level unsupported notice
    await modelTrigger.click();
    await page.getByTestId("composer-provider-tab-pi-acp").click();
    await page.getByTestId("composer-model-option-pi-acp:pi-catalog/fast-non-reasoning").click();
    await page.waitForFunction(
      () =>
        document
          .querySelector('[data-testid="composer-model-effort-trigger"]')
          ?.getAttribute("data-supports-effort") === "false",
      undefined,
      { timeout: 8_000 },
    );
    expect(await page.locator('[data-testid="composer-model-effort-trigger"] .nous-composer-effort-label').count()).toBe(0);
    await modelTrigger.click();
    const modelUnsupportedNotice = page.getByTestId("composer-effort-unsupported");
    await modelUnsupportedNotice.waitFor({ state: "visible" });
    expect((await modelUnsupportedNotice.textContent()) ?? "").toContain("当前模型不支持调节推理深度");
    await page.keyboard.press("Escape");
    await page.getByTestId("composer-model-effort-menu").waitFor({ state: "hidden", timeout: 5_000 });

    // 8d. SideChat popover also live-refreshes catalog & respects real per-provider/per-model efforts:
    //     - Inherits non-reasoning Pi model -> shows model-level unsupported notice
    //     - Switching SideChat to reasoning Pi model (`anthropic/claude-sonnet-4`) -> shows 5 levels (NO `xhigh`)
    //     - Claude tab shows `max`, Gemini CLI tab shows provider-level unsupported notice
    await page.getByTestId("sidechat-model-picker").click();
    await page.getByTestId("sidechat-model-popover").waitFor({ state: "visible", timeout: 5_000 });
    await page.getByTestId("sidechat-effort-unsupported").waitFor({ state: "visible" });
    await page.getByTestId("sidechat-model-option-pi-acp:anthropic/claude-sonnet-4").click();
    await page.getByTestId("sidechat-model-popover").waitFor({ state: "hidden", timeout: 5_000 });
    await page.getByTestId("sidechat-model-picker").click();
    await page.getByTestId("sidechat-model-popover").waitFor({ state: "visible", timeout: 5_000 });
    await page.getByTestId("sidechat-effort-high").waitFor({ state: "visible" });
    expect(await page.getByTestId("sidechat-effort-xhigh").count()).toBe(0);
    await page.getByTestId("sidechat-provider-tab-claude-acp").click();
    await page.getByTestId("sidechat-effort-max").waitFor({ state: "visible" });
    await page.getByTestId("sidechat-provider-tab-codex-acp").click();
    await page.getByTestId("sidechat-effort-unsupported").waitFor({ state: "visible" });
    expect(await page.getByTestId("sidechat-effort-bar").count()).toBe(0);
    await page.keyboard.press("Escape");
    await page.getByTestId("sidechat-model-popover").waitFor({ state: "hidden", timeout: 5_000 });

    // 9. Verify ProviderQuotaPopover outdated-CLI banner + node switcher remain unclipped when 5+ quota cards overflow vertically
    const fulfillCrossOriginJson = async (
      route: { request: () => { method: () => string; headers: () => Record<string, string> }; fulfill: (opts: Record<string, unknown>) => Promise<void> },
      payload: unknown,
    ) => {
      const origin = route.request().headers()["origin"] ?? crossOriginWebUrl;
      const corsHeaders = {
        "access-control-allow-origin": origin,
        "access-control-allow-credentials": "true",
        "access-control-allow-methods": "GET, POST, OPTIONS",
        "access-control-allow-headers": "authorization, content-type",
      };
      if (route.request().method() === "OPTIONS") {
        await route.fulfill({ status: 204, headers: corsHeaders });
        return;
      }
      await route.fulfill({
        status: 200,
        contentType: "application/json",
        headers: corsHeaders,
        body: JSON.stringify(payload),
      });
    };
    await page.route("**/api/v1/providers/quota*", async (route) => {
      await fulfillCrossOriginJson(route, {
        generatedAt: Date.now(),
        policy: {
          claudeOAuthManualCheckEnabled: false,
          backgroundRefreshMinIntervalMs: 15 * 60_000,
          freshnessTtlMs: 5 * 60_000,
        },
        nodeStatuses: [
          { nodeId: "node-alpha", nodeName: "Alpha Workstation", status: "ok" },
          { nodeId: "node-beta", nodeName: "Beta Mac Studio", status: "ok" },
        ],
        readings: [
          ...["antigravity", "codex", "claude", "custom-pool-1", "custom-pool-2"].map((prov, idx) => ({
            nodeId: "node-alpha",
            nodeName: "Alpha Workstation",
            provider: prov,
            displayName: `Provider ${idx + 1} (${prov})`,
            status: "ok",
            source: "official_cli",
            planType: "Pro",
            windows: [
              { id: `${prov}-5h`, label: "5 小时", remainingPercent: 85 - idx * 10, exhausted: false },
              { id: `${prov}-7d`, label: "7 天", remainingPercent: 72 - idx * 5, exhausted: false },
            ],
            buckets: [],
            fetchedAt: Date.now(),
            stale: false,
          })),
          {
            nodeId: "node-beta",
            nodeName: "Beta Mac Studio",
            provider: "codex",
            displayName: "Codex (Beta)",
            status: "ok",
            source: "official_rpc",
            windows: [{ id: "beta-5h", label: "5 小时", remainingPercent: 95, exhausted: false }],
            buckets: [],
            fetchedAt: Date.now(),
            stale: false,
          },
        ],
      });
    });
    await page.route("**/api/v1/fleet/cli-versions*", async (route) => {
      await fulfillCrossOriginJson(route, {
        generatedAt: Date.now(),
        totalOutdated: 3,
        nodes: [
          {
            nodeId: "node-alpha",
            nodeName: "Alpha Workstation",
            platform: "linux",
            arch: "x64",
            status: "ok",
            checkedAt: Date.now(),
            cached: false,
            outdatedCount: 3,
            entries: [
              {
                id: "codex",
                displayName: "Codex CLI",
                category: "agent_cli",
                installed: true,
                installedVersion: "0.125.0",
                latestVersion: "0.128.0",
                status: "outdated",
                installSource: "npm_global",
                writable: true,
                updatePlan: {
                  runnable: true,
                  command: "npm install --prefix /home/dev/.nous/tools --save @openai/codex@latest",
                  execArgs: [],
                },
                checkedAt: Date.now(),
              },
              {
                id: "codex-acp",
                displayName: "Codex ACP",
                category: "acp_adapter",
                installed: true,
                installedVersion: "0.10.0",
                latestVersion: "0.11.0",
                status: "outdated",
                installSource: "acp_package",
                writable: true,
                updatePlan: {
                  runnable: true,
                  command: "npm install --prefix /home/dev/.nous/tools --save @agentclientprotocol/codex-acp@latest",
                  execArgs: [],
                },
                checkedAt: Date.now(),
              },
              {
                id: "claude-agent-acp",
                displayName: "Claude Agent ACP",
                category: "acp_adapter",
                installed: true,
                installedVersion: "0.21.0",
                latestVersion: "0.22.0",
                status: "outdated",
                installSource: "acp_package",
                writable: true,
                updatePlan: {
                  runnable: true,
                  command: "npm install --prefix /home/dev/.nous/tools --save @agentclientprotocol/claude-agent-acp@latest",
                  execArgs: [],
                },
                checkedAt: Date.now(),
              },
            ],
          },
        ],
      });
    });

    await page.getByTestId("quota-popover-trigger").click();
    await page.getByTestId("quota-popover-content").waitFor({ state: "visible" });
    await page.getByTestId("quota-outdated-cli-banner").waitFor({ state: "visible" });
    await page.getByTestId("quota-node-switcher").waitFor({ state: "visible" });

    const quotaLayout = await page.evaluate(() => {
      const scrollBody = document.querySelector<HTMLElement>('[data-testid="quota-popover-scroll-body"]')!;
      const banner = document.querySelector<HTMLElement>('[data-testid="quota-outdated-cli-banner"]')!;
      const switcher = document.querySelector<HTMLElement>('[data-testid="quota-node-switcher"]')!;
      const bRect = banner.getBoundingClientRect();
      const sRect = switcher.getBoundingClientRect();
      return {
        bannerY: bRect.y,
        bannerHeight: bRect.height,
        switcherY: sRect.y,
        switcherHeight: sRect.height,
        bodyOverflows: scrollBody.scrollHeight > scrollBody.clientHeight,
      };
    });
    expect(quotaLayout.bodyOverflows).toBe(true);
    expect(quotaLayout.bannerHeight).toBeGreaterThanOrEqual(26);
    expect(quotaLayout.switcherHeight).toBeGreaterThanOrEqual(26);
    expect(quotaLayout.switcherY).toBeGreaterThanOrEqual(quotaLayout.bannerY + quotaLayout.bannerHeight - 0.5);

    // Node tabs remain clickable and switch readings cleanly
    await page.getByTestId("quota-node-tab-node-beta").click();
    await page.getByTestId("quota-reading-node-beta-codex").waitFor({ state: "visible" });

    // Switching to CLI tab via outdated banner renders unclipped CLI rows
    await page.getByTestId("quota-outdated-cli-banner").click();
    await page.getByTestId("quota-cli-tab-panel").waitFor({ state: "visible" });
    const cliRowHeight = await page
      .getByTestId("quota-cli-outdated-row-node-alpha-codex")
      .evaluate((el) => el.getBoundingClientRect().height);
    expect(cliRowHeight).toBeGreaterThanOrEqual(40);
    await page.keyboard.press("Escape");

    expect(pageErrors).toEqual([]);
  }, 60_000);
});
