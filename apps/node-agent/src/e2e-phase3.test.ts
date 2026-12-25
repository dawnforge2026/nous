import { existsSync, mkdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { afterEach, describe, expect, it } from "vitest";
import WebSocket, { WebSocketServer } from "ws";
import { captureCheckpoint, runGit } from "@nous/git-workspace";
import { HubServer } from "@nous/hub";
import { BrowserBridge } from "@nous/node-runtimes";
import { NodeAgent } from "./index.js";

const __dirname = dirname(fileURLToPath(import.meta.url));
const WEB_DIST_DIR = join(__dirname, "..", "..", "web", "dist");

describe("Phase 3 End-to-End: Browser Takeover Real-Ack Proxy + Time Machine + Native Observatory + Web PWA", () => {
  const cleanups: Array<() => Promise<void> | void> = [];

  afterEach(async () => {
    for (const fn of cleanups.splice(0).reverse()) {
      await fn();
    }
  });

  it("proxies browser stream frames with STRICT end-to-end client ack, Chinese insert_text, Git Time Machine rollback, Native Observatory, and PWA static serving", async () => {
    const workRoot = join(tmpdir(), `nous-e2e-p3-${Date.now()}`);
    const repoDir = join(workRoot, "repo");
    const keyDir = join(workRoot, "keys");
    mkdirSync(repoDir, { recursive: true });
    cleanups.push(() =>
      rmSync(workRoot, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 }),
    );

    // 1. Create a real Git repo with 2 Hidden Ref checkpoints to test Turn Diff + Edit-from-here rollback
    const gitEnv = {
      GIT_AUTHOR_NAME: "Test",
      GIT_AUTHOR_EMAIL: "test@nous.local",
      GIT_COMMITTER_NAME: "Test",
      GIT_COMMITTER_EMAIL: "test@nous.local",
    };
    await runGit(repoDir, ["init", "-b", "main"], gitEnv);
    writeFileSync(join(repoDir, "index.ts"), "export const state = 'v0';\n");
    await runGit(repoDir, ["add", "index.ts"], gitEnv);
    await runGit(repoDir, ["commit", "-m", "initial"], gitEnv);

    // 2. Spin up local mock agent-browser stream WS server enforcing REAL ack pacing
    const streamReceived: Array<Record<string, unknown>> = [];
    const streamServer = new WebSocketServer({ host: "127.0.0.1", port: 0 });
    await new Promise<void>((r) => streamServer.once("listening", () => r()));
    const streamPort = (streamServer.address() as { port: number }).port;
    cleanups.push(() => new Promise<void>((r) => streamServer.close(() => r())));

    streamServer.on("connection", (ws) => {
      ws.send(
        JSON.stringify({
          type: "frame",
          seq: 1,
          data: Buffer.from("jpeg-frame-1").toString("base64"),
          metadata: { deviceWidth: 1280, deviceHeight: 633 },
        }),
      );
      ws.on("message", (raw) => {
        const msg = JSON.parse(raw.toString("utf-8")) as Record<string, unknown>;
        streamReceived.push(msg);
        if (msg.type === "ack" && msg.seq === 1) {
          ws.send(
            JSON.stringify({
              type: "frame",
              seq: 2,
              data: Buffer.from("jpeg-frame-2").toString("base64"),
              metadata: { deviceWidth: 1280, deviceHeight: 633 },
            }),
          );
        }
      });
    });

    const cliInvocations: string[][] = [];
    const browserBridge = new BrowserBridge({
      binaryPath: "mock-agent-browser",
      profilesDir: join(workRoot, "profiles"),
      executor: {
        async run(args) {
          cliInvocations.push(args);
          if (args.includes("stream") && args.includes("status")) {
            return { stdout: JSON.stringify({ success: true, data: { enabled: true, port: streamPort } }), stderr: "" };
          }
          if (args.includes("get") && args.includes("url")) {
            return { stdout: "https://sso.corp.test/login", stderr: "" };
          }
          return { stdout: "OK", stderr: "" };
        },
      },
    });

    const hub = new HubServer({
      dbPath: join(workRoot, "hub.sqlite"),
      artifactDir: join(workRoot, "artifacts"),
      knowledgeDir: join(workRoot, "knowledge"),
      webDistDir: existsSync(WEB_DIST_DIR) ? WEB_DIST_DIR : undefined,
      outboxPollMs: 20,
    });
    const hubInfo = await hub.start();
    cleanups.push(() => hub.stop());

    const agent = new NodeAgent({
      nodeId: "node-p3-1",
      hubWsUrl: hubInfo.wsNodeUrl,
      keyDir,
      browserBridge,
    });
    await agent.start();
    cleanups.push(() => agent.stop());

    // Verify PWA static serving if apps/web has been built
    if (existsSync(join(WEB_DIST_DIR, "index.html"))) {
      const htmlRes = await fetch(`${hubInfo.baseUrl}/`);
      expect(htmlRes.status).toBe(200);
      expect(await htmlRes.text()).toContain("Nous");
      const manifestRes = await fetch(`${hubInfo.baseUrl}/manifest.webmanifest`);
      expect(manifestRes.status).toBe(200);
    }

    const authHeaders = { authorization: `Bearer ${hub.apiToken}` };

    // 3. Connect /ws/ui and verify live event delivery (attach listener before open to never miss hello frame)
    const uiEvents: unknown[] = [];
    const uiWs = new WebSocket(`ws://127.0.0.1:${hubInfo.port}/ws/ui`, { headers: authHeaders });
    uiWs.on("message", (raw) => uiEvents.push(JSON.parse(raw.toString("utf-8"))));
    cleanups.push(() => uiWs.close());
    await new Promise<void>((resolve, reject) => {
      uiWs.once("open", () => resolve());
      uiWs.once("error", reject);
    });

    // 4. Browser Tab Lease + SSO Probe via Hub REST -> NodeAgent -> BrowserBridge
    const leaseRes = await (
      await fetch(`${hubInfo.baseUrl}/api/v1/nodes/node-p3-1/browser/lease`, {
        method: "POST",
        headers: { "content-type": "application/json", ...authHeaders },
        body: JSON.stringify({
          profileId: "work-sso",
          sessionId: "sess-ui",
          initialUrl: "https://app.example.com",
        }),
      })
    ).json() as { lease: { leaseId: string; profileId: string } };
    expect(leaseRes.lease.profileId).toBe("work-sso");

    const ssoRes = await (
      await fetch(`${hubInfo.baseUrl}/api/v1/nodes/node-p3-1/browser/sso-probe`, {
        method: "POST",
        headers: { "content-type": "application/json", ...authHeaders },
        body: JSON.stringify({
          profileId: "work-sso",
          checkUrl: "https://app.example.com",
          loginUrlPattern: "/login",
        }),
      })
    ).json() as { health: { status: string } };
    expect(ssoRes.health.status).toBe("expired");

    // 5. Connect Web Client WS -> Hub /ws/browser/node-p3-1/work-sso -> NodeAgent -> Stream Server
    const receivedFrames: Array<{ seq: number; data: string; metadata: { deviceHeight: number } }> = [];
    const browserWs = new WebSocket(
      `ws://127.0.0.1:${hubInfo.port}/ws/browser/node-p3-1/work-sso?maxFps=15`,
      { headers: authHeaders },
    );
    browserWs.on("message", (raw) => {
      const msg = JSON.parse(raw.toString("utf-8")) as {
        type: string;
        seq?: number;
        data?: string;
        metadata?: { deviceHeight: number };
      };
      if (msg.type === "frame" && typeof msg.seq === "number" && msg.data && msg.metadata) {
        receivedFrames.push({ seq: msg.seq, data: msg.data, metadata: msg.metadata });
      }
    });
    cleanups.push(() => browserWs.close());

    await new Promise<void>((resolve, reject) => {
      browserWs.once("open", () => resolve());
      browserWs.once("error", reject);
    });

    // Wait for frame 1 to traverse NodeAgent -> Hub -> Web Client
    const d1 = Date.now() + 5000;
    while (receivedFrames.length < 1 && Date.now() < d1) {
      await new Promise((r) => setTimeout(r, 30));
    }
    expect(receivedFrames).toHaveLength(1);
    expect(receivedFrames[0]?.seq).toBe(1);
    expect(receivedFrames[0]?.metadata.deviceHeight).toBe(633);

    // STRICT CHECK: Neither Hub nor NodeAgent fabricated a fake ack!
    await new Promise((r) => setTimeout(r, 120));
    expect(streamReceived.filter((m) => m.type === "ack")).toHaveLength(0);
    expect(receivedFrames).toHaveLength(1);

    // Now Web <canvas> sends REAL end-to-end ack + Chinese IME insert_text + mouse click!
    browserWs.send(JSON.stringify({ type: "ack", seq: 1 }));
    browserWs.send(
      JSON.stringify({
        type: "input_mouse",
        eventType: "mousePressed",
        x: 320,
        y: 180,
        button: "left",
        clickCount: 1,
      }),
    );
    browserWs.send(JSON.stringify({ type: "insert_text", text: "你好验证码9527" }));

    const d2 = Date.now() + 5000;
    while (receivedFrames.length < 2 && Date.now() < d2) {
      await new Promise((r) => setTimeout(r, 30));
    }
    expect(receivedFrames).toHaveLength(2);
    expect(receivedFrames[1]?.seq).toBe(2);
    expect(streamReceived.some((m) => m.type === "ack" && m.seq === 1)).toBe(true);
    expect(streamReceived.some((m) => m.type === "input_mouse" && m.x === 320)).toBe(true);

    const expectedText = "你好验证码9527";
    const getCharFrames = () =>
      streamReceived.filter(
        (m) => m.type === "input_keyboard" && m.eventType === "char" && typeof m.text === "string",
      );
    const d3 = Date.now() + 3000;
    while (
      getCharFrames()
        .map((m) => String(m.text))
        .join("") !== expectedText &&
      Date.now() < d3
    ) {
      await new Promise((r) => setTimeout(r, 30));
    }
    const charFrames = getCharFrames();
    expect(charFrames.map((m) => String(m.text)).join("")).toBe(expectedText);
    expect(charFrames.every((m) => String(m.text).length <= 2)).toBe(true);
    // Security invariant: sensitive/CJK input MUST NEVER enter subprocess argv
    expect(cliInvocations.some((argv) => argv.some((arg) => arg.includes(expectedText)))).toBe(false);

    // 6. Time Machine: Turn Diff + Edit-from-Here atomic rollback over Hub REST -> NodeAgent
    const bot = hub.orchestrator.createBot({
      name: "p3-bot",
      defaultNodeId: "node-p3-1",
      defaultProvider: "mock",
      defaultModel: "m1",
      homeDir: repoDir,
    });
    const sess = hub.orchestrator.createSession({ botId: bot.id });

    // Submit and complete 2 turns synchronously so turnCount === 2 aligns with checkpoints 1 & 2
    const t1 = hub.orchestrator.submitTurn({
      callerId: "e2e-p3",
      requestId: "p3-turn-1",
      sessionId: sess.id,
      userPrompt: "Turn 1: write valid state",
      cwd: repoDir,
      useSandbox: false,
    });
    hub.orchestrator.ingestTurnEvent({
      sessionId: sess.id,
      runId: t1.runId,
      generation: t1.generation,
      event: { type: "done", finalText: "Turn 1 complete" },
    });
    writeFileSync(join(repoDir, "index.ts"), "export const state = 'turn1';\n");
    const cp1 = await captureCheckpoint({ worktreePath: repoDir, sessionId: sess.id, turnIndex: 1 });

    const t2 = hub.orchestrator.submitTurn({
      callerId: "e2e-p3",
      requestId: "p3-turn-2",
      sessionId: sess.id,
      userPrompt: "Turn 2: introduce regression",
      cwd: repoDir,
      useSandbox: false,
    });
    hub.orchestrator.ingestTurnEvent({
      sessionId: sess.id,
      runId: t2.runId,
      generation: t2.generation,
      event: { type: "done", finalText: "Turn 2 complete" },
    });
    writeFileSync(join(repoDir, "index.ts"), "export const state = 'turn2-broken';\n");
    writeFileSync(join(repoDir, "extra.ts"), "export const extra = 1;\n");
    const cp2 = await captureCheckpoint({ worktreePath: repoDir, sessionId: sess.id, turnIndex: 2 });

    const diffRes = await (
      await fetch(
        `${hubInfo.baseUrl}/api/v1/sessions/${sess.id}/diff?worktreePath=${encodeURIComponent(
          repoDir,
        )}&from=${encodeURIComponent(cp1.refName)}&to=${encodeURIComponent(cp2.refName)}`,
        { headers: authHeaders },
      )
    ).json() as { diff: string };
    expect(diffRes.diff).toContain("-export const state = 'turn1';");
    expect(diffRes.diff).toContain("+export const state = 'turn2-broken';");

    const rbRes = await (
      await fetch(`${hubInfo.baseUrl}/api/v1/sessions/${sess.id}/rollback`, {
        method: "POST",
        headers: { "content-type": "application/json", ...authHeaders },
        body: JSON.stringify({
          targetTurnIndex: 1,
          refName: cp1.refName,
          worktreePath: repoDir,
        }),
      })
    ).json() as { ok: boolean; rollback: { generation: number } };
    expect(rbRes.ok).toBe(true);
    expect(rbRes.rollback.generation).toBeGreaterThan(1);
    expect(readFileSync(join(repoDir, "index.ts"), "utf-8").trim()).toBe("export const state = 'turn1';");
    expect(existsSync(join(repoDir, "extra.ts"))).toBe(false);

    // 7. Native Observatory endpoint reading directly from Hub SQLite + 30d cold compaction
    const obsRes = await (
      await fetch(`${hubInfo.baseUrl}/api/v1/observatory`, { headers: authHeaders })
    ).json() as {
      sessions: { total: number };
      nodes: Array<{ id: string }>;
    };
    expect(obsRes.sessions.total).toBeGreaterThanOrEqual(1);
    expect(obsRes.nodes.some((n) => n.id === "node-p3-1")).toBe(true);

    const compactRes = await (
      await fetch(`${hubInfo.baseUrl}/api/v1/observatory/compact`, {
        method: "POST",
        headers: { "content-type": "application/json", ...authHeaders },
        body: JSON.stringify({ olderThanDays: 30 }),
      })
    ).json() as { compacted: number };
    expect(compactRes.compacted).toBeGreaterThanOrEqual(0);
    expect(uiEvents.length).toBeGreaterThanOrEqual(1);
  }, 25_000);
});
