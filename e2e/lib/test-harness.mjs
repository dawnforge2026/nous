/**
 * Reusable Black-Box E2E Test Harness for Nous
 *
 * Eliminates repetitive Hub bootstrapping, auth token plumbing, SQLite/REST data seeding,
 * Chromium launch/error-collector setup, and multi-viewport layout geometry checks across
 * QA and feature E2E scripts.
 *
 * Built on `e2e/helpers.mjs` with zero ambient `NOUS_*` leakage and guaranteed clean teardown.
 */
import { spawn } from "node:child_process";
import { randomBytes, randomUUID } from "node:crypto";
import { existsSync, mkdirSync, mkdtempSync } from "node:fs";
import { createServer } from "node:net";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { fileURLToPath } from "node:url";
import { chromium } from "playwright-core";
import {
  assert,
  assertEqual,
  buildIsolatedEnv,
  discoverChromiumExecutable,
  ensureDir,
  HUB_DIST_ENTRY,
  rmDirWithRetry,
  stopChildProcess,
  WEB_DIST_DIR,
} from "../helpers.mjs";

const __dirname = dirname(fileURLToPath(import.meta.url));
const EPHEMERAL_HUB_RUNNER = resolve(__dirname, "ephemeral-hub-runner.mjs");

export const DEFAULT_E2E_VIEWPORTS = Object.freeze([
  Object.freeze({ width: 1280, height: 800, tag: "1280x800" }),
  Object.freeze({ width: 1440, height: 900, tag: "1440x900" }),
]);

/**
 * Allocates an ephemeral free TCP port on `host` by binding port 0 and closing immediately.
 */
export async function allocateFreePort(host = "127.0.0.1") {
  return new Promise((resolvePromise, rejectPromise) => {
    const server = createServer();
    server.unref();
    server.once("error", rejectPromise);
    server.listen(0, host, () => {
      const addr = server.address();
      const port = typeof addr === "object" && addr ? addr.port : 0;
      server.close((closeErr) => {
        if (closeErr) {
          rejectPromise(closeErr);
          return;
        }
        if (!port || port <= 0) {
          rejectPromise(new Error("Failed to allocate an ephemeral free TCP port"));
          return;
        }
        resolvePromise(port);
      });
    });
  });
}

async function waitForHubStartupLine(child, timeoutMs) {
  return new Promise((resolvePromise, rejectPromise) => {
    let stdoutBuf = "";
    let stderrBuf = "";
    let settled = false;

    const timer = setTimeout(() => {
      if (settled) return;
      settled = true;
      cleanup();
      rejectPromise(
        new Error(
          `Ephemeral Hub failed to emit startup marker within ${timeoutMs}ms.\nSTDOUT:\n${stdoutBuf}\nSTDERR:\n${stderrBuf}`,
        ),
      );
    }, timeoutMs);

    const onStdout = (chunk) => {
      stdoutBuf += chunk.toString("utf8");
      const lines = stdoutBuf.split(/\r?\n/);
      stdoutBuf = lines.pop() ?? "";
      for (const line of lines) {
        const trimmed = line.trim();
        if (!trimmed.startsWith("{")) continue;
        try {
          const parsed = JSON.parse(trimmed);
          if (parsed.status === "hub_started" && typeof parsed.port === "number" && parsed.port > 0) {
            if (!settled) {
              settled = true;
              clearTimeout(timer);
              cleanup();
              resolvePromise(parsed);
            }
            return;
          }
        } catch {
          // ignore non-JSON log lines
        }
      }
    };

    const onStderr = (chunk) => {
      stderrBuf += chunk.toString("utf8");
    };

    const onExit = (code, signal) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      cleanup();
      rejectPromise(
        new Error(
          `Ephemeral Hub exited prematurely (code=${code}, signal=${signal}).\nSTDOUT:\n${stdoutBuf}\nSTDERR:\n${stderrBuf}`,
        ),
      );
    };

    const onError = (err) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      cleanup();
      rejectPromise(err);
    };

    const cleanup = () => {
      child.stdout?.off("data", onStdout);
      child.stderr?.off("data", onStderr);
      child.off("exit", onExit);
      child.off("error", onError);
    };

    child.stdout?.on("data", onStdout);
    child.stderr?.on("data", onStderr);
    child.once("exit", onExit);
    child.once("error", onError);
  });
}

async function waitForHealth200(hubUrl, timeoutMs) {
  const deadline = Date.now() + timeoutMs;
  let lastError = "unknown";
  while (Date.now() < deadline) {
    try {
      const res = await fetch(`${hubUrl}/health`, {
        signal: AbortSignal.timeout(2_000),
      });
      if (res.status === 200) {
        const body = await res.json().catch(() => null);
        if (body && body.ok === true) {
          return body;
        }
        lastError = `unexpected /health body: ${JSON.stringify(body)}`;
      } else {
        lastError = `HTTP ${res.status}`;
      }
    } catch (err) {
      lastError = err instanceof Error ? err.message : String(err);
    }
    await new Promise((r) => setTimeout(r, 80));
  }
  throw new Error(`Ephemeral Hub /health did not return 200 OK within ${timeoutMs}ms (last: ${lastError})`);
}

/**
 * Starts an isolated ephemeral compiled Hub (`apps/hub/dist`) on a free random port with
 * ambient `NOUS_*` environment variables stripped via `buildIsolatedEnv`.
 *
 * Returns `{ hubUrl, altOriginUrl, port, token, profileDir, dbPath, apiFetch, seedBot, seedSession, seedEvents, stop }`.
 */
export async function startEphemeralHub(options = {}) {
  if (!existsSync(HUB_DIST_ENTRY)) {
    throw new Error(
      `Compiled Hub entrypoint not found at ${HUB_DIST_ENTRY}. Run \`pnpm --filter @nous/hub... build\` first.`,
    );
  }

  const host = options.host ?? "127.0.0.1";
  const port = typeof options.port === "number" ? options.port : await allocateFreePort(host);
  const token =
    options.token ?? `nous-e2e-harness-${randomBytes(12).toString("hex")}`;
  const tempPrefix = options.tempPrefix ?? "nous-e2e-harness-";
  const startupTimeoutMs = options.startupTimeoutMs ?? 15_000;
  const allowedOrigins = options.allowedOrigins ?? [
    "nous-app://localhost",
    "http://tauri.localhost",
  ];

  const resolvedWebDistDir =
    options.webDistDir === null
      ? undefined
      : options.webDistDir
        ? resolve(options.webDistDir)
        : existsSync(join(WEB_DIST_DIR, "index.html"))
          ? WEB_DIST_DIR
          : undefined;

  const profileDir = mkdtempSync(join(tmpdir(), tempPrefix));
  const dbPath = join(profileDir, "hub.sqlite");
  const artifactDir = join(profileDir, "artifacts");
  const knowledgeDir = join(profileDir, "knowledge");
  mkdirSync(artifactDir, { recursive: true });
  mkdirSync(knowledgeDir, { recursive: true });

  const childEnv = buildIsolatedEnv({
    ...(options.envOverrides ?? {}),
  });

  const child = spawn(process.execPath, [EPHEMERAL_HUB_RUNNER], {
    env: childEnv,
    stdio: ["pipe", "pipe", "pipe"],
    windowsHide: true,
  });

  // Safety net: ensure no orphan Hub process survives if caller crashes before stop()
  const onProcessExit = () => {
    if (child.exitCode === null && child.signalCode === null) {
      try {
        child.kill("SIGKILL");
      } catch {
        // ignore
      }
    }
  };
  process.once("exit", onProcessExit);

  let stopped = false;
  const stop = async () => {
    if (stopped) return;
    stopped = true;
    process.off("exit", onProcessExit);
    try {
      await stopChildProcess(child);
    } finally {
      rmDirWithRetry(profileDir);
    }
  };

  try {
    const runnerConfig = {
      hubDistEntry: HUB_DIST_ENTRY,
      host,
      port,
      dbPath,
      artifactDir,
      knowledgeDir,
      ...(resolvedWebDistDir ? { webDistDir: resolvedWebDistDir } : {}),
      token,
      allowedOrigins,
      allowAutoEnroll: options.allowAutoEnroll ?? true,
      requireNodeEnrollToken: options.requireNodeEnrollToken ?? false,
    };

    const startupPromise = waitForHubStartupLine(child, startupTimeoutMs);
    child.stdin.end(JSON.stringify(runnerConfig));

    const started = await startupPromise;
    const actualPort = started.port;
    const hubUrl = `http://${host}:${actualPort}`;
    const altOriginUrl = `http://localhost:${actualPort}`;

    await waitForHealth200(hubUrl, startupTimeoutMs);

    // Drain ongoing stdout/stderr after readiness so pipe buffers never backpressure
    child.stdout?.resume();
    child.stderr?.resume();

    let botSeq = 0;
    let defaultBotId = null;
    const hostPlatform =
      process.platform === "win32" ? "win32" : process.platform === "darwin" ? "darwin" : "linux";
    const hostArch = process.arch === "arm64" ? "arm64" : "x64";

    const ensureSeededNode = (nodeId) => {
      const db = new DatabaseSync(dbPath);
      try {
        db.exec("PRAGMA busy_timeout = 5000;");
        db.prepare(
          `INSERT OR IGNORE INTO nodes
            (id, name, platform, arch, public_key, status, capabilities, allowed_roots, last_heartbeat, meta_json)
           VALUES (?, ?, ?, ?, ?, 'online', ?, ?, ?, '{}')`,
        ).run(
          nodeId,
          `E2E Harness Node (${nodeId})`,
          hostPlatform,
          hostArch,
          `harness-ed25519-${nodeId}`,
          JSON.stringify({
            acpProviders: ["codex-acp"],
            herdrCore: false,
            agentBrowser: false,
            osSandbox: "none",
            cow: "none",
          }),
          JSON.stringify([profileDir]),
          Date.now(),
        );
      } finally {
        db.close();
      }
    };

    const apiFetch = async (reqPath, init = {}) => {
      const { auth = true, headers: rawHeaders, body: rawBody, ...restInit } = init;
      const headers = new Headers(rawHeaders ?? {});
      if (auth !== false && !headers.has("authorization")) {
        headers.set("authorization", `Bearer ${token}`);
      }
      let body = rawBody;
      if (
        body !== undefined &&
        body !== null &&
        typeof body === "object" &&
        !(body instanceof Uint8Array) &&
        !(body instanceof ArrayBuffer) &&
        !(body instanceof FormData) &&
        !(body instanceof URLSearchParams) &&
        !(body instanceof Blob)
      ) {
        if (!headers.has("content-type")) {
          headers.set("content-type", "application/json");
        }
        body = JSON.stringify(body);
      } else if (typeof body === "string" && !headers.has("content-type")) {
        headers.set("content-type", "application/json");
      }

      const url = /^https?:\/\//i.test(reqPath)
        ? reqPath
        : `${hubUrl}${reqPath.startsWith("/") ? reqPath : `/${reqPath}`}`;

      return fetch(url, {
        ...restInit,
        headers,
        ...(body !== undefined ? { body } : {}),
      });
    };

    const seedBot = async (opts = {}) => {
      botSeq += 1;
      const suffix = `${botSeq}-${randomBytes(3).toString("hex")}`;
      const defaultNodeId = opts.defaultNodeId ?? "node-e2e-harness";
      ensureSeededNode(defaultNodeId);
      const payload = {
        name: opts.name ?? `E2E Harness Bot ${botSeq}`,
        slug: opts.slug ?? `e2e-harness-bot-${suffix}`,
        defaultNodeId,
        defaultProvider: opts.defaultProvider ?? "codex-acp",
        defaultModel: opts.defaultModel ?? "gpt-5.4",
        defaultEffort: opts.defaultEffort ?? "medium",
        permissionPolicy: opts.permissionPolicy ?? "L1",
        homeDir: opts.homeDir ?? profileDir,
        ...opts,
      };
      const res = await apiFetch("/api/v1/bots", {
        method: "POST",
        body: payload,
      });
      const text = await res.text();
      assertEqual(
        res.status,
        201,
        `seedBot POST /api/v1/bots failed with ${res.status}: ${text}`,
      );
      const parsed = JSON.parse(text);
      if (!defaultBotId && parsed.bot?.id) {
        defaultBotId = parsed.bot.id;
      }
      return parsed.bot;
    };

    const seedEvents = (sessionId, events = []) => {
      assert(
        typeof sessionId === "string" && sessionId.trim().length > 0,
        "seedEvents requires a non-empty sessionId",
      );
      assert(Array.isArray(events), "seedEvents requires an array of events");
      if (events.length === 0) return [];

      const db = new DatabaseSync(dbPath);
      try {
        db.exec("PRAGMA busy_timeout = 5000;");
        const insertStmt = db.prepare(
          `INSERT INTO session_events
            (event_id, session_id, turn_index, generation, kind, payload_json, duration_ms, superseded, created_at)
           VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)`,
        );
        const updateSessionStmt = db.prepare(
          `UPDATE sessions
             SET updated_at = CASE WHEN updated_at < ? THEN ? ELSE updated_at END,
                 turn_count = CASE WHEN turn_count < ? THEN ? ELSE turn_count END
           WHERE id = ?`,
        );

        const baseNow = Date.now();
        const inserted = [];
        let maxCreatedAt = baseNow;
        let maxTurnIndex = 0;

        db.exec("BEGIN IMMEDIATE");
        try {
          for (let i = 0; i < events.length; i += 1) {
            const ev = events[i] ?? {};
            const eventId =
              typeof ev.eventId === "string" && ev.eventId.trim()
                ? ev.eventId.trim()
                : `ev_${randomUUID().replaceAll("-", "").slice(0, 12)}`;
            const turnIndex =
              typeof ev.turnIndex === "number" && Number.isInteger(ev.turnIndex)
                ? ev.turnIndex
                : 1;
            const generation =
              typeof ev.generation === "number" && Number.isInteger(ev.generation)
                ? ev.generation
                : 1;
            const kind = typeof ev.kind === "string" && ev.kind.trim() ? ev.kind.trim() : "user_msg";
            const payload =
              ev.payload !== undefined
                ? ev.payload
                : typeof ev.text === "string"
                  ? kind === "assistant_final"
                    ? { finalText: ev.text }
                    : { text: ev.text }
                  : {};
            const durationMs =
              typeof ev.durationMs === "number" && Number.isFinite(ev.durationMs)
                ? Math.round(ev.durationMs)
                : null;
            const superseded = ev.superseded ? 1 : 0;
            const createdAt =
              typeof ev.createdAt === "number" && Number.isFinite(ev.createdAt)
                ? Math.round(ev.createdAt)
                : baseNow + i;

            const info = insertStmt.run(
              eventId,
              sessionId,
              turnIndex,
              generation,
              kind,
              JSON.stringify(payload),
              durationMs,
              superseded,
              createdAt,
            );
            if (createdAt > maxCreatedAt) maxCreatedAt = createdAt;
            if (turnIndex > maxTurnIndex) maxTurnIndex = turnIndex;

            inserted.push({
              seq: Number(info.lastInsertRowid),
              eventId,
              sessionId,
              turnIndex,
              generation,
              kind,
              payload,
              durationMs,
              superseded: Boolean(superseded),
              createdAt,
            });
          }

          updateSessionStmt.run(
            maxCreatedAt,
            maxCreatedAt,
            maxTurnIndex,
            maxTurnIndex,
            sessionId,
          );
          db.exec("COMMIT");
        } catch (err) {
          db.exec("ROLLBACK");
          throw err;
        }

        return inserted;
      } finally {
        db.close();
      }
    };

    const seedSession = async (opts = {}) => {
      const { events: initialEvents, ...sessionOpts } = opts;
      if (typeof sessionOpts.nodeId === "string" && sessionOpts.nodeId.trim()) {
        ensureSeededNode(sessionOpts.nodeId.trim());
      }
      let botId = sessionOpts.botId;
      if (!botId) {
        if (!defaultBotId) {
          const defaultBot = await seedBot();
          defaultBotId = defaultBot.id;
        }
        botId = defaultBotId;
      }
      const payload = {
        botId,
        title: sessionOpts.title ?? "E2E Harness Session",
        ...sessionOpts,
      };
      const res = await apiFetch("/api/v1/sessions", {
        method: "POST",
        body: payload,
      });
      const text = await res.text();
      assertEqual(
        res.status,
        201,
        `seedSession POST /api/v1/sessions failed with ${res.status}: ${text}`,
      );
      const parsed = JSON.parse(text);
      const session = parsed.session;
      if (Array.isArray(initialEvents) && initialEvents.length > 0) {
        seedEvents(session.id, initialEvents);
      }
      return session;
    };

    return {
      hubUrl,
      altOriginUrl,
      port: actualPort,
      token,
      profileDir,
      dbPath,
      apiFetch,
      seedBot,
      seedSession,
      seedEvents,
      stop,
    };
  } catch (err) {
    await stop();
    throw err;
  }
}

/**
 * Launches a real headless Chromium browser via `playwright-core` using `discoverChromiumExecutable()`
 * with automatic `consoleErrors`, `pageErrors`, and `failedRequests` collectors and clean `close()`.
 */
export async function launchE2eBrowser(options = {}) {
  const chromeInfo = discoverChromiumExecutable();
  const viewport = options.viewport ?? { width: 1280, height: 800 };
  const headless = options.headless ?? true;
  const ignorePreAuth401 = options.ignorePreAuth401 ?? true;
  const includeAbortedRequests = options.includeAbortedRequests ?? false;
  const args = options.args ?? [
    "--no-sandbox",
    "--disable-setuid-sandbox",
    "--disable-dev-shm-usage",
    "--disable-gpu",
  ];

  const browser = await chromium.launch({
    executablePath: chromeInfo.executablePath,
    headless,
    args,
  });

  let closed = false;
  let context = null;

  try {
    context = await browser.newContext({
      viewport,
      ...(options.contextOptions ?? {}),
    });
    const page = await context.newPage();

    if (options.hubUrl) {
      await page.addInitScript((targetHubUrl) => {
        window.localStorage.setItem("nous_hub_base_url", targetHubUrl);
      }, options.hubUrl);
    }

    const consoleErrors = [];
    const pageErrors = [];
    const failedRequests = [];

    page.on("pageerror", (err) => {
      pageErrors.push(err instanceof Error ? err.message : String(err));
    });

    page.on("console", (msg) => {
      if (msg.type() !== "error") return;
      const text = msg.text();
      if (
        ignorePreAuth401 &&
        !/cors|access-control-allow-origin|blocked by cors/i.test(text) &&
        /401\s*\(unauthorized\)/i.test(text)
      ) {
        return;
      }
      consoleErrors.push(text);
    });

    page.on("requestfailed", (req) => {
      const failure = req.failure()?.errorText ?? "unknown";
      if (!includeAbortedRequests && failure === "net::ERR_ABORTED") {
        return;
      }
      failedRequests.push(`${req.method()} ${req.url()}: ${failure}`);
    });

    const resetErrors = () => {
      consoleErrors.length = 0;
      pageErrors.length = 0;
      failedRequests.length = 0;
    };

    const assertNoErrors = (label = "e2e-browser") => {
      assertEqual(
        pageErrors.length,
        0,
        `[${label}] Unexpected browser pageerror(s): ${JSON.stringify(pageErrors)}`,
      );
      assertEqual(
        consoleErrors.length,
        0,
        `[${label}] Unexpected browser console.error(s): ${JSON.stringify(consoleErrors)}`,
      );
      assertEqual(
        failedRequests.length,
        0,
        `[${label}] Unexpected failed network request(s): ${JSON.stringify(failedRequests)}`,
      );
    };

    const close = async () => {
      if (closed) return;
      closed = true;
      if (context) {
        await context.close().catch(() => undefined);
      }
      await browser.close().catch(() => undefined);
    };

    return {
      browser,
      context,
      page,
      executablePath: chromeInfo.executablePath,
      executableSource: chromeInfo.source,
      consoleErrors,
      pageErrors,
      failedRequests,
      resetErrors,
      assertNoErrors,
      close,
    };
  } catch (err) {
    if (!closed) {
      closed = true;
      if (context) {
        await context.close().catch(() => undefined);
      }
      await browser.close().catch(() => undefined);
    }
    throw err;
  }
}

/**
 * Verifies layout geometry across configurable viewports (default 1280x800 and 1440x900):
 * - Zero horizontal document overflow (`scrollWidth <= innerWidth + overflowTolerancePx`)
 * - Optional header button overlap, subtitle overlap, right-edge overflow, and title width checks
 * - Optional zero-width collapse checks for arbitrary CSS selectors
 * - Optional PNG screenshot export per viewport
 */
export async function assertViewportLayout(page, options = {}) {
  const viewports =
    Array.isArray(options.viewports) && options.viewports.length > 0
      ? options.viewports
      : DEFAULT_E2E_VIEWPORTS;
  const overflowTolerancePx = options.overflowTolerancePx ?? 1;
  const checkHeader = options.checkHeader ?? "auto";
  const headerSelector = options.headerSelector ?? "header.nous-chat-topbar-container";
  const titleSelector = options.titleSelector ?? "button.nous-chat-topbar-title";
  const minTitleWidthPx = options.minTitleWidthPx ?? 40;
  const nonZeroWidthSelectors = Array.isArray(options.nonZeroWidthSelectors)
    ? options.nonZeroWidthSelectors
    : [];
  const settleMs = options.settleMs ?? 150;
  const screenshotDir = options.screenshotDir ? resolve(options.screenshotDir) : null;
  const screenshotPrefix = options.screenshotPrefix ?? "viewport";
  const label = options.label ?? "layout";

  if (screenshotDir) {
    ensureDir(screenshotDir);
  }

  const reports = [];

  for (const vp of viewports) {
    const tag = vp.tag ?? `${vp.width}x${vp.height}`;
    const vpLabel = `${label} [${tag}]`;

    await page.setViewportSize({ width: vp.width, height: vp.height });
    if (settleMs > 0) {
      await page.waitForTimeout(settleMs);
    }

    const metrics = await page.evaluate(
      ({
        headerSel,
        titleSel,
        shouldCheckHeader,
        minTitleWidth,
        requiredSelectors,
      }) => {
        const innerWidth = window.innerWidth;
        const docScrollWidth = document.documentElement?.scrollWidth ?? 0;
        const bodyScrollWidth = document.body?.scrollWidth ?? 0;
        const scrollWidth = Math.max(docScrollWidth, bodyScrollWidth);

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
          if (
            style.display === "none" ||
            style.visibility === "hidden" ||
            Number(style.opacity) === 0
          ) {
            return false;
          }
          const r = el.getBoundingClientRect();
          return r.width > 0.5 && r.height > 0.5;
        };

        const collapsedSelectors = [];
        for (const sel of requiredSelectors) {
          const el = document.querySelector(sel);
          if (!el) {
            collapsedSelectors.push({ selector: sel, reason: "missing", width: 0, height: 0 });
            continue;
          }
          const r = el.getBoundingClientRect();
          if (r.width <= 0.5 || r.height <= 0.5) {
            collapsedSelectors.push({
              selector: sel,
              reason: "zero_size",
              width: Number(r.width.toFixed(1)),
              height: Number(r.height.toFixed(1)),
            });
          }
        }

        let headerReport = null;
        const header = document.querySelector(headerSel);
        if (shouldCheckHeader === true && !header) {
          headerReport = { error: `Header element (${headerSel}) not found` };
        } else if (header && shouldCheckHeader !== false) {
          const headerRect = header.getBoundingClientRect();
          const titleEl = titleSel ? header.querySelector(titleSel) : null;
          const titleSpan = titleEl?.querySelector("span") ?? titleEl;
          const titleRect = titleEl ? titleEl.getBoundingClientRect() : null;
          const titleSpanRect = titleSpan ? titleSpan.getBoundingClientRect() : null;

          const buttons = [...header.querySelectorAll("button")]
            .filter(isVisible)
            .map((btn, idx) => ({
              index: idx,
              label:
                btn.getAttribute("aria-label") ||
                btn.getAttribute("title") ||
                btn.textContent?.trim() ||
                `btn#${idx}`,
              rect: toRect(btn.getBoundingClientRect()),
            }));

          const subtitleRows = [...header.querySelectorAll("div.nous-chat-topbar-meta")]
            .filter(isVisible)
            .map((el) => ({
              text: el.textContent?.trim() ?? "",
              rect: toRect(el.getBoundingClientRect()),
            }));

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

          headerReport = {
            headerRect: toRect(headerRect),
            titleWidth: titleRect ? Number(titleRect.width.toFixed(1)) : null,
            titleSpanWidth: titleSpanRect ? Number(titleSpanRect.width.toFixed(1)) : null,
            minTitleWidth,
            buttonCount: buttons.length,
            buttonOverlaps,
            subtitleOverlaps,
            rightOverflows,
          };
        }

        return {
          innerWidth,
          scrollWidth,
          overflowPx: Math.max(0, scrollWidth - innerWidth),
          collapsedSelectors,
          headerReport,
        };
      },
      {
        headerSel: headerSelector,
        titleSel: titleSelector,
        shouldCheckHeader: checkHeader,
        minTitleWidth: minTitleWidthPx,
        requiredSelectors: nonZeroWidthSelectors,
      },
    );

    assert(
      metrics.scrollWidth <= metrics.innerWidth + overflowTolerancePx,
      `[${vpLabel}] Horizontal overflow detected (scrollWidth=${metrics.scrollWidth}px > innerWidth=${metrics.innerWidth}px + ${overflowTolerancePx}px)`,
    );

    assertEqual(
      metrics.collapsedSelectors.length,
      0,
      `[${vpLabel}] Required selector(s) missing or collapsed to zero width/height: ${JSON.stringify(metrics.collapsedSelectors)}`,
    );

    if (metrics.headerReport) {
      if (metrics.headerReport.error) {
        throw new Error(`[${vpLabel}] ${metrics.headerReport.error}`);
      }
      if (metrics.headerReport.titleWidth !== null) {
        assert(
          metrics.headerReport.titleWidth >= minTitleWidthPx &&
            (metrics.headerReport.titleSpanWidth ?? metrics.headerReport.titleWidth) >= minTitleWidthPx,
          `[${vpLabel}] Header title collapsed (titleWidth=${metrics.headerReport.titleWidth}px, spanWidth=${metrics.headerReport.titleSpanWidth}px; expected >= ${minTitleWidthPx}px)`,
        );
      }
      assertEqual(
        metrics.headerReport.buttonOverlaps.length,
        0,
        `[${vpLabel}] Header buttons overlapped: ${JSON.stringify(metrics.headerReport.buttonOverlaps)}`,
      );
      assertEqual(
        metrics.headerReport.subtitleOverlaps.length,
        0,
        `[${vpLabel}] Header subtitle overlapped right action buttons: ${JSON.stringify(metrics.headerReport.subtitleOverlaps)}`,
      );
      assertEqual(
        metrics.headerReport.rightOverflows.length,
        0,
        `[${vpLabel}] Header right action buttons overflowed header right edge: ${JSON.stringify(metrics.headerReport.rightOverflows)}`,
      );
    }

    let screenshotPath = null;
    if (screenshotDir) {
      screenshotPath = join(screenshotDir, `${screenshotPrefix}-${tag}.png`);
      await page.screenshot({ path: screenshotPath });
    }

    reports.push({
      tag,
      width: vp.width,
      height: vp.height,
      innerWidth: metrics.innerWidth,
      scrollWidth: metrics.scrollWidth,
      overflowPx: metrics.overflowPx,
      collapsedSelectors: metrics.collapsedSelectors,
      headerReport: metrics.headerReport,
      screenshotPath,
    });
  }

  return reports;
}
