import { existsSync, readFileSync, statSync } from "node:fs";
import { createServer } from "node:http";
import type { AddressInfo } from "node:net";
import { dirname, extname, join, normalize, resolve, sep } from "node:path";
import { fileURLToPath } from "node:url";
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

const TRICKY_CHECKPOINT_DIFF = [
  "diff --git a/src/counter.ts b/src/counter.ts",
  "index 1111111..2222222 100644",
  "--- a/src/counter.ts",
  "+++ b/src/counter.ts",
  "@@ -1,4 +1,5 @@",
  " export const start = 0;",
  "---old-separator",
  "----",
  "-export const tail = 'old';",
  "\\ No newline at end of file",
  "+++count;",
  "++++",
  "+++ b/literal-line",
  "+export const tail = 'new';",
  "+export const extra = 1;",
].join("\n");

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

describe("@nous/web real-browser Playwright E2E: Changes panel default origin/<default>, persisted baseline, invalid-ref fallback & snapshot count parity", () => {
  it(
    "verifies default origin/dev baseline, persistence across sub-tabs/panels/reload, invalid-ref fallback, and exact Turn card vs Snapshot Diff summary parity",
    async () => {
      const here = dirname(fileURLToPath(import.meta.url));
      const webDistDir = resolve(here, "..", "dist");
      if (!existsSync(join(webDistDir, "index.html"))) {
        throw new Error(`Built web bundle missing at ${webDistDir}; run pnpm --filter @nous/web build first`);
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
        return;
      }
      cleanupCallbacks.push(() => browser.close());

      const now = Date.now();
      const nodeId = "node-changes-e2e";
      const botId = "bot-changes-e2e";
      const sessionId = "sess-changes-e2e-1";
      const worktreePath = "/workspace/wt/feat-changes";
      const repoPath = "/workspace/repo-changes";
      const cp1Ref = `refs/agentos/checkpoints/${sessionId}/turn/1`;
      const cp2Ref = `refs/agentos/checkpoints/${sessionId}/turn/2`;

      let deletedReleaseBranch = false;
      const liveDiffRequests: Array<{ mode: string; baseRef: string | null; preferRemoteBase: string | null }> = [];

      const sampleNode = {
        id: nodeId,
        name: "Ubuntu-E2E",
        platform: "linux",
        arch: "x64",
        status: "online",
        lastHeartbeat: now,
        capabilities: {
          acpProviders: ["codex-acp"],
          herdrCore: true,
          agentBrowser: false,
          osSandbox: "none",
          cow: "none",
        },
      };
      const sampleBot = {
        id: botId,
        name: "ChangesBot",
        slug: "changes-bot",
        defaultNodeId: nodeId,
        provider: "codex-acp",
        model: "gpt-5.4",
        permissionMode: "L1",
        status: "active",
        createdAt: now - 60_000,
        updatedAt: now,
      };
      const sampleProject = {
        id: "proj-changes",
        name: "repo-changes",
        nodeId,
        repoPath,
        defaultBranch: "dev",
        createdAt: now - 60_000,
        updatedAt: now,
      };
      const sampleSession = {
        id: sessionId,
        title: "Changes Panel Fixes Verification",
        botId,
        nodeId,
        provider: "codex-acp",
        model: "gpt-5.4",
        permissionMode: "L1",
        status: "idle",
        worktreePath,
        branchName: "feat/changes",
        projectId: sampleProject.id,
        turnCount: 2,
        createdAt: now - 60_000,
        updatedAt: now,
      };

      const buildWorkspace = () => {
        const refs = deletedReleaseBranch
          ? ["origin/dev", "dev", "HEAD"]
          : ["origin/dev", "dev", "origin/release/v2", "HEAD"];
        return {
          sessionId,
          sessionTitle: sampleSession.title,
          botId,
          origin: "session",
          nodeId,
          repoPath,
          repoName: "repo-changes",
          worktreePath,
          projectId: sampleProject.id,
          worktreeId: "wt-changes",
          branchName: "feat/changes",
          baseRef: "origin/dev",
          defaultBaseRef: "origin/dev",
          isPrimary: true,
          source: "session_init",
          firstSeenAt: now - 60_000,
          lastSeenAt: now,
          currentBranch: "feat/changes",
          ahead: 1,
          behind: 0,
          dirtyCount: 1,
          availableBaseRefs: refs,
          liveGit: {
            exists: true,
            currentBranch: "feat/changes",
            headOid: "abc1234",
            ahead: 1,
            behind: 0,
            baseRef: "origin/dev",
            defaultBaseRef: "origin/dev",
            dirtyCount: 1,
            stagedCount: 0,
            unstagedCount: 1,
            untrackedCount: 0,
            clean: false,
            availableBaseRefs: refs,
          },
        };
      };

      const emptyInbox = {
        totalPending: 0,
        approvals: [],
        interruptedSessions: [],
        waitingSessions: [],
        failedSessions: [],
      };

      const mockHub = createServer((req, res) => {
        const parsed = new URL(req.url ?? "/", "http://127.0.0.1");
        const pathname = parsed.pathname;
        const reqOrigin = req.headers.origin;
        const corsHeaders: Record<string, string> = {
          ...(reqOrigin
            ? {
                "access-control-allow-origin": reqOrigin,
                "access-control-allow-credentials": "true",
                vary: "Origin",
              }
            : { "access-control-allow-origin": "*" }),
          "access-control-allow-methods": "GET,POST,PUT,PATCH,DELETE,OPTIONS",
          "access-control-allow-headers":
            (req.headers["access-control-request-headers"] as string | undefined) ||
            "content-type,authorization,x-nous-client,x-nous-token",
        };
        if (req.method === "OPTIONS") {
          res.writeHead(204, corsHeaders);
          res.end();
          return;
        }
        const sendJson = (body: unknown, status = 200) => {
          const payload = Buffer.from(JSON.stringify(body), "utf8");
          res.writeHead(status, {
            ...corsHeaders,
            "content-type": "application/json; charset=utf-8",
            "content-length": payload.byteLength,
          });
          res.end(payload);
        };

        if (pathname === "/health") return sendJson({ ok: true, version: "0.9.0" });
        if (pathname === "/api/v1/bootstrap") {
          return sendJson({
            authenticated: true,
            nodes: [sampleNode],
            bots: [sampleBot],
            sessions: [sampleSession],
            projects: [sampleProject],
            workstreams: [],
            inbox: emptyInbox,
          });
        }
        if (pathname === "/api/v1/inbox") return sendJson(emptyInbox);
        if (pathname === "/api/v1/auth/status") return sendJson({ authRequired: false, authenticated: true });
        if (pathname === "/api/v1/nodes") return sendJson({ nodes: [sampleNode] });
        if (pathname === "/api/v1/bots") return sendJson({ bots: [sampleBot] });
        if (pathname === "/api/v1/projects") return sendJson({ projects: [sampleProject] });
        if (pathname === "/api/v1/workstreams") return sendJson({ workstreams: [] });
        if (pathname === "/api/v1/approvals") return sendJson({ approvals: [] });
        if (pathname === "/api/v1/sessions") return sendJson({ sessions: [sampleSession] });
        if (pathname === `/api/v1/sessions/${sessionId}`) return sendJson({ session: sampleSession });
        const sessionEvents = [
          {
            eventId: "ev_1",
            seq: 1,
            sessionId,
            turnIndex: 1,
            generation: 1,
            kind: "user_msg",
            payload: { text: "Turn 1 setup", permissionLevel: "L1" },
            createdAt: now - 30_000,
          },
          {
            eventId: "ev_2",
            seq: 2,
            sessionId,
            turnIndex: 1,
            generation: 1,
            kind: "assistant_final",
            payload: { finalText: "Turn 1 complete" },
            createdAt: now - 25_000,
          },
          {
            eventId: "ev_3",
            seq: 3,
            sessionId,
            turnIndex: 1,
            generation: 1,
            kind: "checkpoint",
            payload: {
              turnIndex: 1,
              refName: cp1Ref,
              commitOid: "1111111111111111111111111111111111111111",
              prevRefName: "HEAD",
              filesChanged: 1,
              additions: 5,
              deletions: 3,
            },
            createdAt: now - 24_000,
          },
          {
            eventId: "ev_4",
            seq: 4,
            sessionId,
            turnIndex: 2,
            generation: 1,
            kind: "user_msg",
            payload: { text: "Turn 2 massive snapshot", permissionLevel: "L1" },
            createdAt: now - 15_000,
          },
          {
            eventId: "ev_5",
            seq: 5,
            sessionId,
            turnIndex: 2,
            generation: 1,
            kind: "assistant_final",
            payload: { finalText: "Turn 2 complete" },
            createdAt: now - 10_000,
          },
          {
            eventId: "ev_6",
            seq: 6,
            sessionId,
            turnIndex: 2,
            generation: 1,
            kind: "checkpoint",
            payload: {
              turnIndex: 2,
              refName: cp2Ref,
              commitOid: "2222222222222222222222222222222222222222",
              prevRefName: cp1Ref,
              filesChanged: 128,
              additions: 63444,
              deletions: 3,
            },
            createdAt: now - 9_000,
          },
        ];

        if (pathname === `/api/v1/sessions/${sessionId}/hydrate`) {
          return sendJson({
            session: sampleSession,
            events: sessionEvents,
            hasMoreBefore: false,
            oldestSeq: 1,
            latestSeq: 6,
            totalEvents: sessionEvents.length,
            activeRun: null,
            pendingApprovals: [],
            pendingDecisions: [],
            pendingTakeovers: [],
            bookmarks: [],
          });
        }
        if (pathname === `/api/v1/sessions/${sessionId}/events`) {
          return sendJson({
            events: sessionEvents,
            nextCursor: 6,
          });
        }
        if (pathname === `/api/v1/sessions/${sessionId}/workspaces`) {
          return sendJson({
            sessionId,
            primaryWorktreePath: worktreePath,
            workspaces: [buildWorkspace()],
            generatedAt: Date.now(),
          });
        }
        if (pathname === `/api/v1/sessions/${sessionId}/checkpoints`) {
          return sendJson({
            checkpoints: [
              { turnIndex: 1, refName: cp1Ref, commitOid: "1111111111111111111111111111111111111111" },
              { turnIndex: 2, refName: cp2Ref, commitOid: "2222222222222222222222222222222222222222" },
            ],
          });
        }
        if (pathname === `/api/v1/sessions/${sessionId}/sidechats`) return sendJson({ sidechats: [] });
        if (pathname.endsWith("/worktrees/status")) {
          const reqBase = parsed.searchParams.get("baseRef") ?? "";
          const isDeletedReq = deletedReleaseBranch && reqBase === "origin/release/v2";
          const refs = deletedReleaseBranch
            ? ["origin/dev", "dev", "HEAD"]
            : ["origin/dev", "dev", "origin/release/v2", "HEAD"];
          return sendJson({
            worktreePath,
            repoPath,
            branch: "feat/changes",
            headOid: "abc1234",
            ahead: 1,
            behind: 0,
            defaultBaseRef: "origin/dev",
            baseRefValid: !isDeletedReq,
            stagedCount: 0,
            unstagedCount: 1,
            untrackedCount: 0,
            clean: false,
            availableBaseRefs: refs,
            files: [
              { path: "src/counter.ts", stagedStatus: " ", unstagedStatus: "M", untracked: false },
            ],
          });
        }
        if (pathname === `/api/v1/sessions/${sessionId}/diff`) {
          const from = parsed.searchParams.get("from");
          const to = parsed.searchParams.get("to");
          const mode = parsed.searchParams.get("mode");
          if (from && to && !mode) {
            // Turn 1 (HEAD -> cp1): untruncated diff with +++/--- lines (+5/-3)
            if (to === cp1Ref) {
              return sendJson({
                diff: TRICKY_CHECKPOINT_DIFF,
                truncated: false,
                stats: { filesChanged: 1, additions: 5, deletions: 3 },
              });
            }
            // Turn 2 (cp1 -> cp2): truncated huge diff with authoritative +63444/-3 stats
            return sendJson({
              diff: TRICKY_CHECKPOINT_DIFF,
              truncated: true,
              stats: { filesChanged: 128, additions: 63444, deletions: 3 },
            });
          }

          const reqMode = mode ?? "working_tree";
          const reqBase = parsed.searchParams.get("baseRef");
          const preferRemote = parsed.searchParams.get("preferRemoteBase");
          liveDiffRequests.push({ mode: reqMode, baseRef: reqBase, preferRemoteBase: preferRemote });

          if (reqMode === "vs_base" && deletedReleaseBranch && reqBase === "origin/release/v2") {
            return sendJson(
              { error: "INVALID_GIT_REF", message: "fatal: ambiguous argument 'origin/release/v2': unknown revision" },
              400,
            );
          }

          const effectiveBase =
            reqMode === "vs_base"
              ? preferRemote === "1"
                ? "origin/dev"
                : (reqBase || "origin/dev")
              : undefined;
          return sendJson({
            diff: [
              "diff --git a/src/base-check.ts b/src/base-check.ts",
              "--- a/src/base-check.ts",
              "+++ b/src/base-check.ts",
              "@@ -1 +1,2 @@",
              " export const ok = true;",
              `+export const comparedAgainst = "${effectiveBase ?? reqMode}";`,
            ].join("\n"),
            mode: reqMode,
            ...(effectiveBase ? { baseRef: effectiveBase, mergeBaseOid: "927dd3c9de576817f79cebe2004ab6880cbfd33d" } : {}),
            truncated: false,
          });
        }
        if (pathname.endsWith("/worktrees/commit-log")) {
          return sendJson({ commits: [], totalAhead: 0, baseRef: "origin/dev" });
        }
        if (pathname.endsWith("/worktrees/pr-status")) {
          return sendJson({ available: false, reason: "no_pr_for_branch" });
        }
        return sendJson({});
      });

      await new Promise<void>((r) => mockHub.listen(0, "127.0.0.1", () => r()));
      cleanupCallbacks.push(() => new Promise<void>((r) => mockHub.close(() => r())));
      const hubPort = (mockHub.address() as AddressInfo).port;
      const hubUrl = `http://127.0.0.1:${hubPort}`;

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
      cleanupCallbacks.push(() => new Promise<void>((r) => webServer.close(() => r())));
      const webPort = (webServer.address() as AddressInfo).port;
      const webUrl = `http://127.0.0.1:${webPort}`;

      const context = await browser.newContext({ viewport: { width: 1440, height: 900 } });
      const page = await context.newPage();
      const pageErrors: string[] = [];
      page.on("pageerror", (err) => pageErrors.push(err.message));

      // Seed hub URL & inspector open BEFORE initial React boot (no-op on subsequent reloads)
      await page.addInitScript((url) => {
        if (!localStorage.getItem("nous_hub_base_url")) {
          localStorage.setItem("nous_hub_base_url", url);
          localStorage.setItem("nous_saved_hubs_v1", JSON.stringify([url]));
          localStorage.setItem("nous.inspector.open", "1");
          localStorage.setItem("nous.inspector.tab", "diff");
        }
      }, hubUrl);

      await page.goto(`${webUrl}/#/session/${sessionId}`, { waitUntil: "domcontentloaded" });
      await page.waitForSelector('[data-testid="diff-mode-vs_base"]', { timeout: 12_000 });

      // 1. Default baseline in 「对比」Tab prefers `origin/dev` (NOT local `dev`)
      await page.click('[data-testid="diff-mode-vs_base"]');
      await page.waitForSelector('[data-testid="diff-active-base-ref-badge"]', { timeout: 10_000 });
      await page.waitForFunction(
        () =>
          document
            .querySelector('[data-testid="diff-active-base-ref-badge"]')
            ?.getAttribute("data-base-ref") === "origin/dev",
        undefined,
        { timeout: 5_000 },
      );

      // 2. Manually switch baseline to `origin/release/v2` and verify persistence across sub-tabs, inspector panels & full page reload
      await page.click('[data-testid="diff-workspace-switcher"]');
      await page.waitForSelector('[data-testid="diff-base-ref-selector"]', { timeout: 5_000 });
      expect(await page.locator('[data-testid="diff-base-ref-selector"]').inputValue()).toBe("origin/dev");
      await page.selectOption('[data-testid="diff-base-ref-selector"]', "origin/release/v2");
      await page.keyboard.press("Escape");

      await page.waitForFunction(
        () =>
          document
            .querySelector('[data-testid="diff-active-base-ref-badge"]')
            ?.getAttribute("data-base-ref") === "origin/release/v2",
        undefined,
        { timeout: 5_000 },
      );

      // Switch sub-tabs: working_tree -> staged -> commits -> checkpoint -> vs_base
      for (const tabId of ["working_tree", "staged", "commits", "checkpoint", "vs_base"]) {
        await page.click(`[data-testid="diff-mode-${tabId}"]`);
      }
      await page.waitForFunction(
        () =>
          document
            .querySelector('[data-testid="diff-active-base-ref-badge"]')
            ?.getAttribute("data-base-ref") === "origin/release/v2",
        undefined,
        { timeout: 5_000 },
      );

      // Switch right inspector panel: diff -> files -> web -> diff
      await page.click('[data-testid="inspector-tab-files"]');
      await page.click('[data-testid="inspector-tab-web"]');
      await page.click('[data-testid="inspector-tab-diff"]');
      await page.waitForFunction(
        () =>
          document
            .querySelector('[data-testid="diff-active-base-ref-badge"]')
            ?.getAttribute("data-base-ref") === "origin/release/v2",
        undefined,
        { timeout: 5_000 },
      );

      // Full page reload -> open 「对比」 -> persisted `origin/release/v2` survives!
      await page.reload({ waitUntil: "domcontentloaded" });
      await page.waitForSelector('[data-testid="diff-mode-vs_base"]', { timeout: 12_000 });
      await page.click('[data-testid="diff-mode-vs_base"]');
      await page.waitForFunction(
        () =>
          document
            .querySelector('[data-testid="diff-active-base-ref-badge"]')
            ?.getAttribute("data-base-ref") === "origin/release/v2",
        undefined,
        { timeout: 5_000 },
      );

      // Simulate `origin/release/v2` deleted -> reload -> auto-fallback to `origin/dev`!
      deletedReleaseBranch = true;
      await page.reload({ waitUntil: "domcontentloaded" });
      await page.waitForSelector('[data-testid="diff-mode-vs_base"]', { timeout: 12_000 });
      await page.click('[data-testid="diff-mode-vs_base"]');
      await page.waitForFunction(
        () =>
          document
            .querySelector('[data-testid="diff-active-base-ref-badge"]')
            ?.getAttribute("data-base-ref") === "origin/dev",
        undefined,
        { timeout: 8_000 },
      );

      // 3. Snapshot count parity: bottom-left Turn cards vs right-side Snapshot Diff summary bar
      const cpCards = page.locator('[data-testid="turn-checkpoint-summary"]');
      await cpCards.first().waitFor({ timeout: 10_000 });
      expect(await cpCards.count()).toBe(2);

      // Turn 1: tricky +++/--- diff (+5 / -3, 1 file)
      const turn1Card = cpCards.nth(0);
      const t1Add = (await turn1Card.locator('[data-testid="turn-checkpoint-additions"]').textContent())?.trim();
      const t1Del = (await turn1Card.locator('[data-testid="turn-checkpoint-deletions"]').textContent())?.trim();
      expect(t1Add).toBe("+5");
      expect(t1Del).toBe("-3");
      await turn1Card.getByRole("button", { name: "查看 Diff" }).click();
      await page.waitForFunction(
        () =>
          document.querySelector('[data-testid="diff-summary-additions"]')?.textContent?.trim() === "+5" &&
          document.querySelector('[data-testid="diff-summary-deletions"]')?.textContent?.trim() === "-3" &&
          document.querySelector('[data-testid="diff-summary-files"]')?.textContent?.trim() === "1 文件",
        undefined,
        { timeout: 8_000 },
      );

      // Turn 2: huge truncated diff (+63444 / -3, 128 files) — exact parity between left Turn card & right Diff header!
      const turn2Card = cpCards.nth(1);
      const t2Add = (await turn2Card.locator('[data-testid="turn-checkpoint-additions"]').textContent())?.trim();
      const t2Del = (await turn2Card.locator('[data-testid="turn-checkpoint-deletions"]').textContent())?.trim();
      expect(t2Add).toBe("+63444");
      expect(t2Del).toBe("-3");
      await turn2Card.getByRole("button", { name: "查看 Diff" }).click();
      await page.waitForFunction(
        () =>
          document.querySelector('[data-testid="diff-summary-additions"]')?.textContent?.trim() === "+63444" &&
          document.querySelector('[data-testid="diff-summary-deletions"]')?.textContent?.trim() === "-3" &&
          document.querySelector('[data-testid="diff-summary-files"]')?.textContent?.trim() === "128 文件",
        undefined,
        { timeout: 8_000 },
      );
      await page.waitForSelector('[data-testid="diff-truncated-banner"]', { timeout: 5_000 });

      expect(liveDiffRequests.length).toBeGreaterThan(0);
      expect(pageErrors).toEqual([]);
      await context.close();
    },
    90_000,
  );
});
