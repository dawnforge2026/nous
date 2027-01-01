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

describe("@nous/web real-browser Playwright E2E: Composer Declutter, Split Busy Button & Narrow Layout Hardening", () => {
  it("prevents toolbar overlap across 1280/860/560px during running turns, unifies `/` menu with /plan, moves voice right, and switches Queue/Steer via split button", async (ctx) => {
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

    const tmpWorkDir = mkdtempSync(join(tmpdir(), "nous-composer-layout-e2e-"));
    cleanupCallbacks.push(() => rmSync(tmpWorkDir, { recursive: true, force: true }));

    const hub = new hubMod.HubServer({
      host: "127.0.0.1",
      port: 0,
      dbPath: ":memory:",
      artifactDir: join(tmpWorkDir, "artifacts"),
      knowledgeDir: join(tmpWorkDir, "knowledge"),
      apiToken: "playwright-composer-token",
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

    const receivedModes: string[] = [];
    const receivedSteers: string[] = [];
    let activeRun: { sessionId: string; runId: string; generation: number } | null = null;
    let seqCounter = 0;

    // Deliberately omit `plan` from availableCommands while advertising `plan` in availableModes
    // to verify `/plan` is ALWAYS guaranteed in the unified `/` slash menu when `hasPlanMode` is true.
    const capabilitiesSnapshot = {
      provider: "codex-acp",
      source: "live",
      availableCommands: [
        {
          name: "compact",
          description: "Compact conversation in-place",
          tier: "workflow",
          action: "immediate",
          semanticTags: ["compact"],
        },
        {
          name: "review",
          description: "Review current working tree",
          tier: "workflow",
          action: "prompt_prefix",
          semanticTags: ["review"],
        },
      ],
      availableModes: [
        { id: "default", name: "Default", semantic: "default", requiresWritePermission: false },
        {
          id: "plan",
          name: "Plan",
          description: "Read-only planning mode",
          semantic: "plan",
          requiresWritePermission: false,
        },
      ],
      currentModeId: "default",
      extraConfigOptions: [],
      availableEfforts: ["low", "medium", "high", "xhigh"],
      supportsEffort: true,
      supportsCompact: true,
      updatedAt: Date.now(),
    };

    const { publicKeyPem, privateKeyPem } = authMod.generateEd25519KeyPair();
    const nodeWs = new WebSocket(hubInfo.wsNodeUrl);
    cleanupCallbacks.push(() => {
      try {
        nodeWs.close();
      } catch {
        // ignore
      }
    });

    const emitSessionEvent = (
      sessionId: string,
      runId: string,
      generation: number,
      event: Record<string, unknown>,
    ) => {
      seqCounter += 1;
      nodeWs.send(
        JSON.stringify({
          jsonrpc: "2.0",
          priority: "normal",
          method: "session.event",
          params: {
            nodeId: "node-e2e-composer",
            sessionId,
            runId,
            generation,
            seq: seqCounter,
            event,
          },
        }),
      );
    };

    const nodeReady = new Promise<void>((resolveReady, rejectReady) => {
      const timer = setTimeout(() => rejectReady(new Error("Mock node registration timed out")), 8_000);
      nodeWs.addEventListener("message", (evt: MessageEvent) => {
        const msg = JSON.parse(String(evt.data)) as {
          id?: string;
          method?: string;
          params?: Record<string, unknown>;
        };
        if (msg.method === "node.challenge" && typeof msg.params?.nonce === "string") {
          const sig = authMod.signChallenge(msg.params.nonce, "node-e2e-composer", privateKeyPem);
          nodeWs.send(
            JSON.stringify({
              jsonrpc: "2.0",
              id: "reg-composer-1",
              priority: "control",
              method: "node.register",
              params: {
                nodeId: "node-e2e-composer",
                name: "E2E Composer Node",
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
        if (msg.id === "reg-composer-1") {
          clearTimeout(timer);
          resolveReady();
          return;
        }
        if (msg.method === "session.set_mode" && msg.id) {
          const modeId = String(msg.params?.modeId ?? "default");
          receivedModes.push(modeId);
          capabilitiesSnapshot.currentModeId = modeId;
          nodeWs.send(
            JSON.stringify({
              jsonrpc: "2.0",
              id: msg.id,
              result: {
                applied: true,
                warm: true,
                currentModeId: modeId,
                snapshot: { ...capabilitiesSnapshot, updatedAt: Date.now() },
              },
            }),
          );
          return;
        }
        if (msg.method === "session.run_turn" && msg.id && msg.params) {
          const sessionId = String(msg.params.sessionId ?? "");
          const runId = String(msg.params.runId ?? "");
          const generation = Number(msg.params.generation ?? 1);
          activeRun = { sessionId, runId, generation };
          nodeWs.send(
            JSON.stringify({
              jsonrpc: "2.0",
              id: msg.id,
              result: { accepted: true, runId },
            }),
          );
          setTimeout(() => {
            emitSessionEvent(sessionId, runId, generation, {
              type: "text_delta",
              delta: "Working on long-running task...",
            });
          }, 30);
          return;
        }
        if (msg.method === "session.steer" && msg.id && msg.params) {
          const text = String(msg.params.text ?? msg.params.prompt ?? msg.params.userPrompt ?? "");
          const strategy = String(msg.params.strategy ?? "auto");
          receivedSteers.push(`${strategy}:${text}`);
          nodeWs.send(
            JSON.stringify({
              jsonrpc: "2.0",
              id: msg.id,
              result: {
                delivered: true,
                mode: strategy === "interrupt" ? "cancel_redirect" : "prompt_followup",
              },
            }),
          );
          return;
        }
        if (msg.method === "session.cancel" && msg.id) {
          const run = activeRun;
          activeRun = null;
          nodeWs.send(JSON.stringify({ jsonrpc: "2.0", id: msg.id, result: { ok: true } }));
          if (run) {
            emitSessionEvent(run.sessionId, run.runId, run.generation, {
              type: "turn_cancelled",
              reason: "user_cancelled",
            });
          }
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
    await nodeReady;

    const bot = hub.orchestrator.createBot({
      name: "Layout Test Bot",
      defaultNodeId: "node-e2e-composer",
      defaultProvider: "codex-acp",
      defaultModel: "gpt-5.4-codex-long-preview",
      defaultEffort: "medium",
      permissionPolicy: "L1",
      homeDir: tmpWorkDir,
    });
    const session = hub.orchestrator.createSession({
      botId: bot.id,
      branchName: "feat/composer-layout-check",
    });
    hub.coreDb.db
      .prepare(`UPDATE sessions SET native_session_ref = ? WHERE id = ?`)
      .run("native_ref_composer_e2e", session.id);

    const context = await browser.newContext({ viewport: { width: 1280, height: 860 } });
    cleanupCallbacks.push(() => context.close());
    const page = await context.newPage();

    await page.addInitScript(
      ({ hubUrl, token }) => {
        const g = globalThis as unknown as {
          localStorage: { setItem: (k: string, v: string) => void };
          sessionStorage: { setItem: (k: string, v: string) => void };
          SpeechRecognition?: unknown;
          webkitSpeechRecognition?: unknown;
        };
        g.localStorage.setItem("nous_hub_base_url", hubUrl);
        g.sessionStorage.setItem("nous_hub_api_token", token);

        // Deterministic SpeechRecognition stub for verifying voice dictation UX
        class MockSpeechRecognition {
          lang = "zh-CN";
          continuous = false;
          interimResults = false;
          onstart: (() => void) | null = null;
          onend: (() => void) | null = null;
          onerror: ((ev: { error: string }) => void) | null = null;
          onresult: ((ev: unknown) => void) | null = null;
          private active = false;
          start() {
            this.active = true;
            this.onstart?.();
            setTimeout(() => {
              if (!this.active) return;
              this.onresult?.({
                resultIndex: 0,
                results: {
                  length: 1,
                  0: {
                    isFinal: true,
                    length: 1,
                    0: { transcript: "语音听写测试文本" },
                  },
                },
              });
            }, 30);
          }
          stop() {
            this.active = false;
            this.onend?.();
          }
          abort() {
            this.active = false;
            this.onend?.();
          }
        }
        g.SpeechRecognition = MockSpeechRecognition;
        g.webkitSpeechRecognition = MockSpeechRecognition;
      },
      { hubUrl: hubInfo.baseUrl, token: "playwright-composer-token" },
    );

    const pageErrors: string[] = [];
    const consoleErrors: string[] = [];
    page.on("pageerror", (err) => pageErrors.push(err.message));
    page.on("console", (msg) => {
      if (msg.type() === "error") consoleErrors.push(msg.text());
    });

    await page.goto(`${crossOriginWebUrl}/#/session/${encodeURIComponent(session.id)}`, {
      waitUntil: "domcontentloaded",
    });

    const promptInput = page.locator("#turn-prompt-input");
    await promptInput.waitFor({ state: "visible", timeout: 15_000 });

    // Push live native capabilities (with plan in availableModes, intentionally omitted from availableCommands)
    nodeWs.send(
      JSON.stringify({
        jsonrpc: "2.0",
        priority: "normal",
        method: "session.native_meta",
        params: {
          nodeId: "node-e2e-composer",
          sessionId: session.id,
          nativeSessionRef: "native_ref_composer_e2e",
          snapshot: capabilitiesSnapshot,
        },
      }),
    );

    // 1. Verify decluttered bottom toolbar: NO standalone `/` button or divider, NO legacy Plan pill, NO standalone Bookmark button, NO bottom Git branch chip
    await page.getByTestId("composer-attach-btn").waitFor({ state: "visible", timeout: 10_000 });
    await page.evaluate(async () => {
      await document.fonts?.ready;
    });
    expect(await page.getByTestId("composer-slash-btn").count()).toBe(0);
    expect(await page.locator(".nous-composer-toolbar-divider").count()).toBe(0);
    expect(await page.getByTestId("composer-plan-toggle").count()).toBe(0);
    expect(await page.getByTestId("composer-template-button").count()).toBe(0);
    expect(await page.getByTestId("composer-context-chip").count()).toBe(0);

    // 2. Start a long-running turn so `isRunning === true` and verify ZERO overlap across 1280px, 860px, and 560px
    await promptInput.fill("Start long running job");
    await page.locator("#send-turn-btn").click();
    await page.getByTestId("composer-stop-btn").waitFor({ state: "visible", timeout: 10_000 });
    expect(await page.getByTestId("composer-busy-send-split").count()).toBe(0);
    expect(await page.getByTestId("composer-busy-mode-trigger").count()).toBe(0);
    expect(await page.locator("#send-turn-btn").count()).toBe(0);

    // Helper measuring all visible composer toolbar controls + internal model pill geometry
    const measureComposerGeometry = async () =>
      page.evaluate(() => {
        const card = document.querySelector<HTMLElement>('[data-testid="composer-card"]')!;
        const cardRect = card.getBoundingClientRect();
        const toolbar = card.querySelector<HTMLElement>(".nous-composer-toolbar")!;
        const controlSelectors = [
          '[data-testid="composer-attach-btn"]',
          '[data-testid="composer-model-effort-trigger"]',
          '[data-testid="composer-permission-trigger"]',
          '[data-testid="composer-voice-btn"]',
          '[data-testid="composer-stop-btn"]',
          "#send-turn-btn",
        ];
        const controls = controlSelectors
          .map((sel) => {
            const el = toolbar.querySelector<HTMLElement>(sel);
            if (!el) return null;
            const r = el.getBoundingClientRect();
            if (r.width === 0 || r.height === 0) return null;
            return {
              sel,
              left: r.left,
              right: r.right,
              top: r.top,
              bottom: r.bottom,
              width: r.width,
              height: r.height,
            };
          })
          .filter((x): x is NonNullable<typeof x> => Boolean(x));

        const sorted = [...controls].sort((a, b) => a.left - b.left);
        const overlaps: Array<{ a: string; b: string; overlapPx: number }> = [];
        for (let i = 0; i < sorted.length - 1; i++) {
          const a = sorted[i]!;
          const b = sorted[i + 1]!;
          const overlapPx = a.right - b.left;
          if (overlapPx > 0.5) {
            overlaps.push({ a: a.sel, b: b.sel, overlapPx });
          }
        }

        const outOfCard = controls
          .filter(
            (c) =>
              c.left < cardRect.left - 0.5 ||
              c.right > cardRect.right + 0.5 ||
              c.top < cardRect.top - 0.5 ||
              c.bottom > cardRect.bottom + 0.5,
          )
          .map((c) => c.sel);

        const modelPill = toolbar.querySelector<HTMLElement>('[data-testid="composer-model-effort-trigger"]')!;
        const pillRect = modelPill.getBoundingClientRect();
        const pillStyle = window.getComputedStyle(modelPill);
        const modelLabel = modelPill.querySelector<HTMLElement>(".nous-composer-model-label")!;
        const modelLabelRect = modelLabel.getBoundingClientRect();
        const effortLabel = modelPill.querySelector<HTMLElement>(".nous-composer-effort-label");
        const effortVisible = Boolean(
          effortLabel && window.getComputedStyle(effortLabel).display !== "none" && effortLabel.getBoundingClientRect().width > 0,
        );
        const visibleSeps = Array.from(modelPill.querySelectorAll<HTMLElement>(".nous-composer-pill-sep")).filter(
          (s) => window.getComputedStyle(s).display !== "none" && s.getBoundingClientRect().width > 0,
        );
        const pillChildren = Array.from(modelPill.children)
          .map((c) => c as HTMLElement)
          .filter((el) => window.getComputedStyle(el).display !== "none")
          .map((el) => {
            const r = el.getBoundingClientRect();
            return { cls: el.className, left: r.left, right: r.right, width: r.width };
          });
        const pillBleeds = pillChildren.filter(
          (c) => c.left < pillRect.left - 0.5 || c.right > pillRect.right + 0.5,
        );

        const voiceEl = toolbar.querySelector<HTMLElement>('[data-testid="composer-voice-btn"]')!;
        const permEl = toolbar.querySelector<HTMLElement>('[data-testid="composer-permission-trigger"]')!;
        const primaryEl =
          toolbar.querySelector<HTMLElement>('[data-testid="composer-stop-btn"]') ??
          toolbar.querySelector<HTMLElement>("#send-turn-btn")!;
        const voiceInActions = Boolean(
          toolbar.querySelector('.nous-composer-actions [data-testid="composer-voice-btn"]'),
        );

        return {
          overlaps,
          outOfCard,
          pillOverflow: pillStyle.overflow,
          pillJustify: pillStyle.justifyContent,
          modelLabelWidth: modelLabelRect.width,
          effortVisible,
          visibleSepCount: visibleSeps.length,
          pillBleeds,
          voiceInActions,
          voiceRightOfPerm: voiceEl.getBoundingClientRect().left > permEl.getBoundingClientRect().right,
          voiceLeftOfStop: voiceEl.getBoundingClientRect().right <= primaryEl.getBoundingClientRect().left + 0.5,
          toolbarText: toolbar.textContent ?? "",
        };
      });

    for (const width of [1280, 860, 560]) {
      await page.setViewportSize({ width, height: 860 });
      await page.waitForFunction((expectedW: number) => window.innerWidth === expectedW, width, {
        timeout: 5_000,
      });
      await page.evaluate(async () => {
        await document.fonts?.ready;
        await new Promise<void>((r) =>
          requestAnimationFrame(() => requestAnimationFrame(() => r())),
        );
      });
      // Poll until container queries & flex geometry finish settling on slower macOS runners
      await expect
        .poll(
          async () => {
            const g = await measureComposerGeometry();
            const expectedEffort = width > 560;
            const expectedSep = width > 560 ? 1 : 0;
            return (
              g.overlaps.length === 0 &&
              g.outOfCard.length === 0 &&
              g.pillBleeds.length === 0 &&
              g.effortVisible === expectedEffort &&
              g.visibleSepCount === expectedSep &&
              g.modelLabelWidth >= 36
            );
          },
          { timeout: 5_000, interval: 50 },
        )
        .toBe(true);
      const geo = await measureComposerGeometry();
      expect(geo.overlaps, `overlap at ${width}px`).toEqual([]);
      expect(geo.outOfCard, `out-of-card at ${width}px`).toEqual([]);
      expect(geo.pillOverflow).toBe("hidden");
      expect(geo.pillJustify).not.toBe("center");
      expect(["flex-start", "start", "flow-start"]).toContain(geo.pillJustify);
      expect(geo.pillBleeds, `pill bleed at ${width}px`).toEqual([]);
      expect(geo.modelLabelWidth, `model label visible at ${width}px`).toBeGreaterThanOrEqual(36);
      expect(geo.voiceInActions).toBe(true);
      expect(geo.voiceRightOfPerm).toBe(true);
      expect(geo.voiceLeftOfStop).toBe(true);
      // Narrow Split View (560px) hides effort + its separator so model label keeps comfortable width
      if (width <= 560) {
        expect(geo.effortVisible).toBe(false);
        expect(geo.visibleSepCount).toBe(0);
      } else {
        expect(geo.effortVisible).toBe(true);
        expect(geo.visibleSepCount).toBe(1);
      }
      // Single round icon button never prints redundant text labels
      expect(geo.toolbarText).not.toContain("排队发送");
    }

    // Return to desktop width for interactive checks
    await page.setViewportSize({ width: 1280, height: 860 });
    await page.waitForFunction(() => window.innerWidth === 1280, undefined, { timeout: 5_000 });
    await page.evaluate(
      () =>
        new Promise<void>((r) =>
          requestAnimationFrame(() => requestAnimationFrame(() => r())),
        ),
    );

    // 3. Simplified busy-send UX: typing flips round Stop -> round icon-only Send; Enter queues;
    //    Up-arrow recalls queued item; Ctrl/Cmd+Enter steers now; Esc stops running turn.
    expect(await page.getByTestId("composer-busy-mode-toggle").count()).toBe(0);
    expect(await page.getByTestId("composer-busy-mode-trigger").count()).toBe(0);

    await promptInput.fill("Queued follow-up task");
    await page.locator("#send-turn-btn").waitFor({ state: "visible", timeout: 5_000 });
    expect(await page.getByTestId("composer-stop-btn").count()).toBe(0);
    expect((await page.locator("#send-turn-btn").textContent())?.trim()).toBe("");
    await page.locator("#send-turn-btn").click();
    await page.getByTestId("queued-turns-tray").waitFor({ state: "visible", timeout: 8_000 });
    expect((await page.getByTestId("queued-turns-tray").textContent()) ?? "").toContain("Queued follow-up task");
    // Input cleared -> round button immediately flips back to Stop
    await page.getByTestId("composer-stop-btn").waitFor({ state: "visible", timeout: 5_000 });

    // Empty-composer ArrowUp pulls the queued item back into the textarea
    await promptInput.click();
    await promptInput.press("ArrowUp");
    await expect.poll(() => promptInput.inputValue(), { timeout: 5_000 }).toBe("Queued follow-up task");
    await page.getByTestId("queued-turns-tray").waitFor({ state: "hidden", timeout: 5_000 });

    // Re-queue 3 items to verify compact count badge (>2) + remove button
    await promptInput.press("Enter");
    await expect.poll(() => promptInput.inputValue(), { timeout: 5_000 }).toBe("");
    await page.getByTestId("queued-turns-tray").waitFor({ state: "visible", timeout: 5_000 });
    await expect
      .poll(() => page.locator('[data-testid^="queued-turn-item-"]').count(), { timeout: 5_000 })
      .toBe(1);
    await promptInput.fill("Second queued task");
    await promptInput.press("Enter");
    await expect.poll(() => promptInput.inputValue(), { timeout: 5_000 }).toBe("");
    await expect
      .poll(() => page.locator('[data-testid^="queued-turn-item-"]').count(), { timeout: 5_000 })
      .toBe(2);
    await promptInput.fill("Third queued task");
    await promptInput.press("Enter");
    await expect.poll(() => promptInput.inputValue(), { timeout: 5_000 }).toBe("");
    await page.getByTestId("queued-turns-count-badge").waitFor({ state: "visible", timeout: 5_000 });
    expect((await page.getByTestId("queued-turns-count-badge").textContent()) ?? "").toContain("3");
    await page.locator('[data-testid^="queued-turn-delete-"]').last().click();
    await page.getByTestId("queued-turns-count-badge").waitFor({ state: "hidden", timeout: 5_000 });

    // Alternate shortcut (Ctrl+Enter) triggers immediate steer while running
    await promptInput.fill("Live steer instruction");
    await promptInput.press("Control+Enter");
    await expect
      .poll(() => receivedSteers.some((s) => s.includes("interrupt:Live steer instruction")), {
        timeout: 8_000,
      })
      .toBe(true);
    await page.getByTestId("turn-steer-pill").first().waitFor({ state: "visible", timeout: 5_000 });

    // Pressing Escape in empty composer stops the active turn cleanly
    await promptInput.click();
    await promptInput.press("Escape");
    await page.getByTestId("composer-stop-btn").waitFor({ state: "hidden", timeout: 8_000 });

    // 4. Direct 1-click `+` file chooser (NO intermediate dropdown menu) + typing `/` opens unified picker directly
    const [fileChooser] = await Promise.all([
      page.waitForEvent("filechooser", { timeout: 5_000 }),
      page.getByTestId("composer-attach-btn").click(),
    ]);
    expect(fileChooser.isMultiple()).toBe(true);
    expect(await page.getByTestId("composer-plus-menu").count()).toBe(0);

    // Typing `/` in textarea opens unified picker directly: shows synthesized `/plan`, native commands, Nous shortcuts, templates (+ manager)
    await promptInput.fill("/");
    const picker = page.getByTestId("prompt-template-picker");
    await picker.waitFor({ state: "visible", timeout: 5_000 });
    expect(await picker.getAttribute("data-picker-mode")).toBe("slash");
    await page.getByTestId("slash-section-native").waitFor({ state: "visible" });
    await page.getByTestId("slash-section-nous").waitFor({ state: "visible" });
    await page.getByTestId("slash-section-templates").waitFor({ state: "visible" });
    await page.getByTestId("open-template-manager-btn").waitFor({ state: "visible" });
    await page.getByTestId("native-slash-option-compact").waitFor({ state: "visible" });

    // Selecting `/plan` toggles Plan mode ON and renders top banner with 1-click exit
    const planOption = page.getByTestId("native-slash-option-plan");
    await planOption.waitFor({ state: "visible" });
    expect(await planOption.getAttribute("data-active")).toBe("false");
    await planOption.click();
    const planBanner = page.getByTestId("composer-plan-mode-banner");
    await planBanner.waitFor({ state: "visible", timeout: 8_000 });
    expect(receivedModes).toContain("plan");

    // Re-open via typing `/` -> `/plan` displays active state & `已开启` badge
    await promptInput.fill("/");
    await planOption.waitFor({ state: "visible", timeout: 5_000 });
    expect(await planOption.getAttribute("data-active")).toBe("true");
    expect((await planOption.textContent()) ?? "").toContain("已开启");
    await page.keyboard.press("Escape");
    await promptInput.fill("");

    // 1-click exit from banner works
    await page.getByTestId("composer-exit-plan-btn").click();
    await planBanner.waitFor({ state: "hidden", timeout: 8_000 });

    // `Shift+Tab` continues toggling Plan mode ON & OFF
    await promptInput.click();
    await promptInput.press("Shift+Tab");
    await planBanner.waitFor({ state: "visible", timeout: 8_000 });
    await promptInput.press("Shift+Tab");
    await planBanner.waitFor({ state: "hidden", timeout: 8_000 });

    // Mid-draft typing `/` after whitespace also opens template picker cleanly
    await promptInput.fill("请帮我执行 /");
    await picker.waitFor({ state: "visible", timeout: 5_000 });
    expect(await picker.getAttribute("data-picker-mode")).toBe("slash");
    await page.getByTestId("slash-section-templates").waitFor({ state: "visible" });
    await page.keyboard.press("Escape");
    await promptInput.fill("");

    // 5. Voice button in right action group functions properly (inserts transcript without auto-sending)
    const voiceBtn = page.getByTestId("composer-voice-btn");
    await voiceBtn.click();
    await page.getByTestId("composer-voice-interim-pill").waitFor({ state: "visible", timeout: 5_000 });
    await page.waitForFunction(
      () => (document.querySelector<HTMLTextAreaElement>("#turn-prompt-input")?.value ?? "").includes("语音听写测试文本"),
      undefined,
      { timeout: 5_000 },
    );
    await voiceBtn.click();
    await page.getByTestId("composer-voice-interim-pill").waitFor({ state: "hidden", timeout: 5_000 });

    expect(pageErrors).toEqual([]);
    expect(consoleErrors).toEqual([]);

    // 6. Simulated Desktop Tauri shell renders cleanly at desktop & narrow widths with zero console errors
    const tauriContext = await browser.newContext({ viewport: { width: 560, height: 860 } });
    cleanupCallbacks.push(() => tauriContext.close());
    const tauriPage = await tauriContext.newPage();
    await tauriPage.addInitScript(
      ({ hubUrl, token }) => {
        const g = globalThis as unknown as Record<string, unknown>;
        (g.localStorage as { setItem: (k: string, v: string) => void }).setItem("nous_hub_base_url", hubUrl);
        (g.sessionStorage as { setItem: (k: string, v: string) => void }).setItem("nous_hub_api_token", token);
        g.__TAURI_INTERNALS__ = {
          invoke: async () => null,
          transformCallback: () => 0,
        };
      },
      { hubUrl: hubInfo.baseUrl, token: "playwright-composer-token" },
    );
    const tauriPageErrors: string[] = [];
    const tauriConsoleErrors: string[] = [];
    tauriPage.on("pageerror", (err) => tauriPageErrors.push(err.message));
    tauriPage.on("console", (msg) => {
      if (msg.type() === "error") tauriConsoleErrors.push(msg.text());
    });

    await tauriPage.goto(`${crossOriginWebUrl}/#/session/${encodeURIComponent(session.id)}`, {
      waitUntil: "domcontentloaded",
    });
    await tauriPage.locator("#turn-prompt-input").waitFor({ state: "visible", timeout: 15_000 });
    await tauriPage.getByTestId("composer-attach-btn").waitFor({ state: "visible", timeout: 10_000 });
    expect(await tauriPage.getByTestId("composer-slash-btn").count()).toBe(0);
    expect(await tauriPage.getByTestId("composer-plan-toggle").count()).toBe(0);
    expect(await tauriPage.getByTestId("composer-context-chip").count()).toBe(0);
    expect(
      await tauriPage.evaluate(() =>
        Boolean(document.querySelector('.nous-composer-actions [data-testid="composer-voice-btn"]')),
      ),
    ).toBe(true);
    expect(tauriPageErrors).toEqual([]);
    expect(tauriConsoleErrors).toEqual([]);
  }, 60_000);
});
