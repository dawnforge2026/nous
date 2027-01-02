#!/usr/bin/env node
/**
 * Real-Backend Playwright E2E & Visual QA Suite for Unified CollabRoom Web UI
 *
 * Boots an ephemeral Nous Hub serving `apps/web/dist` and drives real Chromium across:
 *   1. 1v1 session inline Swarm card + in-place `promote-to-room` popover
 *   2. Unified Creation Modal (`CollabRoom` creation) + flat Sidebar listing + 1v1 <-> Room switching
 *   3. Directed mode `@mention` autocomplete + CJK IME composition guard (`isComposing` / keyCode 229)
 *   4. Goal Blackboard collapse/expand, objective edit, decisions, open questions, Task DAG & dispatch UI
 *   5. Roster pill -> Private Trace Drawer drill-down (zero raw tool spam on main Board)
 *   6. Council mode Blind -> Reveal & Cross-Critique -> Synthesize transitions
 *   7. Light & Dark theme WCAG contrast + 3 viewports (1440x900, 1280x800, 390x844) zero-overflow/overlap
 *   8. High-res real PNG screenshots saved to `--screenshot-dir <dir>` (default: `/tmp/nous-collab-room-screenshots` cleaned unless `--screenshot-dir` is passed)
 */
import { existsSync, mkdirSync, mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { pathToFileURL } from "node:url";
import { chromium } from "playwright-core";
import {
  assert,
  assertEqual,
  assertNoLeakedNousTempEntries,
  discoverChromiumExecutable,
  ensureDir,
  HUB_AUTH_DIST_ENTRY,
  HUB_DIST_ENTRY,
  rmDirWithRetry,
  snapshotNousTempEntries,
  WEB_DIST_DIR,
} from "./helpers.mjs";

const SUITE = "e2e:collab-room";
const HOST_PLATFORM =
  process.platform === "win32" ? "win32" : process.platform === "darwin" ? "darwin" : "linux";

function log(msg) {
  console.log(`[${SUITE}] ${msg}`);
}

function parseCliArgs(argv) {
  let screenshotDir = null;
  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i];
    if (arg === "--screenshot-dir") {
      const next = argv[i + 1];
      if (!next || next.startsWith("--")) {
        throw new Error("--screenshot-dir requires a directory path argument");
      }
      screenshotDir = resolve(next);
      i += 1;
    } else if (arg.startsWith("--screenshot-dir=")) {
      const val = arg.slice("--screenshot-dir=".length).trim();
      if (!val) throw new Error("--screenshot-dir= requires a non-empty path");
      screenshotDir = resolve(val);
    }
  }
  return { screenshotDir };
}

async function connectMockNode({
  wsUrl,
  nodeId,
  allowedRoots,
  generateEd25519KeyPair,
  signChallenge,
}) {
  const keyPair = generateEd25519KeyPair();
  const ws = new WebSocket(wsUrl);

  await new Promise((resolvePromise, rejectPromise) => {
    const timer = setTimeout(
      () => rejectPromise(new Error(`Mock node ${nodeId} handshake timed out`)),
      8_000,
    );
    ws.addEventListener("message", async (event) => {
      const raw =
        typeof event.data === "string" ? event.data : Buffer.from(event.data).toString("utf8");
      const msg = JSON.parse(raw);

      if (msg.method === "node.challenge" && typeof msg.params?.nonce === "string") {
        const sig = signChallenge(msg.params.nonce, nodeId, keyPair.privateKeyPem);
        ws.send(
          JSON.stringify({
            jsonrpc: "2.0",
            id: `reg-${nodeId}`,
            priority: "control",
            method: "node.register",
            params: {
              nodeId,
              name: "Collab E2E Node",
              platform: HOST_PLATFORM,
              arch: process.arch === "arm64" ? "arm64" : "x64",
              publicKey: keyPair.publicKeyPem,
              challengeSignature: sig,
              capabilities: {
                acpProviders: ["codex-acp", "claude"],
                herdrCore: false,
                agentBrowser: false,
                osSandbox: "none",
                cow: "none",
              },
              allowedRoots,
              activeRuns: [],
            },
          }),
        );
        return;
      }

      if (msg.id === `reg-${nodeId}` && msg.result?.ok) {
        clearTimeout(timer);
        resolvePromise();
        return;
      }

      if (msg.id && msg.method) {
        ws.send(
          JSON.stringify({
            jsonrpc: "2.0",
            id: msg.id,
            result: { ok: true },
          }),
        );
      }
    });

    ws.addEventListener("error", (err) => {
      clearTimeout(timer);
      rejectPromise(new Error(`Mock node WebSocket error: ${err?.message ?? "failed"}`));
    });
  });

  return {
    close() {
      try {
        ws.close();
      } catch {
        // ignore
      }
    },
  };
}

function parseRgbString(str) {
  const m = /rgba?\(\s*([\d.]+)\s*,\s*([\d.]+)\s*,\s*([\d.]+)/i.exec(String(str || ""));
  if (!m) return null;
  return [Number(m[1]), Number(m[2]), Number(m[3])];
}

function relativeLuminance([r, g, b]) {
  const toLin = (c) => {
    const s = c / 255;
    return s <= 0.03928 ? s / 12.92 : ((s + 0.055) / 1.055) ** 2.4;
  };
  return 0.2126 * toLin(r) + 0.7152 * toLin(g) + 0.0722 * toLin(b);
}

function contrastRatio(rgbA, rgbB) {
  const l1 = relativeLuminance(rgbA);
  const l2 = relativeLuminance(rgbB);
  const lighter = Math.max(l1, l2);
  const darker = Math.min(l1, l2);
  return (lighter + 0.05) / (darker + 0.05);
}

async function assertViewportGeometryAndContrast(page, label) {
  const metrics = await page.evaluate(() => {
    const doc = document.documentElement;
    const scrollWidth = doc.scrollWidth;
    const innerWidth = window.innerWidth;

    const header = document.querySelector('[data-testid="collab-room-header"]');
    const headerOverlaps = [];
    if (header) {
      const hRect = header.getBoundingClientRect();
      const btns = [...header.querySelectorAll("button")]
        .map((b) => ({
          label: (b.getAttribute("data-testid") || b.textContent || "").trim(),
          rect: b.getBoundingClientRect(),
        }))
        .filter((b) => b.rect.width > 1 && b.rect.height > 1);
      for (let i = 0; i < btns.length; i++) {
        for (let j = i + 1; j < btns.length; j++) {
          const a = btns[i].rect;
          const b = btns[j].rect;
          const ix = Math.max(0, Math.min(a.right, b.right) - Math.max(a.left, b.left));
          const iy = Math.max(0, Math.min(a.bottom, b.bottom) - Math.max(a.top, b.top));
          if (ix > 2 && iy > 2) {
            headerOverlaps.push({ a: btns[i].label, b: btns[j].label, ix, iy });
          }
        }
        if (btns[i].rect.right > hRect.right + 2) {
          headerOverlaps.push({ overflow: btns[i].label, right: btns[i].rect.right, headerRight: hRect.right });
        }
      }
    }

    const stage = document.querySelector('[data-testid="collab-room-stage"]');
    const post = document.querySelector('[data-testid="collab-board-post"]');
    const stageStyle = stage ? getComputedStyle(stage) : getComputedStyle(document.body);
    const postStyle = post ? getComputedStyle(post) : stageStyle;

    return {
      theme: doc.getAttribute("data-theme") || "light",
      scrollWidth,
      innerWidth,
      headerOverlaps,
      stageBg: stageStyle.backgroundColor,
      stageFg: stageStyle.color,
      postBg: postStyle.backgroundColor,
      postFg: postStyle.color,
    };
  });

  assert(
    metrics.scrollWidth <= metrics.innerWidth + 1,
    `[${label}] Horizontal overflow detected: scrollWidth=${metrics.scrollWidth} > innerWidth=${metrics.innerWidth}`,
  );
  assertEqual(
    metrics.headerOverlaps.length,
    0,
    `[${label}] Header overlap/overflow detected: ${JSON.stringify(metrics.headerOverlaps)}`,
  );

  const stageBgRgb = parseRgbString(metrics.stageBg);
  const stageFgRgb = parseRgbString(metrics.stageFg);
  const postBgRgb = parseRgbString(metrics.postBg);
  const postFgRgb = parseRgbString(metrics.postFg);
  if (stageBgRgb && stageFgRgb) {
    const ratio = contrastRatio(stageFgRgb, stageBgRgb);
    assert(
      ratio >= 4.5,
      `[${label}] Stage contrast ratio ${ratio.toFixed(2)} < 4.5 (${metrics.theme})`,
    );
  }
  if (postBgRgb && postFgRgb) {
    const ratio = contrastRatio(postFgRgb, postBgRgb);
    assert(
      ratio >= 4.5,
      `[${label}] Post card contrast ratio ${ratio.toFixed(2)} < 4.5 (${metrics.theme})`,
    );
  }
  log(
    `Geometry & WCAG Contrast OK [${label}] theme=${metrics.theme} scrollWidth=${metrics.scrollWidth}/${metrics.innerWidth}`,
  );
}

async function run() {
  const { screenshotDir } = parseCliArgs(process.argv.slice(2));
  if (screenshotDir) {
    ensureDir(screenshotDir);
  }

  for (const [label, filePath] of [
    ["Compiled HubServer", HUB_DIST_ENTRY],
    ["Compiled Web dist", join(WEB_DIST_DIR, "index.html")],
  ]) {
    if (!existsSync(filePath)) {
      throw new Error(
        `${label} not found at ${filePath}. Build @nous/hub and @nous/web first.`,
      );
    }
  }

  const chromeInfo = discoverChromiumExecutable();
  log(`Using Chromium executable: ${chromeInfo.executablePath} (${chromeInfo.source})`);

  const [{ HubServer }, { generateEd25519KeyPair, signChallenge }] = await Promise.all([
    import(pathToFileURL(HUB_DIST_ENTRY).href),
    import(pathToFileURL(HUB_AUTH_DIST_ENTRY).href),
  ]);

  const tempPrefix = "nous-e2e-collab-";
  const beforeTempEntries = snapshotNousTempEntries(tempPrefix);
  const workDir = mkdtempSync(join(tmpdir(), tempPrefix));
  const repoFixtureDir = join(workDir, "repo-fixture");
  mkdirSync(repoFixtureDir, { recursive: true });
  writeFileSync(join(repoFixtureDir, "README.md"), "# CollabRoom E2E Fixture\n", "utf8");

  const apiToken = "nous-e2e-collab-ephemeral-token-9876543210";
  const hub = new HubServer({
    host: "127.0.0.1",
    port: 0,
    dbPath: join(workDir, "hub.sqlite"),
    artifactDir: join(workDir, "artifacts"),
    knowledgeDir: join(workDir, "knowledge"),
    webDistDir: WEB_DIST_DIR,
    apiToken,
    allowedOrigins: ["nous-app://localhost", "http://tauri.localhost"],
    allowAutoEnroll: true,
    requireNodeEnrollToken: false,
    outboxPollMs: 50,
    cronTickMs: 60_000,
    nodePingIntervalMs: 0,
    uiPingIntervalMs: 0,
    artifactPruneIntervalMs: 0,
    browserLeaseSweepIntervalMs: 0,
    lifecycleResumeDelayMs: 0,
  });

  let mockNode = null;
  let browser = null;

  try {
    const info = await hub.start();
    const hubBaseUrl = `http://127.0.0.1:${info.port}`;
    const authHeaders = {
      authorization: `Bearer ${apiToken}`,
      "content-type": "application/json",
    };
    log(`Ephemeral Hub running at ${hubBaseUrl}`);

    const nodeId = "node-e2e-collab";
    mockNode = await connectMockNode({
      wsUrl: info.wsNodeUrl,
      nodeId,
      allowedRoots: [repoFixtureDir],
      generateEd25519KeyPair,
      signChallenge,
    });

    // Seed 2 Bots, 1 Workstream, 1v1 Session, and 1 Private Lane Session with tool events
    const architectBot = hub.orchestrator.createBot({
      name: "Architect Bot",
      slug: "architect",
      defaultNodeId: nodeId,
      defaultProvider: "codex-acp",
      defaultModel: "gpt-5.4",
      defaultEffort: "high",
      permissionPolicy: "L1",
      homeDir: repoFixtureDir,
    });
    const coderBot = hub.orchestrator.createBot({
      name: "Coder Bot",
      slug: "coder",
      defaultNodeId: nodeId,
      defaultProvider: "claude",
      defaultModel: "claude-sonnet-4-6",
      defaultEffort: "medium",
      permissionPolicy: "L1",
      homeDir: repoFixtureDir,
    });

    const workstream = hub.orchestrator.createWorkstream({
      title: "Unified CollabRoom Launch",
      briefMd: "Deliver unified CollabRoom Web & Desktop UI.",
      coordinatorBotId: architectBot.id,
    });

    const oneOnOneSession = hub.orchestrator.createSession({
      botId: architectBot.id,
      nodeId,
      workstreamId: workstream.id,
      title: "Initial 1v1 Architecture Chat",
    });

    const seededTurn = hub.orchestrator.submitTurn({
      callerId: "owner",
      requestId: "seed-1v1-turn",
      sessionId: oneOnOneSession.id,
      cwd: repoFixtureDir,
      userPrompt: "Let us design the unified CollabRoom protocol and Web UI.",
      permissionLevel: "L1",
    });
    hub.orchestrator.ingestTurnEvent({
      sessionId: oneOnOneSession.id,
      runId: seededTurn.runId,
      generation: seededTurn.generation,
      event: {
        type: "assistant_final",
        finalText: "We can split CollabRoomStage into 3 clean zones: Goal Blackboard, Roster Strip, and Clean Board.",
        stopReason: "end_turn",
        timestamp: Date.now(),
      },
    });

    // Seed a private `room_lane` session with raw tool call/result events for Roster drill-down
    const privateLaneSession = hub.orchestrator.createSession({
      botId: architectBot.id,
      nodeId,
      edgeKind: "room_lane",
      parentWakeupMode: "muted",
      title: "Private Lane: @architect",
      source: "collab_room",
    });
    const privateTurn = hub.orchestrator.submitTurn({
      callerId: "collab_room:seed",
      requestId: "seed-private-lane-turn",
      sessionId: privateLaneSession.id,
      cwd: repoFixtureDir,
      userPrompt: "Inspect bundle budget and prepare finding.",
      permissionLevel: "L1",
    });
    hub.orchestrator.ingestTurnEvent({
      sessionId: privateLaneSession.id,
      runId: privateTurn.runId,
      generation: privateTurn.generation,
      event: {
        type: "tool_call",
        callId: "call_private_1",
        toolName: "run_command",
        input: { command: "grep_secret_tool_trace_marker scripts/check-web-bundle-budget.mjs" },
        timestamp: Date.now(),
      },
    });
    hub.orchestrator.ingestTurnEvent({
      sessionId: privateLaneSession.id,
      runId: privateTurn.runId,
      generation: privateTurn.generation,
      event: {
        type: "tool_result",
        callId: "call_private_1",
        toolName: "run_command",
        output: "PRIVATE_RAW_TOOL_OUTPUT: 304.67 KB gzip (grep_secret_tool_trace_marker)",
        isError: false,
        timestamp: Date.now(),
      },
    });
    hub.orchestrator.ingestTurnEvent({
      sessionId: privateLaneSession.id,
      runId: privateTurn.runId,
      generation: privateTurn.generation,
      event: {
        type: "assistant_final",
        finalText: "Verified bundle budget is within 320 KB gzip.",
        stopReason: "end_turn",
        timestamp: Date.now(),
      },
    });

    // Seed a Swarm CollabRoom linked to `oneOnOneSession` (to test inline Swarm card + Roster trace drawer + Council)
    const createSwarmRes = await fetch(`${hubBaseUrl}/api/v1/rooms`, {
      method: "POST",
      headers: authHeaders,
      body: JSON.stringify({
        kind: "swarm",
        title: "Swarm: CollabRoom UI Delivery",
        floorPolicy: "directed",
        workstreamId: workstream.id,
        parentSessionId: oneOnOneSession.id,
        goal: {
          title: "Deliver Flagship CollabRoom UI",
          objective: "Keep initial gzip <= 320KB and maintain clean Board with zero raw tool spam.",
          acceptanceCriteria: [
            "3-zone CollabRoomStage lazy-loaded",
            "Private trace drill-down on Roster click",
          ],
        },
        members: [
          { handle: "owner", displayName: "Owner", role: "owner", runtimeKind: "owner" },
          {
            handle: "architect",
            displayName: "Architect Bot",
            role: "coordinator",
            runtimeKind: "nous_bot",
            botId: architectBot.id,
            privateSessionId: privateLaneSession.id,
            provider: "codex-acp",
            model: "gpt-5.4",
            state: "working",
          },
          {
            handle: "coder",
            displayName: "Coder Bot",
            role: "coder",
            runtimeKind: "nous_bot",
            botId: coderBot.id,
            provider: "claude",
            model: "claude-sonnet-4-6",
            worktreeBranch: "feat/collab-room-ui",
            state: "idle",
          },
        ],
      }),
    });
    assertEqual(createSwarmRes.status, 201, "Seed swarm room must return 201");
    const swarmCreated = await createSwarmRes.json();
    const swarmRoomId = swarmCreated.room.id;
    const architectMember = swarmCreated.members.find((m) => m.handle === "architect");
    const coderMember = swarmCreated.members.find((m) => m.handle === "coder");

    // Seed a clean finding post with privateTraceRef (no raw tool output on Board!)
    const seedPostRes = await fetch(`${hubBaseUrl}/api/v1/rooms/${swarmRoomId}/posts`, {
      method: "POST",
      headers: authHeaders,
      body: JSON.stringify({
        authorId: architectMember.memberId,
        kind: "finding",
        content:
          "Completed architecture audit. @coder please wire lazy-loaded `CollabRoomStage`.\n\n| Gate | Budget | Status |\n| --- | --- | --- |\n| Critical Gzip | <= 320 KB | PASS |\n| Mobile Overflow | 0px | PASS |",
        privateTraceRef: {
          sessionId: privateLaneSession.id,
          stepCount: 3,
          durationMs: 2_450,
        },
        wake: false,
      }),
    });
    assertEqual(seedPostRes.status, 201, "Seed finding post must return 201");

    // Launch real Chromium
    browser = await chromium.launch({
      executablePath: chromeInfo.executablePath,
      headless: true,
      args: ["--no-sandbox", "--disable-gpu"],
    });

    const context = await browser.newContext({
      viewport: { width: 1440, height: 900 },
    });
    const page = await context.newPage();

    const pageErrors = [];
    const consoleErrors = [];
    let authenticated = false;
    page.on("pageerror", (err) => pageErrors.push(err.message));
    page.on("console", (msg) => {
      if (msg.type() === "error") {
        const text = msg.text();
        if (authenticated || !/401\s*\(unauthorized\)/i.test(text)) {
          consoleErrors.push(text);
        }
      }
    });

    // Authenticate through the real ConnectHubScreen form
    await page.addInitScript(() => {
      window.localStorage.setItem("nous_cockpit_theme", "dark");
    });
    await page.goto(`${hubBaseUrl}/#/session/${encodeURIComponent(oneOnOneSession.id)}`, {
      waitUntil: "domcontentloaded",
    });
    const tokenInput = page.locator("#connect-hub-token");
    await tokenInput.waitFor({ state: "visible", timeout: 15_000 });
    await tokenInput.fill(apiToken);
    authenticated = true;
    await page.locator('form button[type="submit"]').click();
    await page.locator("header.nous-chat-topbar-container").waitFor({ state: "visible", timeout: 15_000 });

    // 1. Verify inline Swarm card on seeded 1v1 session, and test `promote-to-room`
    await page.waitForSelector('[data-testid="session-swarm-room-card"]', { timeout: 10_000 });
    log("1v1 inline Swarm room card verified.");

    // Test in-place Promote to Room from 1v1 ConversationHeader
    await page.click('[data-testid="header-promote-to-room-btn"]');
    await page.waitForSelector('[data-testid="promote-to-room-popover"]', { timeout: 5_000 });
    await page.fill('[data-testid="promote-room-title-input"]', "Promoted Architecture Group");
    await page.click('[data-testid="promote-to-room-submit-btn"]');
    await page.waitForSelector('[data-testid="collab-room-stage"]', { timeout: 10_000 });
    const promotedTitle = await page.textContent('[data-testid="collab-room-title"]');
    assert(
      promotedTitle?.includes("Promoted Architecture Group"),
      `Expected promoted room title, got: ${promotedTitle}`,
    );
    log("In-place promote-to-room flow verified.");

    // 2. Test Unified Creation Modal from Sidebar + Sidebar Listing + 1v1 <-> Room Switching
    await page.click('[data-testid="sidebar-quick-new-room-btn"]');
    await page.waitForSelector('[data-testid="create-room-policy-section"]', { timeout: 5_000 });
    await page.click('[data-testid="create-room-floor-directed"]');
    await page.fill('[data-testid="broadcast-title-input"]', "Unified Modal Sync Room");
    await page.fill('[data-testid="create-room-objective-input"]', "Verify unified CollabRoom creation");
    await page.click('[data-testid="broadcast-submit-btn"]');
    await page.waitForFunction(
      () =>
        document
          .querySelector('[data-testid="collab-room-title"]')
          ?.textContent?.includes("Unified Modal Sync Room"),
      null,
      { timeout: 10_000 },
    );
    await page.waitForSelector('[data-testid="sidebar-collab-rooms-list"]', { timeout: 8_000 });
    log("Unified Creation Modal & Sidebar flat room list verified.");

    // Switch to seeded Swarm Room via Sidebar
    await page.click(`[data-testid="sidebar-collab-room-row-${swarmRoomId}"]`);
    await page.waitForFunction(
      (rid) =>
        document.querySelector('[data-testid="collab-room-stage"]')?.getAttribute("data-room-id") ===
        rid,
      swarmRoomId,
      { timeout: 10_000 },
    );

    // 3. Test CJK IME Composition Guard + @mention Autocomplete + Directed Posting
    const composer = page.locator('[data-testid="collab-composer-input"]');
    await composer.click();
    const postCountBeforeIme = await page.locator('[data-testid="collab-board-post"]').count();
    await page.evaluate(() => {
      const el = document.querySelector('[data-testid="collab-composer-input"]');
      if (!el) return;
      el.dispatchEvent(new CompositionEvent("compositionstart", { bubbles: true, data: "你好" }));
      el.dispatchEvent(
        new KeyboardEvent("keydown", {
          key: "Enter",
          keyCode: 229,
          bubbles: true,
          cancelable: true,
        }),
      );
      el.dispatchEvent(new CompositionEvent("compositionend", { bubbles: true, data: "你好" }));
    });
    await page.waitForTimeout(150);
    assertEqual(
      await page.locator('[data-testid="collab-board-post"]').count(),
      postCountBeforeIme,
      "CJK IME composition Enter must NOT submit a board post",
    );
    log("CJK IME composition guard verified.");

    // @mention autocomplete & submit
    await composer.fill("@arc");
    await page.waitForSelector('[data-testid="collab-mention-popover"]', { timeout: 5_000 });
    await page.click('[data-testid="collab-mention-option-architect"]');
    const filledAfterMention = await composer.inputValue();
    assert(
      filledAfterMention.startsWith("@architect "),
      `Expected @architect autocomplete, got: ${filledAfterMention}`,
    );
    await composer.fill("@architect please confirm mobile viewport layout");
    await page.click('[data-testid="collab-composer-send"]');
    await page.waitForFunction(
      (expectedMin) => document.querySelectorAll('[data-testid="collab-board-post"]').length >= expectedMin,
      postCountBeforeIme + 1,
      { timeout: 8_000 },
    );
    log("@mention autocomplete & directed board post verified.");

    // Dark Desktop Screenshot (1440x900)
    assertEqual(
      await page.evaluate(() => document.documentElement.getAttribute("data-theme")),
      "dark",
      "Expected Dark theme to be active for dark desktop verification",
    );
    await assertViewportGeometryAndContrast(page, "dark-1440x900");
    if (screenshotDir) {
      await page.screenshot({ path: join(screenshotDir, "01-collab-room-dark-desktop.png") });
    }

    // 4. Test Goal Blackboard Expand/Edit + Decisions + Open Questions + Task DAG UI
    await page.waitForSelector('[data-testid="collab-blackboard-collapsed"]', { timeout: 5_000 });
    await page.click('[data-testid="collab-blackboard-toggle"]');
    await page.waitForSelector('[data-testid="collab-blackboard-expanded"]', { timeout: 5_000 });

    // Add Decision
    await page.click('[data-testid="collab-bb-tab-decisions"]');
    await page.fill('[data-testid="collab-decision-input"]', "Ship CollabRoomStage lazy-loaded under 320KB");
    await page.click('[data-testid="collab-decision-add-btn"]');
    await page.waitForSelector('[data-testid="collab-decision-row"]', { timeout: 8_000 });

    // Add & Resolve Open Question
    await page.click('[data-testid="collab-bb-tab-questions"]');
    await page.fill('[data-testid="collab-question-input"]', "Should Council reveal trigger cross-critique?");
    await page.click('[data-testid="collab-question-add-btn"]');
    await page.waitForSelector('[data-testid^="collab-resolve-question-"]', { timeout: 8_000 });
    await page.click('[data-testid^="collab-resolve-question-"]');

    // Add Task DAG nodes
    await page.click('[data-testid="collab-bb-tab-tasks"]');
    await page.fill('[data-testid="collab-task-title-input"]', "Implement Board Stream");
    await page.selectOption('[data-testid="collab-task-assignee-select"]', "coder");
    await page.fill('[data-testid="collab-task-verify-input"]', "pnpm --filter @nous/web test");
    await page.click('[data-testid="collab-task-add-btn"]');
    await page.waitForSelector('[data-testid^="collab-task-node-"]', { timeout: 8_000 });
    const dispatchBtnText = await page.textContent('[data-testid="collab-dispatch-tasks-btn"]');
    assert(
      dispatchBtnText?.includes("(1)"),
      `Expected 1 ready task in Dispatch button, got: ${dispatchBtnText}`,
    );
    if (screenshotDir) {
      await page.screenshot({ path: join(screenshotDir, "02-collab-blackboard-expanded.png") });
    }
    // Collapse blackboard back for clean subsequent captures
    await page.click('[data-testid="collab-blackboard-toggle"]');
    log("Goal Blackboard expand/edit/decisions/questions/DAG verified.");

    // 5. Verify zero raw tool spam on Board & Roster Private Trace Drawer drill-down
    const boardText = await page.textContent('[data-testid="collab-board-stream"]');
    assert(
      !boardText?.includes("grep_secret_tool_trace_marker"),
      "Raw private tool command must NEVER leak onto main Board!",
    );
    await page.click('[data-testid="collab-member-pill-architect"]');
    await page.waitForSelector('[data-testid="collab-private-trace-drawer"]', { timeout: 8_000 });
    await page.waitForFunction(
      () =>
        document
          .querySelector('[data-testid="collab-private-trace-drawer"]')
          ?.textContent?.includes("grep_secret_tool_trace_marker"),
      null,
      { timeout: 8_000 },
    );
    if (screenshotDir) {
      await page.screenshot({ path: join(screenshotDir, "03-collab-roster-private-drawer.png") });
    }
    await page.click('[data-testid="collab-trace-close-btn"]');
    await page.waitForSelector('[data-testid="collab-private-trace-drawer"]', {
      state: "detached",
      timeout: 5_000,
    });
    log("Roster private trace drawer drill-down verified (zero raw tool spam on Board).");

    // 6. Council Mode: Blind -> Reveal -> Synthesize
    await page.click('[data-testid="collab-floor-policy-trigger"]');
    await page.click('[data-testid="collab-floor-option-council"]');
    await page.waitForSelector('[data-testid="collab-council-banner"]', { timeout: 8_000 });

    // Start blind round (wake: false via API to keep deterministic without live LLM calls)
    const startBlindRes = await fetch(`${hubBaseUrl}/api/v1/rooms/${swarmRoomId}/council/advance`, {
      method: "POST",
      headers: authHeaders,
      body: JSON.stringify({
        action: "start_blind",
        roundId: "round_e2e_1",
        participantHandles: ["architect", "coder"],
        wake: false,
      }),
    });
    assertEqual(startBlindRes.status, 200, "start_blind must return 200");

    // Submit 2 unrevealed blind posts
    for (const [mem, txt] of [
      [architectMember, "BLIND_SECRET_PROPOSAL_ALPHA: Use lazy React chunks."],
      [coderMember, "BLIND_SECRET_PROPOSAL_BETA: Use Craft 3.0 tokens + Radix popovers."],
    ]) {
      const r = await fetch(`${hubBaseUrl}/api/v1/rooms/${swarmRoomId}/posts`, {
        method: "POST",
        headers: authHeaders,
        body: JSON.stringify({
          authorId: mem.memberId,
          kind: "finding",
          blindRoundId: "round_e2e_1",
          content: txt,
          wake: false,
        }),
      });
      assertEqual(r.status, 201, "Blind proposal post must return 201");
    }

    await page.waitForSelector('[data-testid="collab-council-blind-card"]', { timeout: 8_000 });
    const blindBoardText = await page.textContent('[data-testid="collab-board-stream"]');
    assert(
      !blindBoardText?.includes("BLIND_SECRET_PROPOSAL_ALPHA"),
      "Blind proposal content must stay hidden before Reveal!",
    );
    if (screenshotDir) {
      await page.screenshot({ path: join(screenshotDir, "04-collab-council-blind-stage.png") });
    }

    // Click Reveal & Cross-Critique
    await page.click('[data-testid="collab-council-reveal-btn"]');
    await page.waitForFunction(
      () =>
        document
          .querySelector('[data-testid="collab-council-banner"]')
          ?.getAttribute("data-council-stage") === "critique",
      null,
      { timeout: 8_000 },
    );
    await page.waitForFunction(
      () =>
        document
          .querySelector('[data-testid="collab-board-stream"]')
          ?.textContent?.includes("BLIND_SECRET_PROPOSAL_ALPHA"),
      null,
      { timeout: 8_000 },
    );

    // Advance to Synthesis and post synthesis callout
    await page.click('[data-testid="collab-council-synthesize-btn"]');
    await page.waitForFunction(
      () =>
        document
          .querySelector('[data-testid="collab-council-banner"]')
          ?.getAttribute("data-council-stage") === "synthesis",
      null,
      { timeout: 8_000 },
    );
    await page.selectOption('[data-testid="collab-composer-kind-select"]', "synthesis");
    await composer.fill("Consensus: combine lazy React chunks with Craft 3.0 tokens and Radix popovers.");
    await page.click('[data-testid="collab-composer-send"]');
    await page.waitForSelector('[data-post-kind="synthesis"]', { timeout: 8_000 });
    log("Council blind -> reveal -> synthesis transitions verified.");

    // 7. Light Theme + 1440x900, 1280x800, 390x844 Geometry & WCAG Contrast + Screenshots
    await page.click('button[aria-label="切换浅色或深色主题"]');
    await page.waitForFunction(
      () => document.documentElement.getAttribute("data-theme") === "light",
      null,
      { timeout: 5_000 },
    );
    await page.waitForTimeout(150);
    await assertViewportGeometryAndContrast(page, "light-1440x900");
    if (screenshotDir) {
      await page.screenshot({ path: join(screenshotDir, "05-collab-room-light-desktop.png") });
    }

    await page.setViewportSize({ width: 1280, height: 800 });
    await page.waitForTimeout(150);
    await assertViewportGeometryAndContrast(page, "light-1280x800");

    await page.setViewportSize({ width: 390, height: 844 });
    await page.waitForTimeout(200);
    await assertViewportGeometryAndContrast(page, "light-390x844-mobile");
    if (screenshotDir) {
      await page.evaluate(() => {
        for (const el of document.querySelectorAll("[data-sonner-toaster]")) {
          el.setAttribute("style", "display:none");
        }
      });
      await page.screenshot({ path: join(screenshotDir, "06-collab-room-mobile-390x844.png") });
    }

    assertEqual(pageErrors.length, 0, `Unexpected page errors: ${JSON.stringify(pageErrors)}`);
    assertEqual(
      consoleErrors.length,
      0,
      `Unexpected console errors: ${JSON.stringify(consoleErrors)}`,
    );
    log("ALL COLLAB ROOM E2E CHECKS PASSED!");
  } finally {
    if (browser) {
      await browser.close().catch(() => undefined);
    }
    if (mockNode) {
      mockNode.close();
    }
    await hub.stop().catch(() => undefined);
    rmDirWithRetry(workDir);
    assertNoLeakedNousTempEntries(beforeTempEntries, SUITE, tempPrefix);
  }
}

run().catch((err) => {
  console.error(`[${SUITE}] FAILED:`, err);
  process.exit(1);
});
