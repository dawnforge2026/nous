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
  start(): Promise<{ baseUrl: string; wsNodeUrl: string }>;
  stop(): Promise<void>;
  eventBus: {
    emitDurable(evt: {
      eventId: string;
      seq: number;
      sessionId: string;
      turnIndex: number;
      generation: number;
      kind: string;
      payload: Record<string, unknown>;
      createdAt: number;
    }): void;
  };
  orchestrator: {
    upsertNode(input: Record<string, unknown>): { id: string };
    createBot(input: Record<string, unknown>): { id: string };
    createSession(input: Record<string, unknown>): { id: string };
    claimManualOneShotCronJob(
      id: string,
      now?: number,
    ): { claimed: boolean; deleted: boolean; job: unknown };
    submitTurn(input: {
      callerId: string;
      requestId: string;
      sessionId: string;
      userPrompt: string;
      cwd: string;
    }): {
      runId: string;
      generation: number;
      turnIndex: number;
    };
    ingestTurnEvent(input: {
      sessionId: string;
      runId: string;
      generation: number;
      event: { type: "done"; finalText: string };
    }): { accepted: boolean };
  };
}

describe("@nous/web real-browser Playwright E2E: Wakeup Banner Live Sync via /api/v1/sync/delta", () => {
  it("renders waiting_wakeup banner and clears it automatically without reload on wakeup fire+completion and on backend cancellation", async (ctx) => {
    const here = dirname(fileURLToPath(import.meta.url));
    const webDistDir = resolve(here, "..", "dist");
    const hubDistEntry = resolve(here, "..", "..", "hub", "dist", "hub-server.js");

    if (!existsSync(join(webDistDir, "index.html"))) {
      throw new Error(
        `Built web bundle missing at ${webDistDir}; run pnpm --filter @nous/web build first`,
      );
    }
    if (!existsSync(hubDistEntry)) {
      throw new Error(
        `Built Hub dist missing at ${hubDistEntry}; run pnpm --filter @nous/hub... build first`,
      );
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

    const tmpWorkDir = mkdtempSync(join(tmpdir(), "nous-wakeup-banner-e2e-"));
    cleanupCallbacks.push(() => rmSync(tmpWorkDir, { recursive: true, force: true }));

    const apiToken = "playwright-wakeup-banner-token";
    const hub = new hubMod.HubServer({
      host: "127.0.0.1",
      port: 0,
      dbPath: ":memory:",
      artifactDir: join(tmpWorkDir, "artifacts"),
      knowledgeDir: join(tmpWorkDir, "knowledge"),
      apiToken,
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

    const node = hub.orchestrator.upsertNode({
      id: "node-pw-wakeup",
      name: "Playwright Wakeup Node",
      platform: "linux",
      arch: "x64",
      publicKey: "pub-pw-wakeup",
      allowedRoots: [tmpWorkDir],
      capabilities: {
        acpProviders: ["codex-acp"],
        herdrCore: false,
        agentBrowser: false,
        osSandbox: "none",
        cow: "none",
      },
      status: "online",
    });
    const bot = hub.orchestrator.createBot({
      name: "wakeup-bot",
      defaultNodeId: node.id,
      defaultProvider: "codex-acp",
      defaultModel: "gpt-5",
      homeDir: tmpWorkDir,
    });
    const session = hub.orchestrator.createSession({
      botId: bot.id,
      nodeId: node.id,
      title: "Wakeup Live Banner Test",
    });

    const apiHeaders = {
      authorization: `Bearer ${apiToken}`,
      "content-type": "application/json",
    };

    // Seed initial active one-shot wakeup (autoDelete: true) before opening page
    const createWakeup1 = await fetch(`${hubInfo.baseUrl}/api/v1/cron`, {
      method: "POST",
      headers: apiHeaders,
      body: JSON.stringify({
        name: "Check PR CI status",
        scheduleMode: "once",
        runAt: Date.now() + 180_000,
        autoDelete: true,
        kind: "turn",
        botId: bot.id,
        sessionId: session.id,
        prompt: "Check CI status on PR",
      }),
    });
    expect(createWakeup1.status).toBe(201);
    const wakeup1 = ((await createWakeup1.json()) as { job: { id: string } }).job;

    const context = await browser.newContext({ viewport: { width: 1280, height: 800 } });
    const page = await context.newPage();
    cleanupCallbacks.push(() => context.close());

    const deltaRequests: Array<{ afterSyncSeq: number; sessionCount: number; derivedState?: string }> = [];
    page.on("response", async (res) => {
      const url = res.url();
      if (!url.includes("/api/v1/sync/delta")) return;
      try {
        const parsedUrl = new URL(url);
        const afterSyncSeq = Number(parsedUrl.searchParams.get("afterSyncSeq"));
        const body = (await res.json()) as {
          upserts?: { sessions?: Array<{ id: string; derivedState?: string }> };
        };
        const matched = body.upserts?.sessions?.find((s) => s.id === session.id);
        deltaRequests.push({
          afterSyncSeq,
          sessionCount: body.upserts?.sessions?.length ?? 0,
          derivedState: matched?.derivedState,
        });
      } catch {
        // ignore non-json
      }
    });

    // Seed storage so Web SPA connects directly to the ephemeral Hub and opens our session
    await page.addInitScript(
      ({ hubBaseUrl, token }) => {
        window.localStorage.setItem("nous_hub_base_url", hubBaseUrl);
        window.sessionStorage.setItem("nous_hub_api_token", token);
      },
      { hubBaseUrl: hubInfo.baseUrl, token: apiToken },
    );

    await page.goto(`${crossOriginWebUrl}/#/session/${encodeURIComponent(session.id)}`, {
      waitUntil: "domcontentloaded",
    });

    // 1. Verify SessionPlanBar wakeup banner renders with data-state="waiting_wakeup"
    const wakeupBanner = page.locator('[data-testid="session-plan-bar"][data-state="waiting_wakeup"]');
    await wakeupBanner.waitFor({ state: "visible", timeout: 15_000 });
    const initialText = await wakeupBanner.textContent();
    expect(initialText).toContain("等待定时唤醒");

    // 2. Simulate one-shot wakeup firing (auto_delete=1), triggering a turn, and completing it
    //    while broadcasting durable WS frames (carrying post-mutation syncSeq!).
    const claimed = hub.orchestrator.claimManualOneShotCronJob(wakeup1.id, Date.now());
    expect(claimed.claimed).toBe(true);
    expect(claimed.deleted).toBe(true);
    hub.eventBus.emitDurable({
      eventId: `evt_cron_${Date.now()}`,
      seq: 0,
      sessionId: session.id,
      turnIndex: 0,
      generation: 1,
      kind: "cron_updated",
      payload: {
        action: "triggered",
        cronJobId: wakeup1.id,
        scheduleMode: "once",
        sessionId: session.id,
      },
      createdAt: Date.now(),
    });
    const turn = hub.orchestrator.submitTurn({
      callerId: "playwright-e2e",
      requestId: "req-pw-wakeup-turn-1",
      sessionId: session.id,
      userPrompt: "[SCHEDULED_WAKEUP] Check CI status on PR",
      cwd: tmpWorkDir,
    });
    const doneRes = hub.orchestrator.ingestTurnEvent({
      sessionId: session.id,
      runId: turn.runId,
      generation: turn.generation,
      event: { type: "done", finalText: "CI passed!" },
    });
    expect(doneRes.accepted).toBe(true);
    hub.eventBus.emitDurable({
      eventId: `evt_done_${Date.now()}`,
      seq: 0,
      sessionId: session.id,
      turnIndex: turn.turnIndex,
      generation: turn.generation,
      kind: "assistant_final",
      payload: { text: "CI passed!" },
      createdAt: Date.now(),
    });

    // Banner MUST disappear automatically WITHOUT reloading the page!
    await wakeupBanner.waitFor({ state: "hidden", timeout: 10_000 });

    // 3. Schedule a second one-shot wakeup via real backend REST API -> banner MUST re-appear live!
    const createWakeup2 = await fetch(`${hubInfo.baseUrl}/api/v1/cron`, {
      method: "POST",
      headers: apiHeaders,
      body: JSON.stringify({
        name: "Second live wakeup",
        scheduleMode: "once",
        runAt: Date.now() + 240_000,
        autoDelete: true,
        kind: "turn",
        botId: bot.id,
        sessionId: session.id,
        prompt: "Check deployment",
      }),
    });
    expect(createWakeup2.status).toBe(201);
    const wakeup2 = ((await createWakeup2.json()) as { job: { id: string } }).job;

    await wakeupBanner.waitFor({ state: "visible", timeout: 10_000 });
    await wakeupBanner.filter({ hasText: "Second live wakeup" }).waitFor({
      state: "visible",
      timeout: 10_000,
    });

    // 4. Cancel the second wakeup via backend REST API -> banner MUST disappear live WITHOUT reload!
    const cancelRes = await fetch(`${hubInfo.baseUrl}/api/v1/cron/${wakeup2.id}/cancel`, {
      method: "POST",
      headers: apiHeaders,
      body: JSON.stringify({ sessionId: session.id, reason: "cancelled in E2E" }),
    });
    expect(cancelRes.status).toBe(200);

    await wakeupBanner.waitFor({ state: "hidden", timeout: 10_000 });

    // Verify /api/v1/sync/delta actually delivered non-empty derivedState transitions (cursor was NEVER poisoned!)
    expect(deltaRequests.some((r) => r.derivedState === "waiting_wakeup")).toBe(true);
    expect(deltaRequests.some((r) => r.derivedState === "idle")).toBe(true);
  }, 45_000);
});
