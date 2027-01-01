#!/usr/bin/env node
/**
 * First-Class Cross-Origin Web & Layout Geometry Playwright E2E Suite
 *
 * 1. Boots an ephemeral Hub serving `apps/web/dist` on `127.0.0.1:<free_port>` with
 *    `allowedOrigins` covering `http://localhost:<port>`, `nous-app://localhost`, and
 *    `http://tauri.localhost`.
 * 2. Validates the Cross-Origin CORS Matrix across success AND error responses on all
 *    critical REST & binary endpoints (and rejects untrusted Origins).
 * 3. Launches real Chromium via `playwright-core` (auto-discovered executable) from
 *    cross-origin `http://localhost:<port>` -> `http://127.0.0.1:<port>`:
 *    - Verifies full SPA cross-origin login + session render with zero pageerror / console.error / CORS errors.
 *    - Exercises in-browser cross-origin fetches across the CORS matrix.
 *    - Verifies CJK IME composition guard (`compositionstart` -> `Enter` does NOT submit).
 *    - Verifies multi-viewport layout geometry at 1280x800 and 1440x900 with RightInspector
 *      both closed and open (`ConversationHeader` button non-overlap & title width >= 40px).
 *    - Optionally saves PNG screenshots when `--screenshot-dir <dir>` is passed.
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

const SUITE = "e2e:web";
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

/**
 * Connects a lightweight mock Node Agent over WebSocket (attaching `message` listener
 * immediately before `open` to avoid immediate-frame race conditions) so `/files/preview`,
 * `/files/raw`, and `/files/open` can return real 200 OK responses during the CORS matrix check.
 */
async function connectMockNode({ wsUrl, nodeId, allowedRoots, onRpc, generateEd25519KeyPair, signChallenge }) {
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
              name: "E2E Mock Node",
              platform: HOST_PLATFORM,
              arch: process.arch === "arm64" ? "arm64" : "x64",
              publicKey: keyPair.publicKeyPem,
              challengeSignature: sig,
              capabilities: {
                acpProviders: ["codex-acp"],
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
        try {
          const result = await onRpc(msg.method, msg.params ?? {});
          ws.send(JSON.stringify({ jsonrpc: "2.0", id: msg.id, result }));
        } catch (err) {
          ws.send(
            JSON.stringify({
              jsonrpc: "2.0",
              id: msg.id,
              error: {
                code: -32000,
                message: err instanceof Error ? err.message : String(err),
              },
            }),
          );
        }
      }
    });

    ws.addEventListener("error", (err) => {
      clearTimeout(timer);
      rejectPromise(new Error(`Mock node WebSocket error: ${err?.message ?? "connection failed"}`));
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

async function verifyCorsMatrix({ hubBaseUrl, apiToken, sessionId, allowedFilePath, artifactId, artifactToken, allowedOrigins }) {
  log("Verifying Cross-Origin CORS Matrix across success and error responses...");

  const authHeaders = { authorization: `Bearer ${apiToken}` };
  const previewEnc = encodeURIComponent(allowedFilePath);

  const cases = [
    // /api/v1/bootstrap (success + error)
    {
      name: "bootstrap (200)",
      method: "GET",
      path: "/api/v1/bootstrap",
      headers: authHeaders,
      expectedStatus: 200,
    },
    {
      name: "bootstrap (401 unauthorized)",
      method: "GET",
      path: "/api/v1/bootstrap",
      headers: {},
      expectedStatus: 401,
    },
    // /api/v1/sessions/:id/files/preview (success + error)
    {
      name: "files/preview (200)",
      method: "GET",
      path: `/api/v1/sessions/${encodeURIComponent(sessionId)}/files/preview?path=${previewEnc}`,
      headers: authHeaders,
      expectedStatus: 200,
    },
    {
      name: "files/preview (400 missing path)",
      method: "GET",
      path: `/api/v1/sessions/${encodeURIComponent(sessionId)}/files/preview`,
      headers: authHeaders,
      expectedStatus: 400,
    },
    // /api/v1/sessions/:id/files/raw (success + error)
    {
      name: "files/raw (200)",
      method: "GET",
      path: `/api/v1/sessions/${encodeURIComponent(sessionId)}/files/raw?path=${previewEnc}`,
      headers: authHeaders,
      expectedStatus: 200,
    },
    {
      name: "files/raw (403 outside root)",
      method: "GET",
      path: `/api/v1/sessions/${encodeURIComponent(sessionId)}/files/raw?path=${encodeURIComponent(
        HOST_PLATFORM === "win32" ? "C:\\Windows\\win.ini" : "/etc/passwd",
      )}`,
      headers: authHeaders,
      expectedStatus: 403,
    },
    // /api/v1/sessions/:id/files/open (success + error)
    {
      name: "files/open (200)",
      method: "POST",
      path: `/api/v1/sessions/${encodeURIComponent(sessionId)}/files/open`,
      headers: { ...authHeaders, "content-type": "application/json" },
      body: JSON.stringify({ path: allowedFilePath, app: "default" }),
      expectedStatus: 200,
    },
    {
      name: "files/open (400 missing path)",
      method: "POST",
      path: `/api/v1/sessions/${encodeURIComponent(sessionId)}/files/open`,
      headers: { ...authHeaders, "content-type": "application/json" },
      body: JSON.stringify({}),
      expectedStatus: 400,
    },
    // /api/v1/artifacts/:id (success + error)
    {
      name: "artifacts/:id (200)",
      method: "GET",
      path: `/api/v1/artifacts/${encodeURIComponent(artifactId)}?token=${encodeURIComponent(artifactToken)}`,
      headers: {},
      expectedStatus: 200,
    },
    {
      name: "artifacts/:id (401 invalid token)",
      method: "GET",
      path: `/api/v1/artifacts/${encodeURIComponent(artifactId)}?token=invalid-sig`,
      headers: {},
      expectedStatus: 401,
    },
    // /api/v1/web-bundle/manifest (success + error)
    {
      name: "web-bundle/manifest (200)",
      method: "GET",
      path: "/api/v1/web-bundle/manifest",
      headers: authHeaders,
      expectedStatus: 200,
    },
    {
      name: "web-bundle/manifest (401 unauthorized)",
      method: "GET",
      path: "/api/v1/web-bundle/manifest",
      headers: {},
      expectedStatus: 401,
    },
    // /api/v1/web-bundle/file (success + error)
    {
      name: "web-bundle/file (200 index.html)",
      method: "GET",
      path: "/api/v1/web-bundle/file?path=index.html",
      headers: authHeaders,
      expectedStatus: 200,
    },
    {
      name: "web-bundle/file (400 traversal path)",
      method: "GET",
      path: "/api/v1/web-bundle/file?path=..%2Fsecret.txt",
      headers: authHeaders,
      expectedStatus: 400,
    },
  ];

  let checksPassed = 0;
  for (const origin of allowedOrigins) {
    for (const tc of cases) {
      const res = await fetch(`${hubBaseUrl}${tc.path}`, {
        method: tc.method,
        headers: {
          ...tc.headers,
          Origin: origin,
        },
        body: tc.body,
      });
      assertEqual(
        res.status,
        tc.expectedStatus,
        `CORS matrix [${origin}] ${tc.name} status`,
      );
      assertEqual(
        res.headers.get("access-control-allow-origin"),
        origin,
        `CORS matrix [${origin}] ${tc.name} Access-Control-Allow-Origin`,
      );
      assertEqual(
        res.headers.get("access-control-allow-credentials"),
        "true",
        `CORS matrix [${origin}] ${tc.name} Access-Control-Allow-Credentials`,
      );
      const vary = res.headers.get("vary") ?? "";
      assert(
        vary.toLowerCase().includes("origin"),
        `CORS matrix [${origin}] ${tc.name} Vary must include Origin (got "${vary}")`,
      );
      // Drain body cleanly
      await res.arrayBuffer();
      checksPassed += 1;
    }
  }

  // Negative security check: untrusted Origin MUST NOT be reflected
  const evilOrigin = "https://untrusted.example.test";
  const evilPreflight = await fetch(`${hubBaseUrl}/api/v1/bootstrap`, {
    method: "OPTIONS",
    headers: { Origin: evilOrigin },
  });
  assertEqual(evilPreflight.status, 403, "Untrusted Origin OPTIONS preflight must return 403");
  assertEqual(
    evilPreflight.headers.get("access-control-allow-origin"),
    null,
    "Untrusted Origin must NOT receive Access-Control-Allow-Origin",
  );

  log(`CORS matrix verified (${checksPassed} allowed checks + untrusted-origin rejection).`);
}

/**
 * Evaluates ConversationHeader layout geometry inside Chromium using getBoundingClientRect().
 */
async function assertHeaderLayoutGeometry(page, label) {
  const report = await page.evaluate(() => {
    const header = document.querySelector("header.nous-chat-topbar-container");
    if (!header) {
      return { error: "ConversationHeader (header.nous-chat-topbar-container) not found" };
    }
    const headerRect = header.getBoundingClientRect();
    const titleBtn = header.querySelector("button.nous-chat-topbar-title");
    if (!titleBtn) {
      return { error: "Session title button (button.nous-chat-topbar-title) not found" };
    }
    const titleSpan = titleBtn.querySelector("span") ?? titleBtn;
    const titleRect = titleBtn.getBoundingClientRect();
    const titleSpanRect = titleSpan.getBoundingClientRect();

    const toRect = (r) => ({
      left: r.left,
      top: r.top,
      right: r.right,
      bottom: r.bottom,
      width: r.width,
      height: r.height,
    });

    const isVisible = (el) => {
      const style = window.getComputedStyle(el);
      if (style.display === "none" || style.visibility === "hidden" || Number(style.opacity) === 0) {
        return false;
      }
      const r = el.getBoundingClientRect();
      return r.width > 0.5 && r.height > 0.5;
    };

    const buttons = [...header.querySelectorAll("button")]
      .filter(isVisible)
      .map((btn, idx) => ({
        index: idx,
        label:
          btn.getAttribute("aria-label") ||
          btn.getAttribute("title") ||
          btn.textContent?.trim() ||
          `btn#${idx}`,
        className: btn.className,
        rect: toRect(btn.getBoundingClientRect()),
      }));

    // Subtitle row is the flex metadata row inside the title column (contains bot name / node / branch)
    const subtitleRows = [...header.querySelectorAll("div.nous-chat-topbar-meta")]
      .filter(isVisible)
      .map((el) => ({
        text: el.textContent?.trim() ?? "",
        rect: toRect(el.getBoundingClientRect()),
      }));

    // Right-side action container is the direct child div at the end of <header>
    const directDivs = [...header.children].filter((el) => el.tagName === "DIV");
    const rightActionContainer = directDivs[directDivs.length - 1];
    const rightButtons = rightActionContainer
      ? [...rightActionContainer.querySelectorAll("button")]
          .filter(isVisible)
          .map((btn, idx) => ({
            index: idx,
            label:
              btn.getAttribute("aria-label") ||
              btn.getAttribute("title") ||
              btn.textContent?.trim() ||
              `rightBtn#${idx}`,
            rect: toRect(btn.getBoundingClientRect()),
          }))
      : [];

    const overlaps = (a, b) => {
      const overlapW = Math.min(a.right, b.right) - Math.max(a.left, b.left);
      const overlapH = Math.min(a.bottom, b.bottom) - Math.max(a.top, b.top);
      return overlapW > 1.5 && overlapH > 1.5
        ? { overlapW: Number(overlapW.toFixed(1)), overlapH: Number(overlapH.toFixed(1)) }
        : null;
    };

    const buttonOverlaps = [];
    for (let i = 0; i < buttons.length; i += 1) {
      for (let j = i + 1; j < buttons.length; j += 1) {
        const hit = overlaps(buttons[i].rect, buttons[j].rect);
        if (hit) {
          buttonOverlaps.push({
            a: buttons[i].label,
            b: buttons[j].label,
            ...hit,
          });
        }
      }
    }

    const subtitleOverlaps = [];
    for (const sub of subtitleRows) {
      for (const btn of rightButtons) {
        const hit = overlaps(sub.rect, btn.rect);
        if (hit) {
          subtitleOverlaps.push({
            subtitle: sub.text.slice(0, 60),
            button: btn.label,
            ...hit,
          });
        }
      }
    }

    const rightOverflows = rightButtons
      .filter((b) => b.rect.right > headerRect.right + 2)
      .map((b) => ({
        button: b.label,
        buttonRight: Number(b.rect.right.toFixed(1)),
        headerRight: Number(headerRect.right.toFixed(1)),
      }));

    return {
      headerRect: toRect(headerRect),
      titleWidth: Number(titleRect.width.toFixed(1)),
      titleSpanWidth: Number(titleSpanRect.width.toFixed(1)),
      buttonCount: buttons.length,
      rightButtonCount: rightButtons.length,
      buttonOverlaps,
      subtitleOverlaps,
      rightOverflows,
    };
  });

  if (report.error) {
    throw new Error(`[${label}] ${report.error}`);
  }
  assert(
    report.titleWidth >= 40 && report.titleSpanWidth >= 40,
    `[${label}] Session title collapsed (titleWidth=${report.titleWidth}px, spanWidth=${report.titleSpanWidth}px; expected >= 40px)`,
  );
  assertEqual(
    report.buttonOverlaps.length,
    0,
    `[${label}] Header buttons overlapped: ${JSON.stringify(report.buttonOverlaps)}`,
  );
  assertEqual(
    report.subtitleOverlaps.length,
    0,
    `[${label}] Right action buttons overlapped subtitle row: ${JSON.stringify(report.subtitleOverlaps)}`,
  );
  assertEqual(
    report.rightOverflows.length,
    0,
    `[${label}] Right action buttons overflowed header right edge: ${JSON.stringify(report.rightOverflows)}`,
  );

  log(
    `Layout geometry OK [${label}]: titleWidth=${report.titleWidth}px, buttons=${report.buttonCount}, overlaps=0`,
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

  const tempPrefix = "nous-e2e-web-";
  const beforeTempEntries = snapshotNousTempEntries(tempPrefix);
  const workDir = mkdtempSync(join(tmpdir(), tempPrefix));
  const repoFixtureDir = join(workDir, "repo-fixture");
  mkdirSync(repoFixtureDir, { recursive: true });
  const sampleFilePath = join(repoFixtureDir, "README.md");
  writeFileSync(sampleFilePath, "# Nous Web E2E Fixture\n\nCross-origin preview works.\n", "utf8");

  const apiToken = "nous-e2e-web-ephemeral-token-0123456789";

  // Start ephemeral Hub on 127.0.0.1:0 serving apps/web/dist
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
    const port = info.port;
    const hubIpOrigin = `http://127.0.0.1:${port}`;
    const spaLocalhostOrigin = `http://localhost:${port}`;
    // Explicitly ensure `http://localhost:<port>` is in allowed origins alongside default loopback rules
    assert(
      hub.isOriginAllowed(spaLocalhostOrigin, `127.0.0.1:${port}`),
      `Hub must allow cross-origin ${spaLocalhostOrigin}`,
    );
    log(`Ephemeral Hub running at ${hubIpOrigin} (SPA cross-origin: ${spaLocalhostOrigin})`);

    // Connect mock node for live 200 OK file preview/raw/open responses
    const nodeId = "node-e2e-web";
    mockNode = await connectMockNode({
      wsUrl: info.wsNodeUrl,
      nodeId,
      allowedRoots: [repoFixtureDir],
      generateEd25519KeyPair,
      signChallenge,
      onRpc: async (method, params) => {
        if (method === "fs.read_preview") {
          const content = "# Nous Web E2E Fixture\n\nCross-origin preview works.\n";
          return {
            path: sampleFilePath,
            name: "README.md",
            ext: ".md",
            kind: "markdown",
            mimeType: "text/markdown",
            language: "markdown",
            size: Buffer.byteLength(content),
            mtimeMs: Date.now(),
            truncated: false,
            tooLarge: false,
            maxBytes: 2 * 1024 * 1024,
            lineCount: 3,
            content,
            ...(params.mode === "raw" ? { rawBase64: Buffer.from(content, "utf8").toString("base64") } : {}),
          };
        }
        if (method === "fs.open_external") {
          return {
            ok: true,
            opened: true,
            path: sampleFilePath,
            app: params.app === "vscode" ? "vscode" : "default",
            command: "mock-open",
          };
        }
        throw new Error(`Unexpected RPC method in mock node: ${method}`);
      },
    });

    // Seed Bot, Project, Session (with long title, branchName, and worktreePath), and Artifact
    const bot = hub.orchestrator.createBot({
      name: "E2E Cockpit Bot",
      slug: "e2e-cockpit-bot",
      defaultNodeId: nodeId,
      defaultProvider: "codex-acp",
      defaultModel: "gpt-5.4",
      defaultEffort: "medium",
      permissionPolicy: "L1",
      homeDir: repoFixtureDir,
    });
    const project = hub.orchestrator.createProject({
      name: "Nous E2E Repo",
      nodeId,
      repoPath: repoFixtureDir,
      defaultBranch: "main",
    });
    const session = hub.orchestrator.createSession({
      botId: bot.id,
      nodeId,
      projectId: project.id,
      title: "Cross-Origin E2E Verification & Multi-Viewport Header Layout Guard Session",
      branchName: "feat/e2e-harness-and-test-instance-mode",
      worktreePath: repoFixtureDir,
    });
    const siblingSession = hub.orchestrator.createSession({
      botId: bot.id,
      nodeId,
      projectId: project.id,
      title: "Background Sibling Streaming Session",
    });

    // Seed 3 rich completed turns with fenced code blocks (<pre>) and Markdown <table>s
    // so .nous-stage-scroll is genuinely scrollable for MutationObserver DOM-churn & scroll-drift verification.
    for (let t = 1; t <= 3; t += 1) {
      const submitted = hub.orchestrator.submitTurn({
        callerId: "owner",
        requestId: `e2e-seed-turn-${t}`,
        sessionId: session.id,
        cwd: repoFixtureDir,
        userPrompt: `Turn ${t}: render a multi-line code block and table for scroll stability verification.`,
        permissionLevel: "L1",
      });
      const mdBody = [
        `### Turn ${t} Report`,
        "",
        "```ts",
        `export function verifyScrollStabilityTurn${t}(items: number[]): number {`,
        "  const total = items.reduce((acc, n) => acc + n, 0);",
        `  console.log("turn-${t}", total);`,
        "  return total;",
        "}",
        "```",
        "",
        "| Metric | Value | Status |",
        "| --- | --- | --- |",
        `| Turn | #${t} | PASS |`,
        `| RemovedPre | 0 | Stable |`,
        `| RemovedTable | 0 | Stable |`,
        "",
        `Summary paragraph for turn ${t} to ensure rich vertical height inside the conversation stage.`,
      ].join("\n");
      hub.orchestrator.ingestTurnEvent({
        sessionId: session.id,
        runId: submitted.runId,
        generation: submitted.generation,
        event: {
          type: "assistant_final",
          finalText: mdBody,
          stopReason: "end_turn",
          timestamp: Date.now(),
        },
      });
    }

    // Upload a real artifact via Hub API for signed /api/v1/artifacts/:id CORS checks
    const artifactUpload = await fetch(`${hubIpOrigin}/api/v1/artifacts`, {
      method: "POST",
      headers: {
        authorization: `Bearer ${apiToken}`,
        "content-type": "text/plain",
        "x-session-id": session.id,
      },
      body: "Nous E2E artifact payload",
    });
    assertEqual(artifactUpload.status, 201, "Artifact upload must return 201");
    const artifactData = await artifactUpload.json();

    // 1. Verify full Cross-Origin CORS Matrix across all 3 origins
    await verifyCorsMatrix({
      hubBaseUrl: hubIpOrigin,
      apiToken,
      sessionId: session.id,
      allowedFilePath: sampleFilePath,
      artifactId: artifactData.artifact.id,
      artifactToken: artifactData.token,
      allowedOrigins: [
        "nous-app://localhost",
        "http://tauri.localhost",
        spaLocalhostOrigin,
      ],
    });

    // 2. Launch real Chromium via playwright-core
    log("Launching headless Chromium for real Cockpit SPA verification...");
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

    const context = await browser.newContext({
      viewport: { width: 1280, height: 800 },
    });
    const page = await context.newPage();

    const pageErrors = [];
    const consoleErrors = [];
    const corsOrNetworkErrors = [];
    let authenticated = false;

    page.on("pageerror", (err) => {
      pageErrors.push(err instanceof Error ? err.message : String(err));
    });
    page.on("console", (msg) => {
      if (msg.type() === "error") {
        const text = msg.text();
        // Always record CORS errors immediately even pre-auth
        if (/cors|access-control-allow-origin|blocked by cors/i.test(text)) {
          corsOrNetworkErrors.push(`console: ${text}`);
        } else if (authenticated) {
          consoleErrors.push(text);
        } else if (!/401\s*\(unauthorized\)/i.test(text)) {
          consoleErrors.push(text);
        }
      }
    });
    page.on("requestfailed", (req) => {
      const failure = req.failure()?.errorText ?? "unknown";
      // Ignore intentional aborts on route switches/unload
      if (failure === "net::ERR_ABORTED") return;
      corsOrNetworkErrors.push(`requestfailed ${req.method()} ${req.url()}: ${failure}`);
    });

    // Track POST /turns requests to verify CJK IME guard does NOT submit
    const turnSubmissions = [];
    page.on("request", (req) => {
      if (req.method() === "POST" && /\/api\/v1\/sessions\/[^/]+\/turns\b/.test(req.url())) {
        turnSubmissions.push(req.url());
      }
    });

    // Pre-configure SPA (loaded from http://localhost:<port>) to connect cross-origin to http://127.0.0.1:<port>
    await page.addInitScript((targetHubUrl) => {
      window.localStorage.setItem("nous_hub_base_url", targetHubUrl);
    }, hubIpOrigin);

    log(`Opening Cockpit SPA from cross-origin ${spaLocalhostOrigin} -> Hub ${hubIpOrigin}...`);
    await page.goto(`${spaLocalhostOrigin}/#/sessions/${encodeURIComponent(session.id)}`, {
      waitUntil: "domcontentloaded",
    });

    // Authenticate through the real ConnectHubScreen form (cross-origin fetch!)
    const tokenInput = page.locator("#connect-hub-token");
    await tokenInput.waitFor({ state: "visible", timeout: 15_000 });
    const hubUrlInput = page.locator("#connect-hub-url");
    assertEqual(
      await hubUrlInput.inputValue(),
      hubIpOrigin,
      "ConnectHubScreen should prefill cross-origin Hub URL",
    );
    await tokenInput.fill(apiToken);
    authenticated = true;
    await page.locator('form button[type="submit"]').click();

    // Wait for session header and composer textarea to render after cross-origin bootstrap
    await page.locator("header.nous-chat-topbar-container").waitFor({ state: "visible", timeout: 15_000 });
    const composer = page.locator("#turn-prompt-input");
    await composer.waitFor({ state: "visible", timeout: 15_000 });
    // Let layout and WebSocket settle briefly
    await page.waitForTimeout(300);

    // 3. In-browser cross-origin fetch check directly inside Chromium's CORS engine
    log("Running in-browser cross-origin fetch() checks inside Chromium...");
    const browserCorsResults = await page.evaluate(
      async ({ hubUrl, token, sid, filePath, artId, artTok }) => {
        const hdrs = { Authorization: `Bearer ${token}` };
        const enc = encodeURIComponent(filePath);
        const targets = [
          { name: "bootstrap", url: `${hubUrl}/api/v1/bootstrap`, init: { headers: hdrs } },
          { name: "files/preview", url: `${hubUrl}/api/v1/sessions/${sid}/files/preview?path=${enc}`, init: { headers: hdrs } },
          { name: "files/raw", url: `${hubUrl}/api/v1/sessions/${sid}/files/raw?path=${enc}`, init: { headers: hdrs } },
          {
            name: "files/open",
            url: `${hubUrl}/api/v1/sessions/${sid}/files/open`,
            init: {
              method: "POST",
              headers: { ...hdrs, "Content-Type": "application/json" },
              body: JSON.stringify({ path: filePath, app: "default" }),
            },
          },
          { name: "artifacts", url: `${hubUrl}/api/v1/artifacts/${artId}?token=${encodeURIComponent(artTok)}`, init: {} },
          { name: "web-bundle/manifest", url: `${hubUrl}/api/v1/web-bundle/manifest`, init: { headers: hdrs } },
          { name: "web-bundle/file", url: `${hubUrl}/api/v1/web-bundle/file?path=index.html`, init: { headers: hdrs } },
        ];
        const out = [];
        for (const t of targets) {
          const res = await fetch(t.url, t.init);
          out.push({ name: t.name, status: res.status, ok: res.ok });
        }
        return out;
      },
      {
        hubUrl: hubIpOrigin,
        token: apiToken,
        sid: session.id,
        filePath: sampleFilePath,
        artId: artifactData.artifact.id,
        artTok: artifactData.token,
      },
    );
    for (const r of browserCorsResults) {
      assertEqual(r.status, 200, `In-browser cross-origin fetch ${r.name} must return 200`);
    }
    log("In-browser Chromium cross-origin fetches all returned 200 OK.");

    // 4. CJK IME Composition Guard test (`compositionstart` -> `Enter` does NOT submit)
    log("Testing CJK IME composition guard on #turn-prompt-input...");
    await composer.click();
    await composer.evaluate((el) => {
      const textarea = el;
      textarea.focus();
      textarea.dispatchEvent(new CompositionEvent("compositionstart", { bubbles: true, data: "" }));
      const nativeSetter = Object.getOwnPropertyDescriptor(
        window.HTMLTextAreaElement.prototype,
        "value",
      )?.set;
      nativeSetter?.call(textarea, "你好世界");
      textarea.dispatchEvent(new Event("input", { bubbles: true }));
      textarea.dispatchEvent(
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
      turnSubmissions.length,
      0,
      "CJK IME compositionstart -> Enter MUST NOT submit a turn",
    );
    assertEqual(
      await composer.inputValue(),
      "你好世界",
      "Composer value must remain intact after composing Enter",
    );

    // Also test Safari/WKWebView post-compositionend ghost Enter (within 80ms guard window)
    await composer.evaluate((el) => {
      el.dispatchEvent(new CompositionEvent("compositionend", { bubbles: true, data: "你好世界" }));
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
      turnSubmissions.length,
      0,
      "Immediate post-compositionend ghost Enter MUST NOT submit a turn",
    );
    log("CJK IME composition guard verified (0 premature submissions).");

    // 5. Multi-Viewport Layout Geometry Checks: 1280x800 and 1440x900, Inspector closed AND open
    const viewports = [
      { width: 1280, height: 800, tag: "1280x800" },
      { width: 1440, height: 900, tag: "1440x900" },
    ];

    for (const vp of viewports) {
      await page.setViewportSize({ width: vp.width, height: vp.height });
      await page.waitForTimeout(200);

      // Ensure Inspector is closed first
      const closeBtn = page.locator('button[aria-label="收起右侧抽屉"]');
      if (await closeBtn.isVisible().catch(() => false)) {
        await closeBtn.click();
        await page.waitForTimeout(200);
      }

      await assertHeaderLayoutGeometry(page, `${vp.tag} inspector=closed`);
      if (screenshotDir) {
        await page.screenshot({
          path: join(screenshotDir, `cockpit-${vp.tag}-inspector-closed.png`),
        });
      }

      // Open RightInspector via the header `速览` button
      const openInspectorBtn = page.locator('button[aria-label="查看速览"]');
      await openInspectorBtn.waitFor({ state: "visible", timeout: 5_000 });
      await openInspectorBtn.click();
      await page.locator('[aria-label="右侧检视器标签页"]').waitFor({ state: "visible", timeout: 5_000 });
      await page.waitForTimeout(200);

      await assertHeaderLayoutGeometry(page, `${vp.tag} inspector=open`);
      if (screenshotDir) {
        await page.screenshot({
          path: join(screenshotDir, `cockpit-${vp.tag}-inspector-open.png`),
        });
      }

      // Close RightInspector cleanly
      await closeBtn.click();
      await page.waitForTimeout(150);
    }

    // 5b. Live MutationObserver Scroll & Idle DOM Stability Check (0 pre/table unmount/remount, 0px scroll drift)
    log("Running live Chromium MutationObserver scroll & idle DOM stability check...");
    await page.locator(".nous-codeblock").first().waitFor({ state: "visible", timeout: 10_000 });
    await page.locator('[data-testid="md-table-wrap"]').first().waitFor({ state: "visible", timeout: 10_000 });

    const scrollSetup = await page.evaluate(() => {
      const scroller = document.querySelector(".nous-stage-scroll");
      if (!scroller) throw new Error("Missing .nous-stage-scroll");
      const maxScroll = Math.max(0, scroller.scrollHeight - scroller.clientHeight);
      const targetTop = Math.min(220, Math.floor(maxScroll / 2));
      scroller.scrollTop = targetTop;
      const beforeTop = scroller.scrollTop;
      const counts = { removedPre: 0, addedPre: 0, removedTable: 0, addedTable: 0 };
      const countTag = (node, tag) => {
        if (!(node instanceof Element)) return 0;
        let n = node.tagName.toLowerCase() === tag ? 1 : 0;
        n += node.querySelectorAll(tag).length;
        return n;
      };
      const obs = new MutationObserver((records) => {
        for (const rec of records) {
          for (const node of rec.removedNodes) {
            counts.removedPre += countTag(node, "pre");
            counts.removedTable += countTag(node, "table");
          }
          for (const node of rec.addedNodes) {
            counts.addedPre += countTag(node, "pre");
            counts.addedTable += countTag(node, "table");
          }
        }
      });
      obs.observe(scroller, { childList: true, subtree: true });
      window.__nousScrollStabilityCheck = { obs, counts, beforeTop, scroller };
      return {
        beforeTop,
        scrollHeight: scroller.scrollHeight,
        clientHeight: scroller.clientHeight,
        preCount: scroller.querySelectorAll("pre").length,
        tableCount: scroller.querySelectorAll("table").length,
      };
    });
    assert(scrollSetup.preCount >= 3, `Expected >=3 <pre> blocks, got ${scrollSetup.preCount}`);
    assert(scrollSetup.tableCount >= 3, `Expected >=3 <table> blocks, got ${scrollSetup.tableCount}`);
    assert(scrollSetup.beforeTop > 0, `Expected scrollable mid-offset > 0, got ${scrollSetup.beforeTop}`);

    // Pump 20 real background WS streaming deltas for siblingSession + 5 node heartbeats!
    for (let i = 0; i < 20; i += 1) {
      hub.eventBus.emitDelta({
        sessionId: siblingSession.id,
        runId: "run_bg_sibling",
        generation: 1,
        delta:
          i % 2 === 0
            ? { kind: "text_delta", text: `sibling chunk ${i} ` }
            : { kind: "thinking_delta", text: `thinking ${i} ` },
        timestamp: Date.now(),
      });
      if (i % 4 === 0 && mockNode?.ws?.readyState === 1) {
        mockNode.ws.send(
          JSON.stringify({
            jsonrpc: "2.0",
            priority: "normal",
            method: "node.heartbeat",
            params: {
              nodeId,
              timestamp: Date.now(),
              cpuLoadPct: 10 + i,
              memoryUsedMb: 1024 + i * 10,
            },
          }),
        );
      }
      await page.waitForTimeout(25);
    }
    await page.waitForTimeout(350);

    const stabilityResult = await page.evaluate(() => {
      const state = window.__nousScrollStabilityCheck;
      state.obs.disconnect();
      const afterTop = state.scroller.scrollTop;
      delete window.__nousScrollStabilityCheck;
      return {
        ...state.counts,
        beforeTop: state.beforeTop,
        afterTop,
        scrollDriftPx: Math.abs(afterTop - state.beforeTop),
      };
    });
    assertEqual(stabilityResult.removedPre, 0, `Expected 0 removed <pre>, got ${JSON.stringify(stabilityResult)}`);
    assertEqual(stabilityResult.addedPre, 0, `Expected 0 added <pre>, got ${JSON.stringify(stabilityResult)}`);
    assertEqual(stabilityResult.removedTable, 0, `Expected 0 removed <table>, got ${JSON.stringify(stabilityResult)}`);
    assertEqual(stabilityResult.addedTable, 0, `Expected 0 added <table>, got ${JSON.stringify(stabilityResult)}`);
    assertEqual(stabilityResult.scrollDriftPx, 0, `Expected 0px scroll drift, got ${JSON.stringify(stabilityResult)}`);
    log("MutationObserver stability verified: 0 removed/added <pre>/<table>, 0px scroll drift.");

    // 5c. Trackpad Pinch-Zoom Guard Verification (prevented globally, allowed inside [data-allow-pinch-zoom="true"])
    const pinchResult = await page.evaluate(() => {
      const stage = document.querySelector(".nous-stage-scroll");
      if (!stage) throw new Error("Missing .nous-stage-scroll");

      const wheelPinch = new WheelEvent("wheel", {
        ctrlKey: true,
        deltaY: -12,
        bubbles: true,
        cancelable: true,
      });
      stage.dispatchEvent(wheelPinch);

      const wheelNormal = new WheelEvent("wheel", {
        ctrlKey: false,
        deltaY: 24,
        bubbles: true,
        cancelable: true,
      });
      stage.dispatchEvent(wheelNormal);

      const gestureStart = new Event("gesturestart", { bubbles: true, cancelable: true });
      stage.dispatchEvent(gestureStart);

      const optInBox = document.createElement("div");
      optInBox.setAttribute("data-allow-pinch-zoom", "true");
      const optInChild = document.createElement("div");
      optInBox.appendChild(optInChild);
      document.body.appendChild(optInBox);

      const optInWheel = new WheelEvent("wheel", {
        ctrlKey: true,
        deltaY: -12,
        bubbles: true,
        cancelable: true,
      });
      optInChild.dispatchEvent(optInWheel);

      const optInGesture = new Event("gesturestart", { bubbles: true, cancelable: true });
      optInChild.dispatchEvent(optInGesture);

      optInBox.remove();
      return {
        stageWheelPinchPrevented: wheelPinch.defaultPrevented,
        stageWheelNormalPrevented: wheelNormal.defaultPrevented,
        stageGesturePrevented: gestureStart.defaultPrevented,
        optInWheelPinchPrevented: optInWheel.defaultPrevented,
        optInGesturePrevented: optInGesture.defaultPrevented,
      };
    });
    assertEqual(pinchResult.stageWheelPinchPrevented, true, "Pinch wheel (ctrlKey=true) must be prevented on stage");
    assertEqual(pinchResult.stageWheelNormalPrevented, false, "Normal wheel (ctrlKey=false) must NOT be prevented");
    assertEqual(pinchResult.stageGesturePrevented, true, "gesturestart must be prevented on stage");
    assertEqual(pinchResult.optInWheelPinchPrevented, false, "Pinch wheel inside [data-allow-pinch-zoom='true'] must be allowed");
    assertEqual(pinchResult.optInGesturePrevented, false, "gesturestart inside [data-allow-pinch-zoom='true'] must be allowed");
    log("Trackpad pinch-zoom guard verified in live Chromium.");

    // 6. Assert ZERO pageerror, console.error, or CORS/network errors
    assertEqual(
      pageErrors.length,
      0,
      `Unexpected browser pageerror(s): ${JSON.stringify(pageErrors)}`,
    );
    assertEqual(
      consoleErrors.length,
      0,
      `Unexpected browser console.error(s): ${JSON.stringify(consoleErrors)}`,
    );
    assertEqual(
      corsOrNetworkErrors.length,
      0,
      `Unexpected CORS/network error(s): ${JSON.stringify(corsOrNetworkErrors)}`,
    );

    if (screenshotDir) {
      log(`Saved screenshots under ${screenshotDir}`);
    }
    log("PASS: Cross-Origin Web & Multi-Viewport Layout Geometry E2E succeeded.");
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
  console.error(`[${SUITE}] FAIL:`, err instanceof Error ? err.stack || err.message : String(err));
  process.exit(1);
});
