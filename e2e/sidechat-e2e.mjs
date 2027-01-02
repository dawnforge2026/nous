#!/usr/bin/env node
/**
 * Real Ephemeral Hub + Real Chromium Cross-Origin Playwright E2E Suite for Side Chat (旁聊)
 *
 * Covers:
 * 1. Cross-origin CORS matrix (OPTIONS / 200 / 201 / 400 / 403) across Web & Desktop origins.
 * 2. Zero-interference triggers: Header toggle, Ctrl+Alt+S shortcut, and Main Composer `/side <question>`.
 * 3. Lazy creation (`GET /sidechats` stays `[]` until first send; streaming reply renders in sidechat only).
 * 4. Text selection -> floating `在旁聊中提问` pill -> stackable quote chips (collapsed + expanded + remove + clear; zero raw `> ` dump in textarea).
 * 5. Multi-tab & History lifecycle (`+` new tab, `×` close tab, reload persistence, History popover reopen & delete).
 * 6. Unified `L0 / L1` shield permission pill (`canRun`) & independent cross-model switching persisted across reload + L0 parent ceiling disabled state.
 * 7. `带回主对话` (`Bring back`) injects clean Q&A into main composer without auto-sending and closes tab.
 * 8. CJK IME composition guard (`compositionstart` + `Enter` in sidechat composer does NOT prematurely submit).
 * 9. Multi-viewport layout geometry (`1440x900`, `1280x800`, `390x844`) in Light & Dark themes + mandatory PNG screenshots (`--screenshot-dir`).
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

const SUITE = "e2e:sidechat";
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

async function connectStreamingMockNode({
  wsUrl,
  nodeId,
  allowedRoots,
  generateEd25519KeyPair,
  signChallenge,
  onRunTurn,
}) {
  const keyPair = generateEd25519KeyPair();
  const ws = new WebSocket(wsUrl);

  await new Promise((resolvePromise, rejectPromise) => {
    const timer = setTimeout(
      () => rejectPromise(new Error(`Mock node ${nodeId} handshake timed out`)),
      8_000,
    );

    ws.addEventListener("message", async (event) => {
      const raw = typeof event.data === "string" ? event.data : Buffer.from(event.data).toString("utf8");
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
              name: "Sidechat E2E Node",
              platform: HOST_PLATFORM,
              arch: process.arch === "arm64" ? "arm64" : "x64",
              publicKey: keyPair.publicKeyPem,
              challengeSignature: sig,
              capabilities: {
                acpProviders: ["codex-acp", "claude-code-acp"],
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
        if (msg.method === "session.run_turn") {
          ws.send(JSON.stringify({ jsonrpc: "2.0", id: msg.id, result: { accepted: true } }));
          onRunTurn(msg.params ?? {}, ws);
          return;
        }
        if (msg.method === "session.cancel") {
          ws.send(JSON.stringify({ jsonrpc: "2.0", id: msg.id, result: { ok: true } }));
          return;
        }
        ws.send(JSON.stringify({ jsonrpc: "2.0", id: msg.id, result: { ok: true } }));
      }
    });

    ws.addEventListener("error", (err) => {
      clearTimeout(timer);
      rejectPromise(new Error(`Mock node WS error: ${err?.message ?? "connection failed"}`));
    });
  });

  return {
    ws,
    close() {
      try {
        ws.close();
      } catch {
        // ignore
      }
    },
  };
}

async function assertSidechatLayoutGeometry(page, label, { isMobile = false } = {}) {
  const geom = await page.evaluate((mobile) => {
    const htmlOverflow = document.documentElement.scrollWidth - window.innerWidth;
    const tablist = document.querySelector('[data-testid="inspector-tablist"]');
    const tabs = tablist ? Array.from(tablist.querySelectorAll('[role="tab"]')) : [];
    const tabRects = tabs.map((el) => {
      const r = el.getBoundingClientRect();
      return {
        testId: el.getAttribute("data-testid"),
        left: r.left,
        right: r.right,
        top: r.top,
        bottom: r.bottom,
        width: r.width,
        height: r.height,
      };
    });
    let tabOverlap = false;
    let tabWrapped = false;
    for (let i = 0; i < tabRects.length; i += 1) {
      const a = tabRects[i];
      if (a.height > 40) tabWrapped = true;
      for (let j = i + 1; j < tabRects.length; j += 1) {
        const b = tabRects[j];
        if (Math.abs(a.top - b.top) < 12 && a.right > b.left + 1 && b.right > a.left + 1) {
          tabOverlap = true;
        }
      }
    }

    const headerTitle = document.querySelector(".nous-chat-topbar-title");
    const headerTitleWidth = headerTitle ? headerTitle.getBoundingClientRect().width : null;

    const composer = document.querySelector('[data-testid="sidechat-composer-input"]');
    const composerRect = composer ? composer.getBoundingClientRect() : null;
    const composerInViewport = composerRect
      ? composerRect.left >= -1 &&
        composerRect.right <= window.innerWidth + 2 &&
        composerRect.bottom <= window.innerHeight + 2
      : false;

    return {
      mobile,
      innerWidth: window.innerWidth,
      innerHeight: window.innerHeight,
      htmlOverflow,
      tabCount: tabRects.length,
      tabOverlap,
      tabWrapped,
      headerTitleWidth,
      composerInViewport,
    };
  }, isMobile);

  assert(
    geom.htmlOverflow <= 2,
    `[${label}] Horizontal overflow detected (${geom.htmlOverflow}px): ${JSON.stringify(geom)}`,
  );
  assert(
    geom.tabCount >= 5,
    `[${label}] Expected >= 5 RightInspector primary tabs, got ${geom.tabCount}`,
  );
  assert(!geom.tabOverlap, `[${label}] RightInspector tabs overlapped: ${JSON.stringify(geom)}`);
  assert(!geom.tabWrapped, `[${label}] RightInspector tabs wrapped awkwardly: ${JSON.stringify(geom)}`);
  if (!isMobile && geom.headerTitleWidth !== null) {
    assert(
      geom.headerTitleWidth >= 40,
      `[${label}] ConversationHeader title width ${geom.headerTitleWidth}px < 40px`,
    );
  }
  assert(
    geom.composerInViewport,
    `[${label}] Sidechat composer not aligned within viewport: ${JSON.stringify(geom)}`,
  );
}

async function run() {
  const { screenshotDir } = parseCliArgs(process.argv.slice(2));
  if (screenshotDir) {
    ensureDir(screenshotDir);
  }

  assert(existsSync(HUB_DIST_ENTRY), `Hub dist missing: ${HUB_DIST_ENTRY}`);
  assert(existsSync(HUB_AUTH_DIST_ENTRY), `Hub auth dist missing: ${HUB_AUTH_DIST_ENTRY}`);
  assert(existsSync(join(WEB_DIST_DIR, "index.html")), `Web dist missing: ${WEB_DIST_DIR}`);

  const chromeInfo = discoverChromiumExecutable();
  assert(chromeInfo?.executablePath, "Unable to locate a Chromium/Chrome executable for Playwright.");

  const tempPrefix = "nous-e2e-sidechat-";
  const beforeTempEntries = snapshotNousTempEntries(tempPrefix);
  const workDir = mkdtempSync(join(tmpdir(), tempPrefix));
  const repoDir = join(workDir, "workspace");
  mkdirSync(repoDir, { recursive: true });
  writeFileSync(
    join(repoDir, "src-sample.ts"),
    "export function computeTotal(a: number, b: number): number {\n  return a + b;\n}\n",
    "utf8",
  );

  const [{ HubServer }, { generateEd25519KeyPair, signChallenge }] = await Promise.all([
    import(pathToFileURL(HUB_DIST_ENTRY).href),
    import(pathToFileURL(HUB_AUTH_DIST_ENTRY).href),
  ]);

  const apiToken = "nous_e2e_sidechat_token_42";
  const hub = new HubServer({
    host: "127.0.0.1",
    port: 0,
    dbPath: join(workDir, "hub.sqlite"),
    knowledgeDir: join(workDir, "knowledge"),
    artifactDir: join(workDir, "artifacts"),
    webDistDir: WEB_DIST_DIR,
    apiToken,
    allowedOrigins: [
      "http://localhost:*",
      "http://127.0.0.1:*",
      "nous-app://localhost",
      "http://tauri.localhost",
    ],
  });

  const addr = await hub.start();
  const hubBaseUrl = `http://127.0.0.1:${addr.port}`;
  const webOrigin = `http://localhost:${addr.port}`;
  const authHeaders = { authorization: `Bearer ${apiToken}`, "content-type": "application/json" };

  let mockNode = null;
  let browser = null;
  const dispatchedRuns = [];

  try {
    const nodeId = "node-e2e-sidechat";
    mockNode = await connectStreamingMockNode({
      wsUrl: `ws://127.0.0.1:${addr.port}/ws/node`,
      nodeId,
      allowedRoots: [workDir],
      generateEd25519KeyPair,
      signChallenge,
      onRunTurn: (params, ws) => {
        dispatchedRuns.push(params);
        const promptStr = String(params.userPrompt || "");

        // Deterministic L0 policy-rejection reproduction when prompt triggers shell probe under L0
        if (promptStr.includes("TRIGGER_L0_POLICY_DENY") && params.permissionLevel === "L0") {
          setTimeout(() => {
            ws.send(
              JSON.stringify({
                jsonrpc: "2.0",
                method: "session.event",
                params: {
                  sessionId: params.sessionId,
                  runId: params.runId,
                  generation: params.generation,
                  seq: 1,
                  event: {
                    type: "tool_start",
                    callId: "call_l0_ls",
                    name: "execute",
                    input: { command: "ls -la" },
                  },
                },
              }),
            );
          }, 40);
          setTimeout(() => {
            ws.send(
              JSON.stringify({
                jsonrpc: "2.0",
                method: "session.event",
                params: {
                  sessionId: params.sessionId,
                  runId: params.runId,
                  generation: params.generation,
                  seq: 2,
                  event: {
                    type: "tool_end",
                    callId: "call_l0_ls",
                    output: "Policy rejected under L0: shell execution is not allowed (l0_write_or_exec_denied)",
                    isError: true,
                    durationMs: 9,
                  },
                },
              }),
            );
          }, 90);
          setTimeout(() => {
            ws.send(
              JSON.stringify({
                jsonrpc: "2.0",
                method: "session.event",
                params: {
                  sessionId: params.sessionId,
                  runId: params.runId,
                  generation: params.generation,
                  seq: 3,
                  event: {
                    type: "done",
                    finalText: "",
                    policyRejections: [
                      {
                        reason: "l0_write_or_exec_denied",
                        toolName: "execute",
                        summary: "ls -la",
                      },
                    ],
                  },
                },
              }),
            );
          }, 140);
          return;
        }

        const displayPrompt =
          promptStr
            .split("\n")
            .map((line) => line.trim())
            .filter(Boolean)
            .pop() ?? promptStr;

        const replyText = [
          `已收到旁聊提问：\`${displayPrompt.slice(0, 60)}\``,
          "",
          "```ts",
          "export const sidechatVerified = true;",
          "```",
          "",
          `当前旁聊权限级别为 **${params.permissionLevel}**，模型为 \`${params.model}\`。主会话执行状态完全不受影响。`,
        ].join("\n");

        setTimeout(() => {
          ws.send(
            JSON.stringify({
              jsonrpc: "2.0",
              method: "session.event",
              params: {
                sessionId: params.sessionId,
                runId: params.runId,
                generation: params.generation,
                seq: 1,
                event: { type: "text_delta", text: replyText.slice(0, 48) },
              },
            }),
          );
        }, 60);

        setTimeout(() => {
          ws.send(
            JSON.stringify({
              jsonrpc: "2.0",
              method: "session.event",
              params: {
                sessionId: params.sessionId,
                runId: params.runId,
                generation: params.generation,
                seq: 2,
                event: { type: "done", finalText: replyText },
              },
            }),
          );
        }, 160);
      },
    });

    // Seed L1 Builder Bot + L0 ReadOnly Bot + Parent Sessions
    const botL1 = hub.orchestrator.createBot({
      id: "bot_sidechat_l1",
      name: "CodeBuilder",
      defaultNodeId: nodeId,
      defaultProvider: "codex-acp",
      defaultModel: "gpt-5.4",
      defaultEffort: "medium",
      permissionPolicy: "L1",
      homeDir: repoDir,
    });
    const botL0 = hub.orchestrator.createBot({
      id: "bot_sidechat_l0",
      name: "AuditReader",
      defaultNodeId: nodeId,
      defaultProvider: "codex-acp",
      defaultModel: "gpt-5.4",
      defaultEffort: "medium",
      permissionPolicy: "L0",
      homeDir: repoDir,
    });

    const parentSession = hub.orchestrator.createSession({
      botId: botL1.id,
      title: "Refactor Billing Pipeline",
      worktreePath: repoDir,
    });
    const r1 = hub.orchestrator.submitTurn({
      callerId: "e2e-seed",
      requestId: "seed_turn_1",
      sessionId: parentSession.id,
      userPrompt: "Please inspect the billing module and check edge cases in computeTotal.",
    });
    hub.orchestrator.ingestTurnEvent({
      sessionId: parentSession.id,
      runId: r1.runId,
      generation: r1.generation,
      event: {
        type: "done",
        finalText: [
          "我已经检查了账单计算流水线并定位了两个核心细节：",
          "",
          "1. **第一段可引用结论**：`computeTotal` 目前未校验负数税率边界，建议增加输入断言与单元测试。",
          "2. **第二段可引用结论**：幂等回执表使用 `(caller_id, request_id)` 复合主键，可防止重复扣费。",
          "",
          "```ts",
          "export function safeComputeTotal(a: number, b: number): number {",
          "  if (!Number.isFinite(a) || !Number.isFinite(b)) throw new Error('Invalid amount');",
          "  return a + b;",
          "}",
          "```",
        ].join("\n"),
      },
    });

    const l0ParentSession = hub.orchestrator.createSession({
      botId: botL0.id,
      title: "ReadOnly Audit Session",
      worktreePath: repoDir,
    });

    // 1. Verify Cross-Origin CORS Matrix for sidechat endpoints
    for (const origin of [webOrigin, "nous-app://localhost", "http://tauri.localhost"]) {
      const optRes = await fetch(`${hubBaseUrl}/api/v1/sessions/${parentSession.id}/sidechats`, {
        method: "OPTIONS",
        headers: { origin },
      });
      assertEqual(optRes.status, 204, `CORS OPTIONS failed for ${origin}`);
      assertEqual(optRes.headers.get("access-control-allow-origin"), origin, `CORS ACAO mismatch for ${origin}`);

      const getRes = await fetch(`${hubBaseUrl}/api/v1/sessions/${parentSession.id}/sidechats`, {
        headers: { ...authHeaders, origin },
      });
      assertEqual(getRes.status, 200, `CORS GET failed for ${origin}`);
      assertEqual(getRes.headers.get("access-control-allow-origin"), origin, `CORS GET ACAO mismatch`);

      const errRes = await fetch(`${hubBaseUrl}/api/v1/sessions/${l0ParentSession.id}/sidechats`, {
        method: "POST",
        headers: { ...authHeaders, origin },
        body: JSON.stringify({ canRun: true }),
      });
      assertEqual(errRes.status, 403, `Expected 403 L0 escalation rejection for ${origin}`);
      assertEqual(errRes.headers.get("access-control-allow-origin"), origin, `CORS 403 ACAO mismatch`);
    }
    log("Cross-origin CORS matrix verified for /sidechats across Web & Tauri origins.");

    // 2. Launch Real Chromium cross-origin (`http://localhost:<port>` -> `http://127.0.0.1:<port>`)
    browser = await chromium.launch({
      executablePath: chromeInfo.executablePath,
      headless: true,
      args: [
        "--no-sandbox",
        "--disable-setuid-sandbox",
        "--disable-dev-shm-usage",
        "--disable-gpu",
      ],
    });
    const context = await browser.newContext({ viewport: { width: 1440, height: 900 } });
    const page = await context.newPage();
    const pageErrors = [];
    const consoleErrors = [];
    const corsOrNetworkErrors = [];
    let authenticated = false;

    page.on("pageerror", (err) => pageErrors.push(err.message));
    page.on("console", (msg) => {
      if (msg.type() === "error") {
        const text = msg.text();
        if (/cors|access-control-allow-origin|blocked by cors/i.test(text)) {
          corsOrNetworkErrors.push(`console: ${text}`);
        } else if (authenticated || !/401\s*\(unauthorized\)/i.test(text)) {
          consoleErrors.push(text);
        }
      }
    });
    page.on("requestfailed", (req) => {
      const errText = req.failure()?.errorText ?? "failed";
      if (!errText.includes("ERR_ABORTED")) {
        corsOrNetworkErrors.push(`${req.method()} ${req.url()} -> ${errText}`);
      }
    });

    await page.addInitScript((targetHubUrl) => {
      window.localStorage.setItem("nous_hub_base_url", targetHubUrl);
      window.localStorage.setItem("nous_theme", "light");
    }, hubBaseUrl);

    await page.goto(`${webOrigin}/#/sessions/${encodeURIComponent(parentSession.id)}`, {
      waitUntil: "domcontentloaded",
    });

    // Real cross-origin login via ConnectHubScreen
    const tokenInput = page.locator("#connect-hub-token");
    await tokenInput.waitFor({ state: "visible", timeout: 15_000 });
    await tokenInput.fill(apiToken);
    authenticated = true;
    await page.locator('form button[type="submit"]').click();

    await page.locator("header.nous-chat-topbar-container").waitFor({ state: "visible", timeout: 15_000 });
    await page.locator('[data-testid="header-sidechat-toggle"]').waitFor({ state: "visible", timeout: 15_000 });
    await page.waitForTimeout(300);

    // 2a. Header toggle opens sidechat cleanly + lazy creation check (0 rows in DB!)
    await page.locator('[data-testid="header-sidechat-toggle"]').click();
    await page.locator('[data-testid="sidechat-pane"]').waitFor({ state: "visible", timeout: 8_000 });
    await page.locator('[data-testid="sidechat-empty-state"]').waitFor({ state: "visible", timeout: 5_000 });
    assertEqual(
      hub.orchestrator.listSidechats(parentSession.id).length,
      0,
      "Opening blank sidechat tab MUST NOT create a DB row lazily",
    );

    // Screenshot 1: Empty state (Light)
    await assertSidechatLayoutGeometry(page, "1440x900-empty-light");
    if (screenshotDir) {
      await page.screenshot({ path: join(screenshotDir, "sidechat-empty-light.png") });
    }

    // Screenshot 2: Empty state (Dark)
    await page.evaluate(() => {
      document.documentElement.setAttribute("data-theme", "dark");
      localStorage.setItem("nous:theme", "dark");
    });
    await page.waitForTimeout(150);
    if (screenshotDir) {
      await page.screenshot({ path: join(screenshotDir, "sidechat-empty-dark.png") });
    }
    // Restore light theme for subsequent steps
    await page.evaluate(() => {
      document.documentElement.setAttribute("data-theme", "light");
      localStorage.setItem("nous:theme", "light");
    });
    await page.waitForTimeout(150);

    // 2b. Keyboard shortcut Ctrl+Alt+S toggles sidechat closed & open cleanly
    await page.keyboard.press("Control+Alt+KeyS");
    await page.waitForTimeout(200);
    assertEqual(
      await page.locator('[data-testid="sidechat-pane"]').isVisible().catch(() => false),
      false,
      "Ctrl+Alt+S should close sidechat when already open",
    );
    await page.keyboard.press("Control+Alt+KeyS");
    await page.locator('[data-testid="sidechat-pane"]').waitFor({ state: "visible", timeout: 5_000 });
    log("Header toggle & Ctrl+Alt+S shortcut verified.");

    // 2c. Main composer `/side <question>` triggers sidechat without touching parent session!
    const parentTurnsBefore = hub.orchestrator.getSession(parentSession.id).turnCount;
    const mainTextarea = page.locator("#turn-prompt-input");
    await mainTextarea.fill("/side 解释一下 computeTotal 为什么存在边界风险？");
    await mainTextarea.press("Enter");

    // Wait for sidechat streaming completion from mock node
    await page.locator('[data-testid="sidechat-pane"] pre').first().waitFor({ state: "visible", timeout: 10_000 });
    await page.waitForTimeout(250);

    assertEqual(
      hub.orchestrator.getSession(parentSession.id).turnCount,
      parentTurnsBefore,
      "Main session turnCount MUST stay completely untouched after /side command",
    );
    const sidechatsAfterFirst = hub.orchestrator.listSidechats(parentSession.id);
    assertEqual(sidechatsAfterFirst.length, 1, "Expected exactly 1 sidechat created after /side submit");
    const firstSidechat = sidechatsAfterFirst[0];

    // Verify ephemeralContext was sent to node-agent inheriting parent's L1 (can_run_l1) policy AND never persisted in SQLite events!
    assert(dispatchedRuns.length >= 1, "Expected mock node to receive sidechat turn");
    assert(
      String(dispatchedRuns[0].ephemeralContext || "").includes("<parent_session"),
      "Sidechat turn MUST receive live <parent_session> ephemeralContext",
    );
    assert(
      String(dispatchedRuns[0].ephemeralContext || "").includes('sidechat_mode="can_run_l1"') &&
        String(dispatchedRuns[0].ephemeralContext || "").includes('<sidechat_runtime_policy mode="can_run_l1"'),
      "Sidechat on L1 parent MUST inherit can_run_l1 runtime policy directive in ephemeralContext",
    );
    assertEqual(
      dispatchedRuns[0].permissionLevel,
      "L1",
      "Sidechat on L1 parent MUST inherit L1 permissionLevel by default",
    );
    const sideEvents = hub.orchestrator.listSessionEvents(firstSidechat.id);
    assert(
      !sideEvents.some((e) => JSON.stringify(e.payload).includes("<parent_session")),
      "Sidechat SQLite session_events MUST NEVER persist <parent_session> ephemeralContext",
    );
    assert(
      !sideEvents.some((e) => JSON.stringify(e.payload).includes("<sidechat_runtime_policy")),
      "Sidechat SQLite session_events MUST NEVER persist <sidechat_runtime_policy>",
    );
    log("Zero-interference /side command, lazy creation, ephemeralContext & streaming verified.");

    // 3. Text Selection -> Stackable Quote Chips (NEVER raw `> ` in textarea!)
    await page.evaluate(() => {
      const candidates = Array.from(document.querySelectorAll(".nous-markdown li"));
      const firstLi = candidates[0];
      if (!firstLi) throw new Error("Missing first markdown list item to select");
      const range = document.createRange();
      range.selectNodeContents(firstLi);
      const sel = window.getSelection();
      sel.removeAllRanges();
      sel.addRange(range);
      document.dispatchEvent(new MouseEvent("mouseup", { bubbles: true }));
    });
    await page.locator('[data-testid="sidechat-selection-pill"]').waitFor({ state: "visible", timeout: 5_000 });
    await page.locator('[data-testid="sidechat-selection-pill"]').click();
    await page.locator('[data-testid="sidechat-cite-pill"]').waitFor({ state: "visible", timeout: 5_000 });
    assert(
      (await page.locator('[data-testid="sidechat-cite-pill"]').textContent())?.includes("已选 1 段引用"),
      "Expected quote pill to show 已选 1 段引用",
    );
    assertEqual(
      await page.locator('[data-testid="sidechat-composer-input"]').inputValue(),
      "",
      "Composer textarea MUST stay clean (no raw `> ` markdown dump)",
    );

    // Select second passage to verify stacking (`已选 2 段引用`)
    await page.evaluate(() => {
      const candidates = Array.from(document.querySelectorAll(".nous-markdown li"));
      const secondLi = candidates[1];
      if (!secondLi) throw new Error("Missing second markdown list item to select");
      const range = document.createRange();
      range.selectNodeContents(secondLi);
      const sel = window.getSelection();
      sel.removeAllRanges();
      sel.addRange(range);
      document.dispatchEvent(new MouseEvent("mouseup", { bubbles: true }));
    });
    await page.locator('[data-testid="sidechat-selection-pill"]').waitFor({ state: "visible", timeout: 5_000 });
    await page.locator('[data-testid="sidechat-selection-pill"]').click();
    assert(
      (await page.locator('[data-testid="sidechat-cite-pill"]').textContent())?.includes("已选 2 段引用"),
      "Expected quote pill to stack to 已选 2 段引用",
    );
    if (screenshotDir) {
      await page.screenshot({ path: join(screenshotDir, "sidechat-cite-collapsed.png") });
    }

    // Expand quote cards, inspect, remove one, then clear
    await page.locator('[data-testid="sidechat-cite-expand"]').click();
    await page.locator('[data-testid="sidechat-cite-cards"]').waitFor({ state: "visible", timeout: 5_000 });
    if (screenshotDir) {
      await page.screenshot({ path: join(screenshotDir, "sidechat-cite-expanded.png") });
    }
    await page.locator('[data-testid="sidechat-cite-remove-0"]').click();
    assert(
      (await page.locator('[data-testid="sidechat-cite-pill"]').textContent())?.includes("已选 1 段引用"),
      "Removing 1 citation card should decrement pill to 已选 1 段引用",
    );
    await page.locator('[data-testid="sidechat-cite-clear"]').click();
    assertEqual(
      await page.locator('[data-testid="sidechat-cite-pill"]').isVisible().catch(() => false),
      false,
      "Clear button should remove citation pill cleanly",
    );
    log("Text selection floating pill & stackable quote chips verified.");

    // 4. Multi-tab (`+`) + CJK IME Guard + Cross-Model & Can-Run Persistence
    await page.locator('[data-testid="sidechat-new-tab-btn"]').click();
    await page.locator('[data-testid="sidechat-empty-state"]').waitFor({ state: "visible", timeout: 5_000 });
    assertEqual(
      hub.orchestrator.listSidechats(parentSession.id).length,
      1,
      "Clicking `+` for a blank draft tab MUST remain lazy (no extra POST before send)",
    );

    // Verify CJK IME composition guard (active composition + 80ms post-compositionend ghost Enter)
    const runsBeforeIme = dispatchedRuns.length;
    const sideInput = page.locator('[data-testid="sidechat-composer-input"]');
    await sideInput.click();
    await sideInput.fill("测试中文输入法");
    await page.evaluate(() => {
      const el = document.querySelector('[data-testid="sidechat-composer-input"]');
      el.dispatchEvent(new CompositionEvent("compositionstart", { bubbles: true, data: "测试" }));
      el.dispatchEvent(
        new KeyboardEvent("keydown", {
          key: "Enter",
          code: "Enter",
          keyCode: 13,
          bubbles: true,
          cancelable: true,
          isComposing: true,
        }),
      );
    });
    await page.waitForTimeout(150);
    assertEqual(
      dispatchedRuns.length,
      runsBeforeIme,
      "Enter during active IME composition in sidechat MUST NOT submit",
    );
    await page.evaluate(() => {
      const el = document.querySelector('[data-testid="sidechat-composer-input"]');
      el.dispatchEvent(new CompositionEvent("compositionend", { bubbles: true, data: "测试" }));
      el.dispatchEvent(
        new KeyboardEvent("keydown", {
          key: "Enter",
          code: "Enter",
          keyCode: 13,
          bubbles: true,
          cancelable: true,
          isComposing: false,
        }),
      );
    });
    await page.waitForTimeout(150);
    assertEqual(
      dispatchedRuns.length,
      runsBeforeIme,
      "Immediate post-compositionend ghost Enter in sidechat MUST NOT submit",
    );

    // Now send 2nd sidechat turn cleanly
    await sideInput.fill("核查幂等键设计的潜在竞态条件");
    await page.locator('[data-testid="sidechat-send-btn"]').click();
    await page.waitForTimeout(400);
    const sidechatsAfterSecond = hub.orchestrator.listSidechats(parentSession.id);
    assertEqual(sidechatsAfterSecond.length, 2, "Expected 2 sidechats after sending on 2nd tab");
    const secondSidechat = sidechatsAfterSecond.find((s) => s.id !== firstSidechat.id);
    assert(secondSidechat, "Expected distinct second sidechat record");

    // Verify SideChat inherits parent L1 (`full_access`) without showing a redundant Follow Parent item,
    // can toggle L1 -> L0 (read_only) -> L1 (full_access), and switch model independently to `claude-sonnet-4-6`
    const permTrigger = page.locator('[data-testid="sidechat-permission-trigger"]');
    assertEqual(
      await permTrigger.getAttribute("data-permission-level"),
      "L1",
      "SideChat on L1 parent must inherit L1 by default",
    );
    await permTrigger.click();
    assertEqual(
      await page.locator('[data-testid="sidechat-permission-option-inherit"]').count(),
      0,
      "SideChat permission picker must not render redundant Follow Parent / inherit option",
    );
    await page.locator('[data-testid="sidechat-permission-option-read_only"]').click();
    await page.waitForTimeout(200);
    assertEqual(
      await permTrigger.getAttribute("data-permission-level"),
      "L0",
      "SideChat permission should switch to L0 (read_only)",
    );
    await permTrigger.click();
    await page.locator('[data-testid="sidechat-permission-option-full_access"]').click();
    await page.waitForTimeout(200);
    assertEqual(
      await permTrigger.getAttribute("data-permission-level"),
      "L1",
      "SideChat permission should restore to full_access (L1)",
    );

    await page.locator('[data-testid="sidechat-model-picker"]').click();
    await page.locator('[data-testid="sidechat-provider-tab-claude-acp"]').click();
    await page.locator('[data-testid="sidechat-effort-bar"]').waitFor({ state: "visible", timeout: 5_000 });
    await page.locator('[data-testid="sidechat-model-option-claude-acp:claude-sonnet-4-6"]').click();
    await page.waitForTimeout(250);

    // Capture active side-by-side multi-tab screenshots at 1440x900 (Light & Dark) and 1280x800
    await assertSidechatLayoutGeometry(page, "1440x900-active-light");
    if (screenshotDir) {
      await page.screenshot({ path: join(screenshotDir, "sidechat-active-1440x900-light.png") });
    }
    await page.evaluate(() => {
      document.documentElement.setAttribute("data-theme", "dark");
      localStorage.setItem("nous:theme", "dark");
    });
    await page.waitForTimeout(150);
    if (screenshotDir) {
      await page.screenshot({ path: join(screenshotDir, "sidechat-active-1440x900-dark.png") });
    }
    await page.evaluate(() => {
      document.documentElement.setAttribute("data-theme", "light");
      localStorage.setItem("nous:theme", "light");
    });
    await page.setViewportSize({ width: 1280, height: 800 });
    await page.waitForTimeout(200);
    await assertSidechatLayoutGeometry(page, "1280x800-active-light");
    if (screenshotDir) {
      await page.screenshot({ path: join(screenshotDir, "sidechat-active-1280x800.png") });
    }
    await page.setViewportSize({ width: 1440, height: 900 });
    await page.waitForTimeout(150);

    // 5. Close 1st tab (`×`), reload page, verify persistence + History popover reopen & delete
    await page.locator(`[data-testid="sidechat-tab-close-${firstSidechat.id}"]`).click();
    await page.waitForTimeout(250);

    await page.reload({ waitUntil: "networkidle" });
    await page
      .locator('[data-testid="sidechat-pane"], [data-testid="header-sidechat-toggle"]')
      .first()
      .waitFor({ state: "visible", timeout: 10_000 });
    if (!(await page.locator('[data-testid="sidechat-pane"]').isVisible().catch(() => false))) {
      await page.locator('[data-testid="header-sidechat-toggle"]').click();
      await page.locator('[data-testid="sidechat-pane"]').waitFor({ state: "visible", timeout: 8_000 });
    }
    await page.waitForTimeout(300);

    // Assert persisted canRun (L1) & independent model on 2nd sidechat while parent model stays gpt-5.4!
    assertEqual(
      await page.locator('[data-testid="sidechat-permission-trigger"]').getAttribute("data-permission-level"),
      "L1",
      "canRun=true (L1) MUST persist across reload",
    );
    const persistedPicker = page.locator('[data-testid="sidechat-model-picker"]');
    assertEqual(
      await persistedPicker.getAttribute("data-model"),
      "claude-sonnet-4-6",
      "Independent sidechat model claude-sonnet-4-6 MUST persist across reload",
    );
    const persistedPickerText = (await persistedPicker.textContent()) ?? "";
    assert(
      persistedPickerText.includes("Claude Sonnet 4.6") ||
        persistedPickerText.includes("claude-sonnet-4-6"),
      `SideChat model picker should show friendly model label after reload, got: ${persistedPickerText}`,
    );
    assertEqual(
      hub.orchestrator.getSession(parentSession.id).model,
      "gpt-5.4",
      "Parent session model MUST stay completely untouched",
    );

    // Open History popover, inspect, screenshot, reopen closed tab, then close & delete it
    await page.locator('[data-testid="sidechat-history-btn"]').click();
    await page.locator('[data-testid="sidechat-history-popover"]').waitFor({ state: "visible", timeout: 5_000 });
    await page.locator(`[data-testid="sidechat-history-item-${firstSidechat.id}"]`).waitFor({ state: "visible", timeout: 5_000 });
    if (screenshotDir) {
      await page.screenshot({ path: join(screenshotDir, "sidechat-history-popover.png") });
    }
    await page.locator(`[data-testid="sidechat-history-item-${firstSidechat.id}"]`).click();
    await page.locator(`[data-testid="sidechat-tab-${firstSidechat.id}"]`).waitFor({ state: "visible", timeout: 5_000 });
    // Close again and delete from history
    await page.locator(`[data-testid="sidechat-tab-close-${firstSidechat.id}"]`).click();
    await page.waitForTimeout(200);
    await page.locator('[data-testid="sidechat-history-btn"]').click();
    await page.locator(`[data-testid="sidechat-history-delete-${firstSidechat.id}"]`).click();
    await page.waitForTimeout(250);
    assertEqual(hub.orchestrator.listSidechats(parentSession.id).length, 1, "Deleted sidechat should be removed");
    await page.keyboard.press("Escape");
    log("Multi-tab persistence, cross-model, canRun & History popover lifecycle verified.");

    // 6. L0 Policy-Rejected Empty Turn Diagnostic Card + Error Tool Pill + One-Click Unblock & Retry
    await page.locator('[data-testid="sidechat-new-tab-btn"]').click();
    await page.locator('[data-testid="sidechat-empty-state"]').waitFor({ state: "visible", timeout: 5_000 });
    // Explicitly switch draft tab from inherited L1 to read_only (L0) to exercise L0 policy denial & one-click L1 retry
    await page.locator('[data-testid="sidechat-permission-trigger"]').click();
    await page.locator('[data-testid="sidechat-permission-option-read_only"]').click();
    await page.waitForTimeout(150);
    assertEqual(
      await page.locator('[data-testid="sidechat-permission-trigger"]').getAttribute("data-permission-level"),
      "L0",
      "Draft sidechat permission should switch to L0 before TRIGGER_L0_POLICY_DENY",
    );
    await page.locator('[data-testid="sidechat-composer-input"]').fill("TRIGGER_L0_POLICY_DENY 核查目录文件列表");
    await page.locator('[data-testid="sidechat-send-btn"]').click();

    await page.locator('[data-testid="sidechat-empty-diagnostic-card"]').waitFor({ state: "visible", timeout: 8_000 });
    assertEqual(
      await page.locator('[data-testid="sidechat-empty-diagnostic-card"]').getAttribute("data-diagnostic-kind"),
      "policy_rejection",
      "Policy-rejected empty turn MUST render policy_rejection diagnostic card",
    );
    const toolGroup = page.locator('[data-testid="sidechat-stream"] [data-testid="tool-timeline-group"]').first();
    assertEqual(
      await toolGroup.getAttribute("data-error-severity"),
      "fatal",
      "Blocked tool timeline group MUST use fatal severity",
    );
    const warnPill = page.locator('[data-testid="sidechat-tool-pill-1"]');
    const warnPillText = (await warnPill.textContent()) ?? "";
    assert(
      !warnPillText.includes("只读检查") && (warnPillText.includes("失败") || warnPillText.includes("报错")),
      `Blocked tool timeline MUST NOT claim 只读检查; got: ${warnPillText}`,
    );
    // Expand unified ToolTimelineGroup and individual step to verify error badge + error output detail
    await warnPill.click();
    const blockedStep = page.locator('[data-testid="tool-step-call_l0_ls"]');
    await blockedStep.waitFor({ state: "visible", timeout: 5_000 });
    assertEqual(
      await blockedStep.getAttribute("data-status"),
      "error",
      "Blocked tool step MUST have data-status=error",
    );
    await blockedStep.locator("button").first().click();
    assert(
      ((await blockedStep.textContent()) ?? "").includes("l0_write_or_exec_denied"),
      "Expanded blocked tool step MUST show error detail snippet",
    );
    await assertSidechatLayoutGeometry(page, "1440x900-policy-rejected-light");
    if (screenshotDir) {
      await page.screenshot({ path: join(screenshotDir, "sidechat-policy-rejected-light.png") });
    }
    await page.evaluate(() => {
      document.documentElement.setAttribute("data-theme", "dark");
      localStorage.setItem("nous:theme", "dark");
    });
    await page.waitForTimeout(150);
    if (screenshotDir) {
      await page.screenshot({ path: join(screenshotDir, "sidechat-policy-rejected-dark.png") });
    }
    await page.evaluate(() => {
      document.documentElement.setAttribute("data-theme", "light");
      localStorage.setItem("nous:theme", "light");
    });
    await page.waitForTimeout(150);

    // One-click "开启「L1 自动」并重试" toggles canRun=true and syncs live can_run_l1 on Turn 2!
    const runsBeforeRetry = dispatchedRuns.length;
    await page.locator('[data-testid="sidechat-enable-can-run-retry-btn"]').click();
    await page.locator('[data-testid="sidechat-bring-back-turn-2"]').waitFor({ state: "visible", timeout: 10_000 });
    await page.waitForTimeout(200);
    assert(dispatchedRuns.length > runsBeforeRetry, "Retry MUST dispatch Turn 2");
    const retryDispatch = dispatchedRuns[dispatchedRuns.length - 1];
    assertEqual(retryDispatch.permissionLevel, "L1", "Retry turn after enabling canRun MUST execute at L1");
    assert(
      String(retryDispatch.ephemeralContext || "").includes('sidechat_mode="can_run_l1"') &&
        String(retryDispatch.ephemeralContext || "").includes('<sidechat_runtime_policy mode="can_run_l1"'),
      "Warm Turn 2 after enabling canRun MUST embed live can_run_l1 directive in ephemeralContext",
    );

    // Send a 3rd turn (2nd valid reply) to exercise per-message & split Bring Back options cleanly
    await page.locator('[data-testid="sidechat-composer-input"]').fill("总结最终建议结论");
    await page.locator('[data-testid="sidechat-send-btn"]').click();
    await page.locator('[data-testid="sidechat-bring-back-turn-3"]').waitFor({ state: "visible", timeout: 10_000 });
    await page.waitForTimeout(200);
    const activeTabCountBeforeBringBack = await page.locator('[data-testid^="sidechat-tab-sess_"]').count();
    log("L0 policy-rejection diagnostic card, blocked tool pill & warm canRun Turn 2 sync verified.");

    // 7. Bring Back ergonomics: per-message `带回此条`, bottom `带回最新结论`, split `带回本标签全部有效问答` (tab stays OPEN!)
    await page.locator("#turn-prompt-input").fill("");
    await page.locator('[data-testid="sidechat-bring-back-turn-2"]').click();
    await page.waitForTimeout(200);
    const singleBringBackVal = await page.locator("#turn-prompt-input").inputValue();
    assert(
      singleBringBackVal.includes("[旁聊结论") &&
        singleBringBackVal.includes("TRIGGER_L0_POLICY_DENY") &&
        !singleBringBackVal.includes("总结最终建议结论"),
      `Per-message Bring Back MUST insert only Turn 2 reply, got: ${singleBringBackVal.slice(0, 160)}`,
    );
    assertEqual(
      await page.locator('[data-testid^="sidechat-tab-sess_"]').count(),
      activeTabCountBeforeBringBack,
      "Per-message Bring Back MUST keep active sidechat tab open",
    );

    // Bottom split default click (`带回最新结论`) -> inserts only latest valid conclusion (Turn 3) & keeps tab open
    await page.locator("#turn-prompt-input").fill("");
    await page.locator('[data-testid="sidechat-bring-back-btn"]').click();
    await page.waitForTimeout(200);
    const latestBringBackVal = await page.locator("#turn-prompt-input").inputValue();
    assert(
      latestBringBackVal.includes("[旁聊结论") &&
        latestBringBackVal.includes("总结最终建议结论") &&
        !latestBringBackVal.includes("User:"),
      `Default bottom Bring Back MUST insert only latest valid conclusion, got: ${latestBringBackVal.slice(0, 160)}`,
    );
    assertEqual(
      await page.locator('[data-testid^="sidechat-tab-sess_"]').count(),
      activeTabCountBeforeBringBack,
      "Default Bring Back MUST keep active sidechat tab open",
    );

    // Split menu -> `带回本标签全部有效问答` -> inserts Turns 2 & 3, skips empty failed Turn 1, keeps tab open!
    await page.locator("#turn-prompt-input").fill("");
    await page.locator('[data-testid="sidechat-bring-back-menu-btn"]').click();
    await page.locator('[data-testid="sidechat-bring-back-all-option"]').waitFor({ state: "visible", timeout: 5_000 });
    await page.locator('[data-testid="sidechat-bring-back-all-option"]').click();
    await page.waitForTimeout(250);
    const allValidBringBackVal = await page.locator("#turn-prompt-input").inputValue();
    assert(
      allValidBringBackVal.includes("[旁聊带回") &&
        allValidBringBackVal.includes("User:") &&
        allValidBringBackVal.includes("Assistant:") &&
        allValidBringBackVal.includes("总结最终建议结论"),
      `Expected formatted valid Q&A transcript in main composer, got: ${allValidBringBackVal.slice(0, 180)}`,
    );
    assertEqual(
      (allValidBringBackVal.match(/^User:/gm) ?? []).length,
      2,
      "All-valid Bring Back MUST skip the failed empty Turn 1 and keep only the 2 valid turns",
    );
    assertEqual(
      await page.locator('[data-testid^="sidechat-tab-sess_"]').count(),
      activeTabCountBeforeBringBack,
      "All-valid Bring Back MUST keep active sidechat tab open",
    );
    assertEqual(
      hub.orchestrator.getSession(parentSession.id).turnCount,
      parentTurnsBefore,
      "Bring Back MUST NOT auto-send into parent session",
    );
    if (screenshotDir) {
      await page.screenshot({ path: join(screenshotDir, "sidechat-bring-back.png") });
    }
    log("Bring Back flows verified (per-message, latest-conclusion, all-valid noise-filtered, tab kept open).");

    // 7. Mobile narrow viewport (390x844) layout geometry check
    await page.setViewportSize({ width: 390, height: 844 });
    await page.waitForTimeout(250);
    await assertSidechatLayoutGeometry(page, "390x844-mobile", { isMobile: true });
    if (screenshotDir) {
      await page.screenshot({ path: join(screenshotDir, "sidechat-mobile-390x844.png") });
    }

    // 8. L0 Parent Session keeps SideChat at L0 and disables the L1 option in `sidechat-permission-menu`
    await page.setViewportSize({ width: 1280, height: 800 });
    await page.waitForTimeout(200);
    await page.getByText("ReadOnly Audit Session").first().click();
    await page.locator(".nous-chat-topbar-title", { hasText: "ReadOnly Audit Session" }).waitFor({ state: "visible", timeout: 10_000 });
    await page.waitForTimeout(200);
    if (!(await page.locator('[data-testid="sidechat-pane"]').isVisible().catch(() => false))) {
      await page.locator('[data-testid="header-sidechat-toggle"]').click();
      await page.locator('[data-testid="sidechat-pane"]').waitFor({ state: "visible", timeout: 8_000 });
    }
    const l0PermTrigger = page.locator('[data-testid="sidechat-permission-trigger"]');
    assertEqual(
      await l0PermTrigger.getAttribute("data-parent-readonly"),
      "true",
      "L0 parent session MUST mark sidechat-permission-trigger as parent-readonly",
    );
    await l0PermTrigger.click();
    const l1Option = page.locator('[data-testid="sidechat-permission-option-full_access"]');
    await l1Option.waitFor({ state: "visible", timeout: 5_000 });
    assertEqual(
      await l1Option.getAttribute("aria-disabled"),
      "true",
      "L0 parent session MUST disable full_access option in sidechat-permission-menu",
    );
    await page.keyboard.press("Escape");
    log("L0 parent permission ceiling verified in live browser.");

    // 9. Assert ZERO browser errors
    assertEqual(pageErrors.length, 0, `Unexpected pageerror(s): ${JSON.stringify(pageErrors)}`);
    assertEqual(consoleErrors.length, 0, `Unexpected console.error(s): ${JSON.stringify(consoleErrors)}`);
    assertEqual(
      corsOrNetworkErrors.length,
      0,
      `Unexpected CORS/network error(s): ${JSON.stringify(corsOrNetworkErrors)}`,
    );

    if (screenshotDir) {
      log(`Saved Side Chat screenshots under ${screenshotDir}`);
    }
    log("PASS: Real Ephemeral Hub + Real Chromium Side Chat E2E succeeded.");
  } finally {
    if (browser) {
      await browser.close().catch(() => undefined);
    }
    if (mockNode) {
      mockNode.close();
    }
    await hub.stop().catch(() => undefined);
    rmDirWithRetry(workDir);
    assert(!existsSync(workDir), `Expected sidechat E2E workDir to be cleaned up: ${workDir}`);
    assertNoLeakedNousTempEntries(beforeTempEntries, SUITE, tempPrefix);
  }
}

run().catch((err) => {
  console.error(`[${SUITE}] FAIL:`, err instanceof Error ? err.stack || err.message : String(err));
  process.exit(1);
});
