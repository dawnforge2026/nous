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

describe("@nous/web real-browser Playwright E2E: ACP Native Slash Picker, Pure Plan Toggle, Fallback->Live & /compact", () => {
  it("exercises cold fallback catalogs (Codex & Claude), live WS upgrade, pure Plan toggle + Shift+Tab (zero permission-mode clutter), `[ ⚡ /goal ]` chip, Extra ConfigOptions, and `/compact` water-level update against live Hub", async (ctx) => {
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

    // Serve built apps/web/dist on a distinct cross-origin port (`http://localhost:<webPort>`)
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

    const tmpWorkDir = mkdtempSync(join(tmpdir(), "nous-pr2-e2e-"));
    cleanupCallbacks.push(() => rmSync(tmpWorkDir, { recursive: true, force: true }));

    const hub = new hubMod.HubServer({
      host: "127.0.0.1",
      port: 0,
      dbPath: ":memory:",
      artifactDir: join(tmpWorkDir, "artifacts"),
      knowledgeDir: join(tmpWorkDir, "knowledge"),
      apiToken: "playwright-native-token",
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

    const receivedPrompts: string[] = [];
    const receivedModes: string[] = [];
    const receivedConfigOptions: Array<{ configId: string; value: string }> = [];

    const capabilitiesSnapshot = {
      provider: "claude-acp",
      source: "live",
      availableCommands: [
        {
          name: "plan",
          description: "Toggle Plan mode",
          tier: "workflow",
          action: "mode_toggle",
          semanticTags: ["plan"],
          targetModeId: "plan",
        },
        {
          name: "compact",
          description: "Compact conversation in-place",
          tier: "workflow",
          action: "immediate",
          semanticTags: ["compact"],
        },
        {
          name: "goal",
          description: "Run an autonomous goal",
          inputHint: "<objective>",
          tier: "workflow",
          action: "prompt_prefix",
          semanticTags: ["goal"],
        },
        {
          name: "code-review",
          description: "Review branch changes",
          inputHint: "<branch>",
          tier: "workflow",
          action: "prompt_prefix",
          semanticTags: ["review"],
        },
        {
          name: "status",
          description: "Show account quota",
          tier: "info",
          action: "immediate",
          semanticTags: ["quota"],
        },
        {
          name: "custom-deploy",
          description: "Custom deploy skill (user)",
          tier: "skill",
          action: "prompt_prefix",
          semanticTags: ["skill"],
        },
        {
          name: "logout",
          description: "Sign out CLI",
          tier: "blocked",
          action: "blocked",
          semanticTags: ["blocked"],
        },
      ],
      availableModes: [
        { id: "default", name: "Default", semantic: "default", requiresWritePermission: false },
        {
          id: "plan",
          name: "Plan",
          description: "Read-only architecture mode",
          semantic: "plan",
          requiresWritePermission: false,
        },
        {
          id: "acceptEdits",
          name: "Accept Edits",
          description: "Auto-accept file edits",
          semantic: "accept_edits",
          requiresWritePermission: true,
        },
      ],
      currentModeId: "default",
      extraConfigOptions: [
        {
          id: "fast",
          name: "Fast mode",
          description: "Lower latency",
          type: "select",
          currentValue: "off",
          options: [
            { value: "off", name: "Off" },
            { value: "on", name: "On" },
          ],
        },
      ],
      availableEfforts: ["low", "medium", "high", "xhigh", "max"],
      supportsCompact: true,
      updatedAt: Date.now(),
    };

    // Connect mock node via Ed25519 challenge-response handshake (attach listener BEFORE open!)
    const { publicKeyPem, privateKeyPem } = authMod.generateEd25519KeyPair();
    const nodeWs = new WebSocket(hubInfo.wsNodeUrl);
    cleanupCallbacks.push(() => {
      try {
        nodeWs.close();
      } catch {
        // ignore close errors
      }
    });

    let seqCounter = 0;
    const nodeReady = new Promise<void>((resolveReady, rejectReady) => {
      const timer = setTimeout(() => rejectReady(new Error("Mock node registration timed out")), 8_000);
      nodeWs.addEventListener("message", (evt: MessageEvent) => {
        const msg = JSON.parse(String(evt.data)) as {
          id?: string;
          method?: string;
          params?: Record<string, unknown>;
          result?: Record<string, unknown>;
        };
        if (msg.method === "node.challenge" && typeof msg.params?.nonce === "string") {
          const sig = authMod.signChallenge(msg.params.nonce, "node-e2e-native", privateKeyPem);
          nodeWs.send(
            JSON.stringify({
              jsonrpc: "2.0",
              id: "reg-e2e-1",
              priority: "control",
              method: "node.register",
              params: {
                nodeId: "node-e2e-native",
                name: "E2E Native Node",
                platform: "linux",
                arch: "x64",
                publicKey: publicKeyPem,
                challengeSignature: sig,
                capabilities: {
                  acpProviders: ["claude-acp", "codex-acp"],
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
        if (msg.id === "reg-e2e-1") {
          clearTimeout(timer);
          resolveReady();
          return;
        }
        if (msg.method === "session.set_mode" && msg.id) {
          const modeId = String(msg.params?.modeId ?? "default");
          receivedModes.push(modeId);
          nodeWs.send(
            JSON.stringify({
              jsonrpc: "2.0",
              id: msg.id,
              result: {
                applied: true,
                warm: true,
                currentModeId: modeId,
                snapshot: { ...capabilitiesSnapshot, currentModeId: modeId, updatedAt: Date.now() },
              },
            }),
          );
          return;
        }
        if (msg.method === "session.set_config_option" && msg.id) {
          const configId = String(msg.params?.configId ?? "");
          const value = String(msg.params?.value ?? "");
          receivedConfigOptions.push({ configId, value });
          nodeWs.send(
            JSON.stringify({
              jsonrpc: "2.0",
              id: msg.id,
              result: {
                applied: true,
                warm: true,
                configId,
                value,
                snapshot: {
                  ...capabilitiesSnapshot,
                  extraConfigOptions: capabilitiesSnapshot.extraConfigOptions.map((o) =>
                    o.id === configId ? { ...o, currentValue: value } : o,
                  ),
                  updatedAt: Date.now(),
                },
              },
            }),
          );
          return;
        }
        if (msg.method === "session.run_turn" && msg.id && msg.params) {
          const params = msg.params;
          const prompt = String(params.userPrompt ?? "");
          const sessionId = String(params.sessionId ?? "");
          const runId = String(params.runId ?? "");
          const generation = Number(params.generation ?? 1);
          receivedPrompts.push(prompt);
          nodeWs.send(
            JSON.stringify({
              jsonrpc: "2.0",
              id: msg.id,
              result: { accepted: true, runId },
            }),
          );

          const emitEvent = (event: Record<string, unknown>) => {
            seqCounter += 1;
            nodeWs.send(
              JSON.stringify({
                jsonrpc: "2.0",
                priority: "normal",
                method: "session.event",
                params: {
                  sessionId,
                  runId,
                  generation,
                  seq: seqCounter,
                  event,
                },
              }),
            );
          };

          if (prompt === "/compact") {
            setTimeout(() => {
              emitEvent({
                type: "acp_extension",
                kind: "compaction_update",
                method: "compaction_update",
                status: "in_progress",
                compactionId: "cmp_e2e_1",
                tokensBefore: 150_000,
                timestamp: Date.now(),
              });
            }, 30);
            setTimeout(() => {
              emitEvent({
                type: "acp_extension",
                kind: "compaction_update",
                method: "compaction_update",
                status: "completed",
                compactionId: "cmp_e2e_1",
                tokensBefore: 150_000,
                tokensAfter: 40_000,
                summary: "Compacted in-place",
                timestamp: Date.now(),
              });
              emitEvent({
                type: "done",
                finalText: "Context compacted cleanly from 150K to 40K tokens.",
              });
            }, 130);
          } else {
            setTimeout(() => {
              emitEvent({
                type: "done",
                finalText: `Ack: ${prompt}`,
              });
            }, 60);
          }
          return;
        }
        if (msg.id) {
          nodeWs.send(JSON.stringify({ jsonrpc: "2.0", id: msg.id, result: { ok: true } }));
        }
      });
    });

    await nodeReady;

    const bot = hub.orchestrator.createBot({
      name: "Native Bot",
      defaultNodeId: "node-e2e-native",
      defaultProvider: "claude-acp",
      defaultModel: "claude-sonnet-4-6",
      defaultEffort: "high",
      permissionPolicy: "L1",
      homeDir: tmpWorkDir,
    });
    const codexBot = hub.orchestrator.createBot({
      name: "Codex Bot",
      defaultNodeId: "node-e2e-native",
      defaultProvider: "codex-acp",
      defaultModel: "gpt-5.4",
      defaultEffort: "medium",
      permissionPolicy: "L1",
      homeDir: tmpWorkDir,
    });
    const session = hub.orchestrator.createSession({ botId: bot.id });
    const codexSession = hub.orchestrator.createSession({ botId: codexBot.id });
    // Seed initial context tokens (150k / 200k = 75%) & nativeSessionRef so mode/config RPCs run live
    hub.coreDb.db
      .prepare(
        `UPDATE sessions
         SET native_session_ref = ?, context_window_tokens = ?, last_turn_context_tokens = ?, peak_context_tokens = ?
         WHERE id = ?`,
      )
      .run("native_ref_e2e", 200_000, 150_000, 150_000, session.id);

    const context = await browser.newContext({ viewport: { width: 1280, height: 860 } });
    cleanupCallbacks.push(() => context.close());
    const page = await context.newPage();

    await page.addInitScript(
      ({ hubUrl, token }) => {
        const g = globalThis as unknown as {
          localStorage: { setItem: (k: string, v: string) => void };
          sessionStorage: { setItem: (k: string, v: string) => void };
        };
        g.localStorage.setItem("nous_hub_base_url", hubUrl);
        g.sessionStorage.setItem("nous_hub_api_token", token);
      },
      { hubUrl: hubInfo.baseUrl, token: "playwright-native-token" },
    );

    const pageErrors: string[] = [];
    page.on("pageerror", (err) => pageErrors.push(err.message));

    // 0a. Cold Codex session BEFORE any live probe -> static fallback catalog works immediately with `基线` badge
    await page.goto(`${crossOriginWebUrl}/#/session/${encodeURIComponent(codexSession.id)}`, {
      waitUntil: "domcontentloaded",
    });
    const codexPrompt = page.locator("#turn-prompt-input");
    await codexPrompt.waitFor({ state: "visible", timeout: 15_000 });
    await page.getByTestId("composer-attach-btn").waitFor({ state: "visible", timeout: 10_000 });
    expect(await page.getByTestId("composer-slash-btn").count()).toBe(0);
    expect(await page.getByTestId("composer-plan-toggle").count()).toBe(0);
    await codexPrompt.click();
    await codexPrompt.fill("/");
    await page.getByTestId("slash-section-native").waitFor({ state: "visible", timeout: 5_000 });
    expect((await page.getByTestId("slash-picker-provider-badge").textContent())?.trim()).toBe("Codex");
    await page.getByTestId("slash-picker-fallback-badge").waitFor({ state: "visible" });
    await page.getByTestId("native-slash-option-plan").waitFor({ state: "visible" });
    await page.getByTestId("native-slash-option-review").waitFor({ state: "visible" });
    await page.getByTestId("native-slash-option-review-branch").waitFor({ state: "visible" });
    await page.getByTestId("native-slash-option-status").waitFor({ state: "visible" });

    // 0b. Cold Claude session BEFORE live WS snapshot -> fallback renders `/plan`, `/batch`, `/loop`, `Fast`/`Ultracode` + `基线`
    await page.goto(`${crossOriginWebUrl}/#/session/${encodeURIComponent(session.id)}`, {
      waitUntil: "domcontentloaded",
    });

    const promptInput = page.locator("#turn-prompt-input");
    await promptInput.waitFor({ state: "visible", timeout: 15_000 });

    // Always-on bottom Plan pill, standalone `/` button & permission-shadowed CLI modes NEVER clutter bottom toolbar
    await page.getByTestId("composer-attach-btn").waitFor({ state: "visible", timeout: 10_000 });
    expect(await page.getByTestId("composer-slash-btn").count()).toBe(0);
    expect(await page.getByTestId("composer-plan-toggle").count()).toBe(0);
    expect(await page.getByTestId("composer-mode-trigger").count()).toBe(0);

    await promptInput.click();
    await promptInput.fill("/");
    const picker = page.getByTestId("prompt-template-picker");
    await picker.waitFor({ state: "visible", timeout: 5_000 });
    await page.getByTestId("slash-section-native").waitFor({ state: "visible" });
    expect((await page.getByTestId("slash-picker-provider-badge").textContent())?.trim()).toBe("Claude");
    await page.getByTestId("slash-picker-fallback-badge").waitFor({ state: "visible" });
    await page.getByTestId("native-slash-option-batch").waitFor({ state: "visible" });
    await page.getByTestId("native-slash-option-loop").waitFor({ state: "visible" });

    // Verify cold Claude fallback also exposes Fast & Ultracode inside Model·Effort popover
    await page.keyboard.press("Escape");
    await promptInput.fill("");
    await page.getByTestId("composer-model-effort-trigger").click();
    await page.getByTestId("composer-extra-config-row-fast").waitFor({ state: "visible" });
    await page.getByTestId("composer-extra-config-row-ultracode").waitFor({ state: "visible" });
    await page.keyboard.press("Escape");

    // 1. Live WS `session.native_meta` upgrades `source: "fallback"` -> `source: "live"` seamlessly (`基线` badge vanishes!)
    nodeWs.send(
      JSON.stringify({
        jsonrpc: "2.0",
        priority: "normal",
        method: "session.native_meta",
        params: {
          nodeId: "node-e2e-native",
          sessionId: session.id,
          nativeSessionRef: "native_ref_e2e",
          snapshot: capabilitiesSnapshot,
        },
      }),
    );

    // 2. Typing `/` now reflects live snapshot (3 sections, NO `基线` badge, Tier 3 skills & Tier 4 blocked hidden)
    await promptInput.click();
    await promptInput.fill("/");
    await picker.waitFor({ state: "visible", timeout: 5_000 });
    await page.getByTestId("slash-picker-fallback-badge").waitFor({ state: "hidden", timeout: 8_000 });
    await page.getByTestId("slash-section-native").waitFor({ state: "visible" });
    await page.getByTestId("slash-section-nous").waitFor({ state: "visible" });
    expect((await page.getByTestId("slash-picker-provider-badge").textContent())?.trim()).toBe("Claude");
    expect(await page.getByTestId("slash-section-cli-skills").count()).toBe(0);
    expect(await page.getByTestId("native-slash-option-logout").count()).toBe(0);

    // Semantic tag search: `/review` finds `/code-review`
    await promptInput.fill("/review");
    await page.getByTestId("native-slash-option-code-review").waitFor({ state: "visible" });

    // Tier 3 skill search: `/deploy` surfaces `🧩 CLI 技能`
    await promptInput.fill("/deploy");
    await page.getByTestId("slash-section-cli-skills").waitFor({ state: "visible" });
    await page.getByTestId("native-skill-option-custom-deploy").waitFor({ state: "visible" });

    // 3. Selecting `/goal` (`prompt_prefix`) inserts removable `[ ⚡ /goal ]` chip WITHOUT submitting
    await promptInput.fill("/goal");
    await page.getByTestId("native-slash-option-goal").click();
    const chip = page.getByTestId("composer-native-command-chip");
    await chip.waitFor({ state: "visible" });
    expect((await chip.textContent()) ?? "").toContain("/goal");
    expect(receivedPrompts).toEqual([]);

    // Single Backspace at caret 0 removes chip cleanly
    await promptInput.press("Backspace");
    await chip.waitFor({ state: "hidden" });

    // Re-insert `/goal`, type objective, submit -> Hub receives `/goal Ship PR 2 cleanly`
    await promptInput.fill("/goal");
    await page.getByTestId("native-slash-option-goal").click();
    await chip.waitFor({ state: "visible" });
    await promptInput.fill("Ship PR 2 cleanly");
    await page.locator("#send-turn-btn").click();
    await chip.waitFor({ state: "hidden" });
    await page.waitForFunction(
      () => document.body.textContent?.includes("Ack: /goal Ship PR 2 cleanly") ?? false,
      undefined,
      { timeout: 10_000 },
    );
    expect(receivedPrompts).toContain("/goal Ship PR 2 cleanly");

    // 4. Direct 1-click `+` file upload (no dropdown menu) + typing `/` -> `/plan` toggle & `Shift+Tab` cycle `default <-> plan` cleanly
    const [fileChooser] = await Promise.all([
      page.waitForEvent("filechooser", { timeout: 5_000 }),
      page.getByTestId("composer-attach-btn").click(),
    ]);
    expect(fileChooser.isMultiple()).toBe(true);
    expect(await page.getByTestId("composer-plus-menu").count()).toBe(0);

    await promptInput.fill("/");
    const planMenuOption = page.getByTestId("native-slash-option-plan");
    await planMenuOption.waitFor({ state: "visible", timeout: 5_000 });
    expect(await planMenuOption.getAttribute("data-active")).toBe("false");
    await planMenuOption.click();
    const planBanner = page.getByTestId("composer-plan-mode-banner");
    await planBanner.waitFor({ state: "visible", timeout: 10_000 });
    expect(await page.getByTestId("composer-card").getAttribute("data-plan-mode")).toBe("true");
    expect(receivedModes).toContain("plan");

    // Re-opening `/` picker reflects active Plan checkmark/badge (`已开启`)
    await promptInput.fill("/");
    await planMenuOption.waitFor({ state: "visible", timeout: 5_000 });
    expect(await planMenuOption.getAttribute("data-active")).toBe("true");
    expect((await planMenuOption.textContent()) ?? "").toContain("已开启");
    await page.keyboard.press("Escape");
    await promptInput.fill("");

    // `Shift+Tab` cycles Plan -> Default cleanly
    await promptInput.click();
    await promptInput.press("Shift+Tab");
    await planBanner.waitFor({ state: "hidden", timeout: 10_000 });

    // `Shift+Tab` cycles Default -> Plan, and `[退出 Plan]` exits cleanly
    await promptInput.press("Shift+Tab");
    await planBanner.waitFor({ state: "visible", timeout: 10_000 });
    await page.getByTestId("composer-exit-plan-btn").click();
    await planBanner.waitFor({ state: "hidden", timeout: 10_000 });

    // Confirm permission-shadowed modes (Default / Accept Edits / Auto / Bypass) and bottom Plan pill are NEVER shown
    expect(await page.getByTestId("composer-plan-toggle").count()).toBe(0);
    expect(await page.getByTestId("composer-mode-trigger").count()).toBe(0);
    expect(await page.getByTestId("composer-custom-mode-trigger").count()).toBe(0);

    // 5. Extra ConfigOptions (`Fast mode`) inside existing Model · Effort popover + subtle ⚡ badge
    await page.getByTestId("composer-model-effort-trigger").click();
    await page.getByTestId("composer-effort-btn-max").waitFor({ state: "visible" });
    await page.getByTestId("composer-extra-config-section").waitFor({ state: "visible" });
    await page.getByTestId("composer-extra-config-fast-on").click();
    await page.keyboard.press("Escape");
    await page.getByTestId("composer-extra-config-active-badge").waitFor({ state: "visible", timeout: 8_000 });
    expect(receivedConfigOptions).toContainEqual({ configId: "fast", value: "on" });

    // 6. ContextWaterLevelPopover shows `/compact` button & drops water level from 75% -> 20% after compaction
    const waterTrigger = page.getByTestId("context-water-level");
    expect((await waterTrigger.textContent())?.trim()).toBe("75%");
    await waterTrigger.click();
    await page.getByTestId("context-rollover-note").waitFor({ state: "visible" });
    const compactBtn = page.getByTestId("context-compact-btn");
    await compactBtn.waitFor({ state: "visible" });
    await compactBtn.click();

    await page.waitForFunction(
      () => {
        const el = document.querySelector('[data-testid="context-water-level"]');
        return el?.textContent?.trim() === "20%";
      },
      undefined,
      { timeout: 10_000 },
    );
    expect(receivedPrompts).toContain("/compact");
    expect(pageErrors).toEqual([]);
  }, 45_000);
});
