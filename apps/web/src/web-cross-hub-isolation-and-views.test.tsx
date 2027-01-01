import { existsSync, mkdtempSync, readdirSync, rmSync } from "node:fs";
import { homedir, tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { describe, expect, it, vi } from "vitest";
import { ConfirmProvider } from "./components/ConfirmDialog.js";
import { CustomQuotaProvidersSection } from "./components/CustomQuotaProvidersSection.js";
import { FederationDashboardPanel } from "./components/FederationDashboardPanel.js";
import { KnowledgeHistoryAndDoctorPanel } from "./components/KnowledgeHistoryAndDoctorPanel.js";
import { LifecycleHooksStudio } from "./components/LifecycleHooksStudio.js";
import { NodeCliVersionsSection } from "./components/NodeCliVersionsSection.js";
import { shouldApplyNodeDoctorResponse } from "./components/NodeDoctorModal.js";
import {
  isPromptTemplateFormDirty,
  resolvePromptTemplateDeleteBotId,
  resolvePromptTemplateReloadBotId,
} from "./components/PromptTemplateManagerModal.js";
import { shouldCommitRenameOnBlur } from "./components/layout/SidebarSessionRow.js";
import { formatEnrollCountdown } from "./views/NodesView.js";
import { resolveProjectFallbackBotId } from "./views/ProjectView.js";
import type {
  BotSummary,
  FederationOverviewResponse,
  NodeCliVersionsReport,
  NodeSummary,
} from "./lib/api.js";

const SRC_ROOT = dirname(fileURLToPath(import.meta.url));
const WEB_ROOT = resolve(SRC_ROOT, "..");

function resolveChromiumExecutable(defaultExecutable?: string): string | undefined {
  const directCandidates = [
    process.env.NOUS_CHROME_PATH,
    defaultExecutable,
    "/usr/bin/google-chrome",
    "/usr/bin/chromium",
    "/usr/bin/chromium-browser",
    "/Applications/Google Chrome.app/Contents/MacOS/Google Chrome",
    "C:\\Program Files\\Google\\Chrome\\Application\\chrome.exe",
    "C:\\Program Files (x86)\\Google\\Chrome\\Application\\chrome.exe",
    "C:\\Program Files (x86)\\Microsoft\\Edge\\Application\\msedge.exe",
    "C:\\Program Files\\Microsoft\\Edge\\Application\\msedge.exe",
  ].filter((p): p is string => Boolean(p));

  for (const candidate of directCandidates) {
    if (existsSync(candidate)) {
      return candidate;
    }
  }

  const cacheDirs = [
    process.env.PLAYWRIGHT_BROWSERS_PATH,
    join(homedir(), ".cache", "ms-playwright"),
    join(homedir(), "Library", "Caches", "ms-playwright"),
  ].filter((d): d is string => Boolean(d && existsSync(d)));

  for (const dir of cacheDirs) {
    try {
      const entries = readdirSync(dir)
        .filter((name) => name.startsWith("chromium_headless_shell-") || name.startsWith("chromium-"))
        .sort()
        .reverse();
      for (const entry of entries) {
        const candidates = [
          join(dir, entry, "chrome-headless-shell-linux64", "chrome-headless-shell"),
          join(dir, entry, "chrome-linux64", "chrome"),
          join(dir, entry, "chrome-linux", "chrome"),
          join(dir, entry, "chrome-mac", "Chromium.app", "Contents", "MacOS", "Chromium"),
          join(
            dir,
            entry,
            "chrome-mac-arm64",
            "Google Chrome for Testing.app",
            "Contents",
            "MacOS",
            "Google Chrome for Testing",
          ),
          join(dir, entry, "chrome-win", "chrome.exe"),
        ];
        for (const c of candidates) {
          if (existsSync(c)) return c;
        }
      }
    } catch {
      // ignore unreadable cache dirs
    }
  }
  return undefined;
}

describe("PR-26 Unit & Helper Coverage (All 10 State-Machine & Isolation Groups)", () => {
  it("1. ProjectView: resolveProjectFallbackBotId preserves valid selection across bots clones and falls back cleanly", () => {
    const bots: Pick<BotSummary, "id" | "defaultNodeId">[] = [
      { id: "bot-a", defaultNodeId: "node-1" },
      { id: "bot-b", defaultNodeId: "node-2" },
    ];
    // Preserves valid user-chosen bot-b even when defaultBotId is bot-a and bots array is cloned
    expect(resolveProjectFallbackBotId("bot-b", "bot-a", "node-1", [...bots])).toBe("bot-b");
    // Picks defaultBotId when current selection is empty
    expect(resolveProjectFallbackBotId("", "bot-a", "node-2", bots)).toBe("bot-a");
    // Falls back to same-node bot when current selection was deleted and defaultBotId is null
    expect(resolveProjectFallbackBotId("bot-deleted", null, "node-2", bots)).toBe("bot-b");
    // Falls back to first bot when no same-node bot exists
    expect(resolveProjectFallbackBotId("bot-deleted", null, "node-99", bots)).toBe("bot-a");
    // Empty list returns "" when defaultBotId is empty
    expect(resolveProjectFallbackBotId("", null, "node-1", [])).toBe("");
  });

  it("3. NodesView: formatEnrollCountdown formats active minutes/seconds and expired state cleanly", () => {
    expect(formatEnrollCountdown(600)).toBe("剩余 10分00秒");
    expect(formatEnrollCountdown(65)).toBe("剩余 1分05秒");
    expect(formatEnrollCountdown(12)).toBe("剩余 12秒");
    expect(formatEnrollCountdown(0)).toBe("已过期");
    expect(formatEnrollCountdown(-5)).toBe("已过期");
  });

  it("4. PromptTemplateManagerModal: preserves bot-scope target on save/delete and detects unsaved dirty edits", () => {
    // Saving a bot-scoped template targeting bot-b MUST reload bot-b (never bot-a!)
    expect(resolvePromptTemplateReloadBotId("bot", "bot-b", "bot-a", "bot-a")).toBe("bot-b");
    // Saving a global template preserves context/active bot
    expect(resolvePromptTemplateReloadBotId("global", "", "bot-a", "bot-x")).toBe("bot-a");
    expect(resolvePromptTemplateReloadBotId("global", "", "", "bot-x")).toBe("bot-x");

    // Deleting a bot-scoped template prioritizes ownerBotId -> formBotId -> contextBotId -> activeBotId
    expect(resolvePromptTemplateDeleteBotId("bot-b", "bot-c", "bot-a", "bot-a")).toBe("bot-b");
    expect(resolvePromptTemplateDeleteBotId("", "bot-b", "bot-a", "bot-a")).toBe("bot-b");
    expect(resolvePromptTemplateDeleteBotId("", "", "bot-a", "bot-x")).toBe("bot-a");

    const base = {
      name: "deploy-check",
      title: "Deploy Check",
      description: "Pre-release checklist",
      category: "ops" as const,
      scope: "bot" as const,
      botId: "bot-b",
      body: "Check {{env}}",
    };
    expect(isPromptTemplateFormDirty(base, base, false)).toBe(false);
    expect(isPromptTemplateFormDirty({ ...base, body: "Changed body" }, base, false)).toBe(true);
    expect(isPromptTemplateFormDirty({ ...base, botId: "bot-a" }, base, false)).toBe(true);
    // Pure builtin read-only view is never dirty
    expect(isPromptTemplateFormDirty({ ...base, body: "Changed" }, base, true)).toBe(false);
  });

  it("5. NodeDoctorModal: shouldApplyNodeDoctorResponse fences by seq, modalOpen, nodeId, and hubUrl", () => {
    const valid = {
      requestSeq: 3,
      currentSeq: 3,
      modalOpen: true,
      targetNodeId: "node-a",
      currentNodeId: "node-a",
      targetHubUrl: "http://hub-a",
      currentHubUrl: "http://hub-a",
    };
    expect(shouldApplyNodeDoctorResponse(valid)).toBe(true);
    expect(shouldApplyNodeDoctorResponse({ ...valid, currentNodeId: "node-b" })).toBe(false);
    expect(shouldApplyNodeDoctorResponse({ ...valid, currentSeq: 4 })).toBe(false);
    expect(shouldApplyNodeDoctorResponse({ ...valid, modalOpen: false })).toBe(false);
    expect(shouldApplyNodeDoctorResponse({ ...valid, currentHubUrl: "http://hub-b" })).toBe(false);
  });

  it("8. SidebarSessionRow: shouldCommitRenameOnBlur blocks double-commit, Escape-cancel, and CJK IME blur", () => {
    expect(shouldCommitRenameOnBlur(false, false)).toBe(true);
    expect(shouldCommitRenameOnBlur(true, false)).toBe(false); // already committed (Enter) or cancelled (Escape)
    expect(shouldCommitRenameOnBlur(false, true)).toBe(false); // active or just-ended CJK IME composition
    expect(shouldCommitRenameOnBlur(true, true)).toBe(false);
  });

  it("6/7/9/10. SSR rendering check: CustomQuotaProvidersSection, FederationDashboardPanel, LifecycleHooksStudio, NodeCliVersionsSection, KnowledgeHistoryAndDoctorPanel", () => {
    const sampleNode: NodeSummary = {
      id: "node-1",
      name: "Dev Box",
      platform: "linux",
      arch: "x64",
      status: "online",
      lastHeartbeat: 1_760_000_000_000,
      capabilities: {
        acpProviders: ["codex-acp"],
        herdrCore: true,
        agentBrowser: false,
        osSandbox: "none",
        cow: "none",
      },
    };
    const quotaHtml = renderToStaticMarkup(
      createElement(
        ConfirmProvider,
        null,
        createElement(CustomQuotaProvidersSection, {
          hubUrl: "http://hub-a",
          nodes: [sampleNode],
          initialProviders: [],
        }),
      ),
    );
    expect(quotaHtml).toContain("settings-custom-quota-providers-card");

    const fedOverview: FederationOverviewResponse = {
      peers: [],
      delegations: [],
      summary: { activeCount: 0, completedCount: 0, failedCount: 0, cancelledCount: 0, totalCount: 0 },
    };
    const fedHtml = renderToStaticMarkup(
      createElement(FederationDashboardPanel, {
        hubUrl: "http://hub-a",
        initialOverview: fedOverview,
      }),
    );
    expect(fedHtml).toContain("federation-dashboard-panel");

    const hooksHtml = renderToStaticMarkup(
      createElement(
        ConfirmProvider,
        null,
        createElement(LifecycleHooksStudio, {
          hubUrl: "http://hub-a",
          hooks: [],
          runs: [],
          loading: false,
          onRefresh: () => undefined,
          onHooksMutated: () => undefined,
        }),
      ),
    );
    expect(hooksHtml).toContain("lifecycle-hooks-studio");

    const cliReport: NodeCliVersionsReport = {
      nodeId: "node-1",
      platform: "linux",
      arch: "x64",
      status: "ok",
      checkedAt: 1_760_000_000_000,
      cached: false,
      outdatedCount: 0,
      entries: [],
    };
    const cliHtml = renderToStaticMarkup(
      createElement(
        ConfirmProvider,
        null,
        createElement(NodeCliVersionsSection, {
          hubUrl: "http://hub-a",
          nodeId: "node-1",
          nodeDisplayName: "Dev Box",
          online: true,
          report: cliReport,
        }),
      ),
    );
    expect(cliHtml).toContain("node-cli-versions-section-node-1");

    const knowledgeHtml = renderToStaticMarkup(
      createElement(
        ConfirmProvider,
        null,
        createElement(KnowledgeHistoryAndDoctorPanel, {
          hubUrl: "http://hub-a",
          theme: "light",
          activeFilePath: "global/INVARIANTS.md",
          initialHistory: [],
          initialDiagnostics: {
            healthy: true,
            totalSkills: 0,
            totalInvariants: 0,
            invalidSkills: [],
            shadowedSkills: [],
            staleInvariants: [],
          },
        }),
      ),
    );
    expect(knowledgeHtml).toContain("knowledge-filter-active-file");
  });
});

describe("PR-26 Interactive Browser State-Machine & Cross-Hub Isolation Verification (Real React 19 + Chromium)", () => {
  it(
    "verifies all 10 interactive fix groups end-to-end in headless Chromium with controlled fetch races & ConfirmDialog",
    { timeout: 90_000 },
    async (ctx) => {
      const { chromium } = await import("playwright-core");
      const executablePath = resolveChromiumExecutable(chromium.executablePath());
      if (!executablePath) {
        ctx.skip();
        return;
      }

      const cleanups: Array<() => Promise<void> | void> = [];
      try {
        let browser;
        try {
          browser = await chromium.launch({
            executablePath,
            headless: true,
            args: ["--no-sandbox", "--disable-setuid-sandbox"],
          });
        } catch (err) {
          console.warn("[pr26 test] Chromium unavailable, skipping browser E2E check:", err);
        }
        if (!browser) {
          ctx.skip();
          return;
        }
        cleanups.push(() => browser.close());

        const viteCacheDir = mkdtempSync(join(tmpdir(), "nous-vite-pr26-"));
        cleanups.push(() => {
          try {
            rmSync(viteCacheDir, { recursive: true, force: true });
          } catch {
            // Ignore Windows transient EBUSY on temp cleanup
          }
        });

        const { createServer: createViteServer } = await import("vite");
        const { default: reactPlugin } = await import("@vitejs/plugin-react");
        const virtualHarnessId = "/__pr26_harness__.tsx";
        const resolvedVirtualId = "\0" + virtualHarnessId;

        const harnessCode = `
import React, { useState } from "react";
import { createRoot } from "react-dom/client";
import { Toaster } from "sonner";
import { ConfirmProvider } from "/src/components/ConfirmDialog.tsx";
import { ProjectView } from "/src/views/ProjectView.tsx";
import { SettingsView } from "/src/views/SettingsView.tsx";
import { NodesView } from "/src/views/NodesView.tsx";
import { PromptTemplateManagerModal } from "/src/components/PromptTemplateManagerModal.tsx";
import { NodeDoctorModal } from "/src/components/NodeDoctorModal.tsx";
import { CustomQuotaProvidersSection } from "/src/components/CustomQuotaProvidersSection.tsx";
import { FederationDashboardPanel } from "/src/components/FederationDashboardPanel.tsx";
import { SidebarSessionRow } from "/src/components/layout/SidebarSessionRow.tsx";
import { LifecycleHooksStudio } from "/src/components/LifecycleHooksStudio.tsx";
import { NodeCliVersionsSection } from "/src/components/NodeCliVersionsSection.tsx";
import { KnowledgeHistoryAndDoctorPanel } from "/src/components/KnowledgeHistoryAndDoctorPanel.tsx";

const w = window;
w.__HARNESS__ = {
  mount(name, initialProps) {
    if (w.__ROOT__) {
      w.__ROOT__.unmount();
    }
    const container = document.getElementById("root");
    const root = createRoot(container);
    w.__ROOT__ = root;
    let setPropsFn = null;

    function Wrapper() {
      const [props, setProps] = useState(initialProps);
      setPropsFn = setProps;
      let child = null;
      if (name === "ProjectView") child = React.createElement(ProjectView, props);
      else if (name === "SettingsView") child = React.createElement(SettingsView, props);
      else if (name === "NodesView") child = React.createElement(NodesView, props);
      else if (name === "PromptTemplateManagerModal") child = React.createElement(PromptTemplateManagerModal, props);
      else if (name === "NodeDoctorModal") child = React.createElement(NodeDoctorModal, props);
      else if (name === "CustomQuotaProvidersSection") child = React.createElement(CustomQuotaProvidersSection, props);
      else if (name === "FederationDashboardPanel") child = React.createElement(FederationDashboardPanel, props);
      else if (name === "SidebarSessionRow") child = React.createElement(SidebarSessionRow, props);
      else if (name === "LifecycleHooksStudio") child = React.createElement(LifecycleHooksStudio, props);
      else if (name === "NodeCliVersionsSection") child = React.createElement(NodeCliVersionsSection, props);
      else if (name === "KnowledgeHistoryAndDoctorPanel") child = React.createElement(KnowledgeHistoryAndDoctorPanel, props);
      return React.createElement(
        ConfirmProvider,
        null,
        React.createElement(Toaster, { position: "bottom-right" }),
        child,
      );
    }

    root.render(React.createElement(Wrapper));
    w.__SET_PROPS__ = (updater) => {
      if (setPropsFn) setPropsFn(updater);
    };
  },
};
w.__HARNESS_READY__ = true;
`;

        const vite = await createViteServer({
          root: WEB_ROOT,
          mode: "development",
          configFile: false,
          cacheDir: viteCacheDir,
          define: { "process.env.NODE_ENV": '"development"' },
          optimizeDeps: {
            holdUntilCrawlEnd: true,
            esbuildOptions: {
              define: { "process.env.NODE_ENV": '"development"' },
            },
          },
          server: { port: 0, host: "127.0.0.1", strictPort: false },
          logLevel: "error",
          plugins: [
            {
              name: "pr26-virtual-harness",
              enforce: "pre" as const,
              resolveId(id) {
                if (id === virtualHarnessId) return resolvedVirtualId;
                return null;
              },
              load(id) {
                if (id === resolvedVirtualId) return harnessCode;
                return null;
              },
              configureServer(server) {
                server.middlewares.use(async (req, res, next) => {
                  if (req.url === "/__pr26__.html") {
                    try {
                      const rawHtml = `<!doctype html><html><body><div id="root"></div><script type="module" src="${virtualHarnessId}"></script></body></html>`;
                      const html = await server.transformIndexHtml(req.url, rawHtml);
                      res.setHeader("content-type", "text/html; charset=utf-8");
                      res.end(html);
                    } catch (err) {
                      next(err);
                    }
                    return;
                  }
                  next();
                });
              },
            },
            reactPlugin(),
          ],
        });

        await vite.listen();
        cleanups.push(() => vite.close());
        // Pre-transform the virtual harness entry so Vite completes dependency pre-bundling
        // before Chromium fetches `/__pr26_harness__.tsx` (prevents 504 Outdated Optimize Dep on CI).
        await vite.transformRequest(virtualHarnessId);

        const addr = vite.httpServer?.address();
        const port = typeof addr === "object" && addr ? addr.port : 0;
        const harnessUrl = `http://127.0.0.1:${port}/__pr26__.html`;

        const page = await browser.newPage({ viewport: { width: 1280, height: 840 } });
        cleanups.push(() => page.close());
        const pageErrors: string[] = [];
        const consoleErrors: string[] = [];
        const badResponses: string[] = [];
        page.on("pageerror", (err) => pageErrors.push(err.message));
        page.on("console", (msg) => {
          if (msg.type() === "error") consoleErrors.push(msg.text());
        });
        page.on("response", (res) => {
          if (res.status() >= 400 && !res.url().endsWith("/favicon.ico")) {
            badResponses.push(`${res.status()} ${res.url()}`);
          }
        });

        await page.goto(harnessUrl, { waitUntil: "domcontentloaded", timeout: 30_000 });
        try {
          await page.waitForFunction(
            () => Boolean((window as unknown as { __HARNESS_READY__?: boolean }).__HARNESS_READY__),
            undefined,
            { timeout: 45_000 },
          );
        } catch (err) {
          throw new Error(
            `PR-26 harness did not become ready: ${err instanceof Error ? err.message : String(err)} | pageErrors=${JSON.stringify(pageErrors)} | consoleErrors=${JSON.stringify(consoleErrors)} | badResponses=${JSON.stringify(badResponses)}`,
          );
        }
        expect(badResponses).toEqual([]);

        // Install programmable window.fetch interceptor inside the browser page
        await page.evaluate(() => {
          const w = window as unknown as Record<string, unknown>;
          w.__FETCH_LOG__ = [];
          w.__DEFERRED__ = new Map();
          w.__FETCH_HANDLER__ = async () =>
            new Response(JSON.stringify({ ok: true }), {
              status: 200,
              headers: { "content-type": "application/json" },
            });
          window.fetch = (async (input: RequestInfo | URL, init?: RequestInit) => {
            const url = typeof input === "string" ? input : input instanceof URL ? input.toString() : input.url;
            const method = init?.method ?? "GET";
            const body = typeof init?.body === "string" ? init.body : undefined;
            const entry: { url: string; method: string; body: string | undefined; aborted: boolean } = {
              url,
              method,
              body,
              aborted: false,
            };
            (w.__FETCH_LOG__ as Array<typeof entry>).push(entry);
            if (init?.signal) {
              init.signal.addEventListener("abort", () => {
                entry.aborted = true;
              });
            }
            const fn = w.__FETCH_HANDLER__ as (
              url: string,
              init: RequestInit | undefined,
              logEntry: { url: string; method: string; body: string | undefined; aborted: boolean },
            ) => Promise<Response>;
            return await fn(url, init, entry);
          }) as typeof fetch;
        });

        // ------------------------------------------------------------------
        // 1. ProjectView: bots clone & metadata update MUST preserve liveWorktrees & open Diff
        // ------------------------------------------------------------------
        await page.evaluate(() => {
          const w = window as unknown as Record<string, any>;
          w.__FETCH_LOG__ = [];
          w.__FETCH_HANDLER__ = async (url: string) => {
            if (url.includes("/worktrees/status")) {
              return new Response(
                JSON.stringify({
                  branch: "feat/keep-me",
                  clean: false,
                  stagedCount: 0,
                  unstagedCount: 1,
                  untrackedCount: 0,
                  ahead: 0,
                  behind: 0,
                  files: [{ path: "a.ts", status: "M" }],
                }),
                { status: 200, headers: { "content-type": "application/json" } },
              );
            }
            if (url.includes("/worktrees/live-diff")) {
              return new Response(
                JSON.stringify({ diff: "diff --git a/a.ts b/a.ts\n+hello\n", mergeBaseOid: null }),
                { status: 200, headers: { "content-type": "application/json" } },
              );
            }
            if (url.includes("/worktrees?")) {
              return new Response(
                JSON.stringify({
                  worktrees: [
                    { path: "/repo/app", head: "abcdef1234", branch: "refs/heads/main" },
                    { path: "/repo/wt-feature", head: "1234567890", branch: "refs/heads/feat/keep-me" },
                  ],
                }),
                { status: 200, headers: { "content-type": "application/json" } },
              );
            }
            return new Response(JSON.stringify({ ok: true }), {
              status: 200,
              headers: { "content-type": "application/json" },
            });
          };
          w.__HARNESS__.mount("ProjectView", {
            hubUrl: "http://hub-a.test",
            project: {
              id: "proj-1",
              name: "Demo Repo",
              nodeId: "node-1",
              repoPath: "/repo/app",
              defaultBranch: "main",
              defaultBotId: "bot-1",
            },
            nodes: [
              {
                id: "node-1",
                name: "Node 1",
                platform: "linux",
                arch: "x64",
                status: "online",
                lastHeartbeat: Date.now(),
                capabilities: { acpProviders: [], herdrCore: false, agentBrowser: false, osSandbox: "none", cow: "none" },
              },
            ],
            bots: [
              { id: "bot-1", name: "Bot One", defaultNodeId: "node-1", defaultProvider: "mock", defaultModel: "m1", defaultEffort: "medium", permissionPolicy: "L1", homeDir: "/tmp" },
              { id: "bot-2", name: "Bot Two", defaultNodeId: "node-1", defaultProvider: "mock", defaultModel: "m1", defaultEffort: "medium", permissionPolicy: "L1", homeDir: "/tmp" },
            ],
            sessions: [],
            onOpenSession: () => {},
            onProjectDeleted: () => {},
            onRefresh: () => {},
          });
        });

        await page.waitForSelector('text="节点实时 Git Worktrees (2)"', { timeout: 5_000 });
        await page.click('button:has-text("展开 Diff")');
        await page.waitForSelector('button:has-text("收起")', { timeout: 5_000 });

        // Clone bots array AND update project.defaultBranch (simulating parent refresh / saving defaults)
        await page.evaluate(() => {
          const w = window as unknown as Record<string, any>;
          w.__SET_PROPS__((prev: any) => ({
            ...prev,
            project: { ...prev.project, defaultBranch: "develop" },
            bots: prev.bots.map((b: any) => ({ ...b })),
          }));
        });
        await page.waitForTimeout(100);
        expect(await page.locator('text="节点实时 Git Worktrees (2)"').isVisible()).toBe(true);
        expect(await page.locator('button:has-text("收起")').isVisible()).toBe(true);

        // Switching project.id MUST reset worktrees & collapse Diff
        await page.evaluate(() => {
          const w = window as unknown as Record<string, any>;
          w.__FETCH_HANDLER__ = async () =>
            new Response(JSON.stringify({ worktrees: [] }), {
              status: 200,
              headers: { "content-type": "application/json" },
            });
          w.__SET_PROPS__((prev: any) => ({
            ...prev,
            project: { ...prev.project, id: "proj-2", repoPath: "/repo/other" },
          }));
        });
        await page.waitForSelector('text="节点实时 Git Worktrees (0)"', { timeout: 5_000 });
        expect(await page.locator('button:has-text("展开 Diff")').isVisible()).toBe(true);

        // ------------------------------------------------------------------
        // 2. SettingsView: Cross-Hub switch clears relayStatus & pairingTicket + fences late Hub A response
        // ------------------------------------------------------------------
        await page.evaluate(() => {
          const w = window as unknown as Record<string, any>;
          w.__FETCH_LOG__ = [];
          w.__RESOLVE_SLOW_HUB_A_RELAY__ = null;
          let hubARelayCount = 0;
          w.__FETCH_HANDLER__ = async (url: string) => {
            if (url.startsWith("http://hub-a.test/api/v1/relay/status")) {
              hubARelayCount += 1;
              if (hubARelayCount === 2) {
                // Slow manual refresh on Hub A that will resolve AFTER switching to Hub B
                return await new Promise<Response>((resolve) => {
                  w.__RESOLVE_SLOW_HUB_A_RELAY__ = () =>
                    resolve(
                      new Response(
                        JSON.stringify({
                          allowed: true,
                          enabled: true,
                          portKind: "e2ee_relay",
                          state: "connected",
                          relayUrl: "wss://relay.hub-a.test",
                          hubFingerprint: "a".repeat(64),
                          connectedPeerIds: [],
                          activePeerCount: 0,
                          totalPeerCount: 0,
                        }),
                        { status: 200, headers: { "content-type": "application/json" } },
                      ),
                    );
                });
              }
              return new Response(
                JSON.stringify({
                  allowed: true,
                  enabled: true,
                  portKind: "e2ee_relay",
                  state: "connected",
                  relayUrl: "wss://relay.hub-a.test",
                  hubFingerprint: "a".repeat(64),
                  connectedPeerIds: [],
                  activePeerCount: 0,
                  totalPeerCount: 0,
                }),
                { status: 200, headers: { "content-type": "application/json" } },
              );
            }
            if (url.startsWith("http://hub-b.test/api/v1/relay/status")) {
              return new Response(
                JSON.stringify({
                  allowed: false,
                  enabled: false,
                  reason: "CLOUD_PORT_FORBIDDEN_BY_BOUNDARY",
                  portKind: "null",
                  state: "disabled",
                  connectedPeerIds: [],
                  activePeerCount: 0,
                  totalPeerCount: 0,
                }),
                { status: 200, headers: { "content-type": "application/json" } },
              );
            }
            if (url.includes("/api/v1/devices/pairing-ticket")) {
              return new Response(
                JSON.stringify({
                  ticketId: "tkt_a",
                  expiresAt: Date.now() + 60_000,
                  qrPayload: {
                    v: 1,
                    profile: "home",
                    networkBoundary: "internet",
                    directUrls: ["http://hub-a.test"],
                    ticket: "secret-ticket-a",
                    hubFingerprint: "a".repeat(64),
                    expiresAt: Date.now() + 60_000,
                  },
                }),
                { status: 200, headers: { "content-type": "application/json" } },
              );
            }
            if (url.startsWith("http://hub-b.test/api/v1/devices")) {
              return new Response(
                JSON.stringify({
                  devices: [
                    {
                      deviceId: "dev_hub_b_existing",
                      label: "Hub B Phone",
                      platform: "ios",
                      fingerprint: "b".repeat(16),
                      status: "active",
                      createdAt: Date.now() - 10000,
                      lastSeenAt: Date.now(),
                    },
                  ],
                }),
                { status: 200, headers: { "content-type": "application/json" } },
              );
            }
            if (url.includes("/api/v1/settings/provider-quota")) {
              return new Response(
                JSON.stringify({
                  policy: {
                    claudeOAuthManualCheckEnabled: url.startsWith("http://hub-a.test"),
                  },
                }),
                { status: 200, headers: { "content-type": "application/json" } },
              );
            }
            return new Response(JSON.stringify({ hooks: [], runs: [], peers: [], devices: [], providers: [] }), {
              status: 200,
              headers: { "content-type": "application/json" },
            });
          };

          w.__HARNESS__.mount("SettingsView", {
            hubUrl: "http://hub-a.test",
            activeProfile: "home",
            themePreference: "light",
            resolvedTheme: "light",
            isDesktop: false,
            localProfiles: [],
            savedHubs: [],
            initialSection: "hub",
            onChangeThemePreference: () => {},
            onConnectLocalProfile: async () => {},
            onConnectSavedHub: async () => {},
            onSaveHubBookmark: () => {},
            onRemoveHubBookmark: () => {},
            onDisconnect: async () => {},
            onCheckUpdates: () => {},
          });
        });

        // Mint pairing QR on Hub A
        await page.click('[data-testid="pair-mobile-device-btn"]');
        await page.waitForSelector('[data-testid="mobile-pairing-modal"]', { timeout: 5_000 });

        // Switch to Advanced section on Hub A -> E2EE Relay panel appears
        await page.click('[data-testid="settings-nav-advanced"]');
        await page.waitForSelector('[data-testid="e2ee-relay-panel"]', { timeout: 5_000 });
        // Trigger slow manual Refresh on Hub A relay panel
        await page.click('[data-testid="e2ee-relay-panel"] button:has-text("刷新")');

        // Switch hubUrl to Hub B (intranet_only)
        await page.evaluate(() => {
          const w = window as unknown as Record<string, any>;
          w.__SET_PROPS__((prev: any) => ({
            ...prev,
            hubUrl: "http://hub-b.test",
            activeProfile: "work",
          }));
        });
        // E2EE Relay panel MUST detach after switching to Hub B
        await page.locator('[data-testid="e2ee-relay-panel"]').waitFor({ state: "detached", timeout: 5_000 });

        // Resolve stale Hub A manual relay refresh -> MUST NOT resurrect e2ee-relay-panel on Hub B!
        await page.evaluate(() => {
          const w = window as unknown as Record<string, any>;
          w.__RESOLVE_SLOW_HUB_A_RELAY__?.();
        });
        await page.waitForTimeout(150);
        expect(await page.locator('[data-testid="e2ee-relay-panel"]').count()).toBe(0);

        // Go back to Hub section -> Hub A's pairing QR MUST be cleared and NO false "配对成功" toast!
        await page.click('[data-testid="settings-nav-hub"]');
        await page.waitForSelector('[data-testid="mobile-device-row-dev_hub_b_existing"]', { timeout: 5_000 });
        expect(await page.locator('[data-testid="mobile-pairing-modal"]').count()).toBe(0);
        expect(await page.locator('text="配对成功"').count()).toBe(0);

        // ------------------------------------------------------------------
        // 3. NodesView: Cross-Hub enrollData clear, countdown, expired state, dismiss button & CLI fence
        // ------------------------------------------------------------------
        await page.evaluate(() => {
          const w = window as unknown as Record<string, any>;
          w.__ENROLL_EXPIRES_OFFSET_MS__ = 120_000;
          w.__RESOLVE_HUB_A_CLI__ = null;
          w.__FETCH_HANDLER__ = async (url: string) => {
            if (url.includes("/api/v1/nodes/enroll-token")) {
              return new Response(
                JSON.stringify({
                  token: url.startsWith("http://hub-a.test") ? "tok_hub_a" : "tok_hub_b",
                  expiresAt: Date.now() + w.__ENROLL_EXPIRES_OFFSET_MS__,
                  wsNodeUrl: "ws://hub-a.test/ws/node",
                }),
                { status: 200, headers: { "content-type": "application/json" } },
              );
            }
            if (url.startsWith("http://hub-a.test/api/v1/fleet/cli-versions?refresh=1")) {
              return await new Promise<Response>((resolve) => {
                w.__RESOLVE_HUB_A_CLI__ = () =>
                  resolve(
                    new Response(
                      JSON.stringify({
                        nodes: [
                          {
                            nodeId: "node-1",
                            platform: "linux",
                            arch: "x64",
                            status: "ok",
                            checkedAt: Date.now(),
                            cached: false,
                            outdatedCount: 3,
                            entries: [],
                          },
                        ],
                        totalOutdated: 3,
                      }),
                      { status: 200, headers: { "content-type": "application/json" } },
                    ),
                  );
              });
            }
            return new Response(JSON.stringify({ nodes: [], totalOutdated: 0 }), {
              status: 200,
              headers: { "content-type": "application/json" },
            });
          };
          w.__HARNESS__.mount("NodesView", {
            hubUrl: "http://hub-a.test",
            nodes: [
              {
                id: "node-1",
                name: "Linux Box",
                platform: "linux",
                arch: "x64",
                status: "online",
                lastHeartbeat: Date.now(),
                capabilities: { acpProviders: [], herdrCore: false, agentBrowser: false, osSandbox: "none", cow: "none" },
              },
            ],
            projects: [],
          });
        });

        await page.click('button[aria-label="生成新节点配对 Token"]');
        await page.waitForSelector('[data-testid="node-enroll-box"]', { timeout: 5_000 });
        expect(await page.locator('[data-testid="node-enroll-countdown"]').getAttribute("data-expired")).toBe("false");

        // Dismiss button removes enroll box
        await page.click('[data-testid="node-enroll-dismiss-btn"]');
        await page.locator('[data-testid="node-enroll-box"]').waitFor({ state: "detached", timeout: 5_000 });

        // Mint an already-expired token -> shows expired state
        await page.evaluate(() => {
          (window as unknown as Record<string, any>).__ENROLL_EXPIRES_OFFSET_MS__ = -5_000;
        });
        await page.click('button[aria-label="生成新节点配对 Token"]');
        await page.waitForSelector('[data-testid="node-enroll-countdown"][data-expired="true"]', {
          timeout: 5_000,
        });

        // Trigger slow Hub A fleet CLI refresh, then switch to Hub B -> enroll box clears & late Hub A CLI response discarded
        await page.click('[data-testid="nodes-check-cli-updates-btn"]');
        await page.evaluate(() => {
          const w = window as unknown as Record<string, any>;
          w.__SET_PROPS__((prev: any) => ({ ...prev, hubUrl: "http://hub-b.test" }));
        });
        await page.locator('[data-testid="node-enroll-box"]').waitFor({ state: "detached", timeout: 5_000 });
        await page.evaluate(() => {
          (window as unknown as Record<string, any>).__RESOLVE_HUB_A_CLI__?.();
        });
        await page.waitForTimeout(150);
        expect(await page.locator('[data-testid="node-cli-outdated-badge-node-1"]').count()).toBe(0);

        // ------------------------------------------------------------------
        // 4. PromptTemplateManagerModal: bot-scope save/delete targeting + unsaved-edits confirm
        // ------------------------------------------------------------------
        await page.evaluate(() => {
          const w = window as unknown as Record<string, any>;
          w.__FETCH_LOG__ = [];
          const store: Record<string, any[]> = {
            "bot-a": [
              {
                name: "shared-slug",
                title: "Bot A Template",
                description: "",
                category: "engineering",
                variables: [],
                body: "Bot A Body",
                source: "bot",
              },
            ],
            "bot-b": [],
          };
          w.__FETCH_HANDLER__ = async (url: string, init?: RequestInit) => {
            const u = new URL(url);
            const method = init?.method ?? "GET";
            if (u.pathname === "/api/v1/knowledge/templates" && method === "GET") {
              const bid = u.searchParams.get("botId") ?? "bot-a";
              return new Response(JSON.stringify({ templates: store[bid] ?? [] }), {
                status: 200,
                headers: { "content-type": "application/json" },
              });
            }
            if (u.pathname === "/api/v1/knowledge/templates" && method === "POST") {
              const payload = JSON.parse(String(init?.body ?? "{}"));
              const saved = {
                name: payload.name,
                title: payload.title,
                description: payload.description ?? "",
                category: payload.category ?? "engineering",
                variables: [],
                body: payload.body,
                source: payload.scope === "bot" ? "bot" : "global",
              };
              if (payload.scope === "bot" && payload.botId) {
                store[payload.botId] = [saved];
              }
              return new Response(
                JSON.stringify({ template: saved, path: "bots/b/templates/shared-slug.md", commitOid: "abc", changed: true }),
                { status: 200, headers: { "content-type": "application/json" } },
              );
            }
            if (u.pathname.startsWith("/api/v1/knowledge/templates/") && method === "DELETE") {
              const bid = u.searchParams.get("botId") ?? "";
              if (bid && store[bid]) store[bid] = [];
              return new Response(JSON.stringify({ ok: true, slug: "shared-slug", path: "", commitOid: "def", deleted: true }), {
                status: 200,
                headers: { "content-type": "application/json" },
              });
            }
            return new Response(JSON.stringify({ ok: true }), { status: 200 });
          };
          w.__HARNESS__.mount("PromptTemplateManagerModal", {
            hubUrl: "http://hub-a.test",
            activeBotId: "bot-a",
            open: true,
            onOpenChange: () => {},
            bots: [
              { id: "bot-a", name: "Bot A", defaultNodeId: "n1", defaultProvider: "m", defaultModel: "m", defaultEffort: "medium", permissionPolicy: "L1", homeDir: "/tmp" },
              { id: "bot-b", name: "Bot B", defaultNodeId: "n1", defaultProvider: "m", defaultModel: "m", defaultEffort: "medium", permissionPolicy: "L1", homeDir: "/tmp" },
            ],
          });
        });

        await page.waitForSelector('[data-testid="template-manager-item-shared-slug"]', { timeout: 5_000 });
        // Modify body to trigger dirty state -> clicking "新建模板" MUST show confirm dialog; Cancel keeps edits!
        await page.fill('[data-testid="template-form-body"]', "Unsaved edit");
        await page.click('[data-testid="template-manager-new-btn"]');
        await page.waitForSelector('[data-testid="confirm-dialog-cancel-btn"]', { timeout: 5_000 });
        await page.click('[data-testid="confirm-dialog-cancel-btn"]');
        expect(await page.locator('[data-testid="template-form-body"]').inputValue()).toBe("Unsaved edit");

        // Now confirm discarding to create a new bot-b template with the SAME slug "shared-slug"
        await page.click('[data-testid="template-manager-new-btn"]');
        await page.waitForSelector('[data-testid="confirm-dialog-confirm-btn"]', { timeout: 5_000 });
        await page.click('[data-testid="confirm-dialog-confirm-btn"]');

        await page.fill('[data-testid="template-form-name"]', "shared-slug");
        await page.fill('[data-testid="template-form-title"]', "Bot B Template");
        await page.selectOption('[data-testid="template-form-scope"]', "bot");
        await page.selectOption('[data-testid="template-form-bot-select"]', "bot-b");
        await page.fill('[data-testid="template-form-body"]', "Bot B Body");
        await page.click('[data-testid="template-form-save-btn"]');

        // Wait for reload to display Bot B's template title
        await page.waitForFunction(
          () =>
            (document.querySelector('[data-testid="template-form-title"]') as HTMLInputElement | null)?.value ===
            "Bot B Template",
          undefined,
          { timeout: 5_000 },
        );

        // Delete MUST target botId=bot-b, NOT bot-a!
        await page.click('[data-testid="template-form-delete-btn"]');
        await page.waitForSelector('[data-testid="confirm-dialog-confirm-btn"]', { timeout: 5_000 });
        await page.click('[data-testid="confirm-dialog-confirm-btn"]');
        await expect
          .poll(
            () =>
              page.evaluate(() =>
                ((window as unknown as Record<string, any>).__FETCH_LOG__ as Array<{ url: string; method: string }>).filter(
                  (x) => x.method === "DELETE",
                ),
              ),
            { timeout: 5_000 },
          )
          .toHaveLength(1);

        const deleteCalls = await page.evaluate(() =>
          ((window as unknown as Record<string, any>).__FETCH_LOG__ as Array<{ url: string; method: string }>).filter(
            (x) => x.method === "DELETE",
          ),
        );
        expect(deleteCalls).toHaveLength(1);
        expect(deleteCalls[0]!.url).toContain("botId=bot-b");

        // ------------------------------------------------------------------
        // 5. NodeDoctorModal: syncingNodeId & cross-node stale sync writeback fence
        // ------------------------------------------------------------------
        await page.evaluate(() => {
          const w = window as unknown as Record<string, any>;
          w.__RESOLVE_NODE_A_SYNC__ = null;
          w.__FETCH_HANDLER__ = async (url: string) => {
            if (url.endsWith("/nodes/node-a/doctor/sync")) {
              return await new Promise<Response>((resolve) => {
                w.__RESOLVE_NODE_A_SYNC__ = () =>
                  resolve(
                    new Response(
                      JSON.stringify({
                        ok: true,
                        report: {
                          scope: "all",
                          platform: "linux",
                          arch: "x64",
                          targetKey: "node-a-stale-sync",
                          dryRun: false,
                          allSynced: true,
                          actions: [
                            { name: "node-a-only-bin", kind: "standalone_binary", version: "1.0.0", status: "installed" },
                          ],
                          doctor: {
                            platform: "linux",
                            arch: "x64",
                            nodeVersion: "v22.0.0",
                            osSandbox: "none",
                            healthy: true,
                            checks: [{ name: "node-a-stale-check", status: "ok" }],
                          },
                        },
                      }),
                      { status: 200, headers: { "content-type": "application/json" } },
                    ),
                  );
              });
            }
            if (url.endsWith("/nodes/node-a/doctor")) {
              return new Response(
                JSON.stringify({
                  ok: true,
                  report: {
                    platform: "linux",
                    arch: "x64",
                    nodeVersion: "v22.0.0",
                    osSandbox: "none",
                    healthy: true,
                    checks: [{ name: "node-a-check", status: "ok" }],
                  },
                }),
                { status: 200, headers: { "content-type": "application/json" } },
              );
            }
            if (url.endsWith("/nodes/node-b/doctor")) {
              return new Response(
                JSON.stringify({
                  ok: true,
                  report: {
                    platform: "darwin",
                    arch: "arm64",
                    nodeVersion: "v22.14.0",
                    osSandbox: "seatbelt",
                    healthy: true,
                    checks: [{ name: "node-b-check", status: "ok" }],
                  },
                }),
                { status: 200, headers: { "content-type": "application/json" } },
              );
            }
            return new Response(JSON.stringify({ ok: true }), { status: 200 });
          };
          w.__HARNESS__.mount("NodeDoctorModal", {
            open: true,
            onOpenChange: () => {},
            hubUrl: "http://hub-a.test",
            node: {
              id: "node-a",
              name: "Node A",
              platform: "linux",
              arch: "x64",
              status: "online",
              lastHeartbeat: Date.now(),
              capabilities: { acpProviders: [], herdrCore: false, agentBrowser: false, osSandbox: "none", cow: "none" },
            },
          });
        });

        await page.waitForSelector('[data-testid="node-doctor-check-node-a-check"]', { timeout: 5_000 });
        await page.click('[data-testid="node-doctor-sync-btn"]');
        await page.waitForSelector('[data-testid="confirm-dialog-confirm-btn"]', { timeout: 5_000 });
        await page.click('[data-testid="confirm-dialog-confirm-btn"]');
        await page.waitForFunction(
          () => (document.querySelector('[data-testid="node-doctor-sync-btn"]') as HTMLButtonElement | null)?.disabled === true,
          undefined,
          { timeout: 5_000 },
        );

        // Switch modal to Node B while Node A sync is still running
        await page.evaluate(() => {
          const w = window as unknown as Record<string, any>;
          w.__SET_PROPS__((prev: any) => ({
            ...prev,
            node: {
              ...prev.node,
              id: "node-b",
              name: "Node B",
              platform: "darwin",
              arch: "arm64",
            },
          }));
        });
        await page.waitForSelector('[data-testid="node-doctor-check-node-b-check"]', { timeout: 5_000 });
        // Node B's controls MUST NOT be locked by Node A's in-flight sync!
        expect(await page.locator('[data-testid="node-doctor-sync-btn"]').isDisabled()).toBe(false);
        expect(await page.locator('[data-testid="node-doctor-rerun-btn"]').isDisabled()).toBe(false);

        // Now resolve Node A's stale sync -> MUST NOT overwrite Node B's report or sync results!
        await page.evaluate(() => {
          (window as unknown as Record<string, any>).__RESOLVE_NODE_A_SYNC__?.();
        });
        await page.waitForTimeout(100);
        expect(await page.locator('[data-testid="node-doctor-check-node-b-check"]').count()).toBe(1);
        expect(await page.locator('[data-testid="node-doctor-check-node-a-stale-check"]').count()).toBe(0);
        expect(await page.locator('[data-testid="node-doctor-sync-results"]').count()).toBe(0);

        // ------------------------------------------------------------------
        // 6. CustomQuotaProvidersSection: confirm delete, close stale edit form, toggle lock, hub reset
        // ------------------------------------------------------------------
        await page.evaluate(() => {
          const w = window as unknown as Record<string, any>;
          w.__FETCH_LOG__ = [];
          w.__RESOLVE_TOGGLE__ = null;
          const provider1 = {
            id: "gw-pool",
            displayName: "Gateway Pool",
            enabled: true,
            scope: "hub",
            kind: "http_json",
            url: "https://router.example.com/credits",
            method: "GET",
            redactedHeaderNames: [],
            timeoutMs: 15000,
            responseFormat: "nous_v1",
          };
          w.__FETCH_HANDLER__ = async (url: string, init?: RequestInit) => {
            const method = init?.method ?? "GET";
            if (url.includes("/custom-providers/gw-pool") && method === "DELETE") {
              return new Response(JSON.stringify({ ok: true }), { status: 200 });
            }
            if (url.includes("/custom-providers") && (method === "PUT" || method === "POST")) {
              return await new Promise<Response>((resolve) => {
                w.__RESOLVE_TOGGLE__ = () =>
                  resolve(
                    new Response(JSON.stringify({ provider: { ...provider1, enabled: false } }), {
                      status: 200,
                      headers: { "content-type": "application/json" },
                    }),
                  );
              });
            }
            return new Response(
              JSON.stringify({ providers: url.startsWith("http://hub-a.test") ? [provider1] : [] }),
              { status: 200, headers: { "content-type": "application/json" } },
            );
          };
          w.__HARNESS__.mount("CustomQuotaProvidersSection", {
            hubUrl: "http://hub-a.test",
            nodes: [],
          });
        });

        await page.waitForSelector('[data-testid="custom-quota-item-gw-pool"]', { timeout: 5_000 });
        // Toggle busy lock: click toggle once -> button disables until resolved
        await page.click('[data-testid="custom-quota-toggle-btn-gw-pool"]');
        expect(await page.locator('[data-testid="custom-quota-toggle-btn-gw-pool"]').isDisabled()).toBe(true);
        await page.evaluate(() => {
          (window as unknown as Record<string, any>).__RESOLVE_TOGGLE__?.();
        });
        await page.waitForFunction(
          () => (document.querySelector('[data-testid="custom-quota-toggle-btn-gw-pool"]') as HTMLButtonElement | null)?.disabled === false,
          undefined,
          { timeout: 5_000 },
        );

        // Open edit form for gw-pool, click Delete -> Cancel keeps it, Confirm deletes AND closes stale edit form!
        await page.click('[data-testid="custom-quota-edit-btn-gw-pool"]');
        await page.waitForSelector('[data-testid="custom-quota-provider-form"]', { timeout: 5_000 });
        await page.click('[data-testid="custom-quota-delete-btn-gw-pool"]');
        await page.waitForSelector('[data-testid="confirm-dialog-cancel-btn"]', { timeout: 5_000 });
        await page.click('[data-testid="confirm-dialog-cancel-btn"]');
        expect(await page.locator('[data-testid="custom-quota-item-gw-pool"]').count()).toBe(1);

        await page.click('[data-testid="custom-quota-delete-btn-gw-pool"]');
        await page.waitForSelector('[data-testid="confirm-dialog-confirm-btn"]', { timeout: 5_000 });
        await page.click('[data-testid="confirm-dialog-confirm-btn"]');
        await page.waitForFunction(
          () => document.querySelector('[data-testid="custom-quota-item-gw-pool"]') === null,
          undefined,
          { timeout: 5_000 },
        );
        expect(await page.locator('[data-testid="custom-quota-provider-form"]').count()).toBe(0);

        // Open create form and switch hubUrl -> form closes & providers reset
        await page.click('[data-testid="custom-quota-add-btn"]');
        await page.waitForSelector('[data-testid="custom-quota-provider-form"]', { timeout: 5_000 });
        await page.evaluate(() => {
          (window as unknown as Record<string, any>).__SET_PROPS__((prev: any) => ({
            ...prev,
            hubUrl: "http://hub-b.test",
          }));
        });
        await page.waitForFunction(
          () => document.querySelector('[data-testid="custom-quota-provider-form"]') === null,
          undefined,
          { timeout: 5_000 },
        );

        // ------------------------------------------------------------------
        // 7. FederationDashboardPanel: Hub switch clears stale data & always renders error banner
        // ------------------------------------------------------------------
        await page.evaluate(() => {
          const w = window as unknown as Record<string, any>;
          w.__HUB_A_FAIL_NEXT__ = false;
          w.__FETCH_HANDLER__ = async (url: string) => {
            if (url.startsWith("http://hub-a.test")) {
              if (w.__HUB_A_FAIL_NEXT__) {
                return new Response(JSON.stringify({ error: "Hub A transient refresh error" }), {
                  status: 500,
                  headers: { "content-type": "application/json" },
                });
              }
              return new Response(
                JSON.stringify({
                  peers: [
                    {
                      id: "peer-a",
                      label: "Peer A",
                      hubUrl: "http://peer-a.test",
                      allowedBots: [],
                      allowedCallerBots: [],
                      dlpEnabled: true,
                    },
                  ],
                  delegations: [],
                  summary: { activeCount: 0, completedCount: 0, failedCount: 0, cancelledCount: 0, totalCount: 0 },
                }),
                { status: 200, headers: { "content-type": "application/json" } },
              );
            }
            return new Response(JSON.stringify({ error: "Hub B federation unavailable" }), {
              status: 500,
              headers: { "content-type": "application/json" },
            });
          };
          w.__HARNESS__.mount("FederationDashboardPanel", {
            hubUrl: "http://hub-a.test",
          });
        });

        await page.waitForSelector('[data-testid="federation-peer-card-peer-a"]', { timeout: 5_000 });
        // Manual refresh error on Hub A STILL shows error banner even though overview was populated!
        await page.evaluate(() => {
          (window as unknown as Record<string, any>).__HUB_A_FAIL_NEXT__ = true;
        });
        await page.click('button[aria-label="刷新跨 Hub 联邦状态"]');
        await page.waitForSelector('[data-testid="federation-error-banner"]', { timeout: 5_000 });

        // Switch hubUrl to Hub B (which errors) -> Hub A's peer-a MUST be cleared AND Hub B error shown!
        await page.evaluate(() => {
          (window as unknown as Record<string, any>).__SET_PROPS__((prev: any) => ({
            ...prev,
            hubUrl: "http://hub-b.test",
          }));
        });
        await page.waitForFunction(
          () => document.querySelector('[data-testid="federation-peer-card-peer-a"]') === null,
          undefined,
          { timeout: 5_000 },
        );
        await page.waitForSelector('[data-testid="federation-error-banner"]', { timeout: 5_000 });

        // ------------------------------------------------------------------
        // 8. SidebarSessionRow: Enter+Blur, Escape+Blur, and IME+Blur single-shot guard
        // ------------------------------------------------------------------
        await page.evaluate(() => {
          const w = window as unknown as Record<string, any>;
          w.__COMMIT_COUNT__ = 0;
          w.__CANCEL_COUNT__ = 0;
          const sess = {
            id: "sess-1",
            botId: "bot-1",
            nodeId: "node-1",
            title: "Original",
            status: "idle",
            provider: "mock",
            model: "m1",
            effort: "medium",
            generation: 1,
            turnCount: 1,
            totalInputTokens: 0,
            totalCachedTokens: 0,
            totalOutputTokens: 0,
            createdAt: Date.now(),
            updatedAt: Date.now(),
          };
          w.__HARNESS__.mount("SidebarSessionRow", {
            chain: {
              logicalLaneId: "sess-1",
              latest: sess,
              allIds: ["sess-1"],
              generations: [sess],
              segmentCount: 1,
              generationIndex: 1,
              rolloverCount: 0,
            },
            section: "sessions",
            active: true,
            isRenaming: true,
            renameDraft: "Renamed Title",
            onChangeRenameDraft: () => {},
            onStartRename: () => {},
            onCancelRename: () => {
              w.__CANCEL_COUNT__ += 1;
            },
            onCommitRename: async () => {
              w.__COMMIT_COUNT__ += 1;
            },
            onNavigate: () => {},
            onTogglePin: async () => {},
            onArchive: async () => {},
            onDelete: async () => {},
          });
        });

        // Case A: Enter + immediate Blur -> commits ONCE
        const renameInput = page.locator('[data-testid="sidebar-rename-input"]');
        await renameInput.waitFor({ state: "visible", timeout: 5_000 });
        await renameInput.press("Enter");
        await renameInput.evaluate((el: HTMLInputElement) => el.blur());
        expect(await page.evaluate(() => (window as unknown as Record<string, any>).__COMMIT_COUNT__)).toBe(1);

        // Reset rename session (isRenaming false -> true)
        await page.evaluate(() => {
          const w = window as unknown as Record<string, any>;
          w.__COMMIT_COUNT__ = 0;
          w.__CANCEL_COUNT__ = 0;
          w.__SET_PROPS__((prev: any) => ({ ...prev, isRenaming: false }));
        });
        await renameInput.waitFor({ state: "hidden", timeout: 5_000 });
        await page.evaluate(() => {
          (window as unknown as Record<string, any>).__SET_PROPS__((prev: any) => ({ ...prev, isRenaming: true }));
        });
        await renameInput.waitFor({ state: "visible", timeout: 5_000 });

        // Case B: Escape + immediate Blur -> cancels ONCE, commits ZERO
        await renameInput.press("Escape");
        await renameInput.evaluate((el: HTMLInputElement) => el.blur());
        expect(await page.evaluate(() => (window as unknown as Record<string, any>).__CANCEL_COUNT__)).toBe(1);
        expect(await page.evaluate(() => (window as unknown as Record<string, any>).__COMMIT_COUNT__)).toBe(0);

        // Reset rename session again for Case C: active CJK IME composition + Blur -> commits ZERO
        await page.evaluate(() => {
          const w = window as unknown as Record<string, any>;
          w.__COMMIT_COUNT__ = 0;
          w.__SET_PROPS__((prev: any) => ({ ...prev, isRenaming: false }));
        });
        await renameInput.waitFor({ state: "hidden", timeout: 5_000 });
        await page.evaluate(() => {
          (window as unknown as Record<string, any>).__SET_PROPS__((prev: any) => ({ ...prev, isRenaming: true }));
        });
        await renameInput.waitFor({ state: "visible", timeout: 5_000 });
        await renameInput.evaluate((el: HTMLInputElement) => {
          el.dispatchEvent(new CompositionEvent("compositionstart", { bubbles: true, data: "zhong" }));
          el.blur();
        });
        expect(await page.evaluate(() => (window as unknown as Record<string, any>).__COMMIT_COUNT__)).toBe(0);

        // ------------------------------------------------------------------
        // 9. LifecycleHooksStudio: dry-run clear, Hub switch closes modal & clears stale list, Set delete lock
        // ------------------------------------------------------------------
        await page.evaluate(() => {
          const w = window as unknown as Record<string, any>;
          w.__DELETE_RESOLVERS__ = {};
          const hooks = [
            {
              id: "hook-1",
              name: "Hook 1",
              kind: "guard",
              events: ["before_tool_call"],
              handlerType: "declarative",
              decision: "deny",
              timeoutMs: 2000,
              failPolicy: "fail_closed",
              enabled: true,
              priority: 0,
            },
            {
              id: "hook-2",
              name: "Hook 2",
              kind: "guard",
              events: ["before_tool_call"],
              handlerType: "declarative",
              decision: "deny",
              timeoutMs: 2000,
              failPolicy: "fail_closed",
              enabled: true,
              priority: 1,
            },
          ];
          w.__FETCH_HANDLER__ = async (url: string, init?: RequestInit) => {
            const method = init?.method ?? "GET";
            if (url.endsWith("/api/v1/hooks/dry-run")) {
              return new Response(
                JSON.stringify({
                  event: "before_tool_call",
                  effectiveDecision: "deny",
                  dryRun: true,
                  matchedHooks: [
                    { id: "hook-1", name: "Hook 1", kind: "guard", action: "deny", durationMs: 1 },
                  ],
                }),
                { status: 200, headers: { "content-type": "application/json" } },
              );
            }
            if (method === "DELETE") {
              const id = url.split("/").pop()!;
              return await new Promise<Response>((resolve) => {
                w.__DELETE_RESOLVERS__[id] = () =>
                  resolve(new Response(JSON.stringify({ ok: true, id }), { status: 200 }));
              });
            }
            return new Response(JSON.stringify({ hook: hooks[0] }), { status: 200 });
          };
          w.__HARNESS__.mount("LifecycleHooksStudio", {
            hubUrl: "http://hub-a.test",
            hooks,
            runs: [],
            loading: false,
            onRefresh: () => {},
            onHooksMutated: () => {},
          });
        });

        // Run dry-run -> result appears
        await page.click('[data-testid="dry-run-submit-btn"]');
        await page.waitForSelector('[data-testid="dry-run-result"]', { timeout: 5_000 });

        // Concurrent deletes on hook-1 and hook-2: resolving hook-1 MUST keep hook-2 disabled!
        await page.click('[data-testid="hook-delete-hook-1"]');
        await page.waitForSelector('[data-testid="confirm-dialog-confirm-btn"]', { timeout: 5_000 });
        await page.click('[data-testid="confirm-dialog-confirm-btn"]');
        await page.click('[data-testid="hook-delete-hook-2"]');
        await page.waitForSelector('[data-testid="confirm-dialog-confirm-btn"]', { timeout: 5_000 });
        await page.click('[data-testid="confirm-dialog-confirm-btn"]');

        expect(await page.locator('[data-testid="hook-delete-hook-1"]').isDisabled()).toBe(true);
        expect(await page.locator('[data-testid="hook-delete-hook-2"]').isDisabled()).toBe(true);

        await page.evaluate(() => {
          (window as unknown as Record<string, any>).__DELETE_RESOLVERS__["hook-1"]?.();
        });
        await page.waitForFunction(
          () => (document.querySelector('[data-testid="hook-delete-hook-1"]') as HTMLButtonElement | null)?.disabled === false,
          undefined,
          { timeout: 5_000 },
        );
        // Sibling hook-2 MUST remain disabled AND dry-run result MUST be cleared after mutation!
        expect(await page.locator('[data-testid="hook-delete-hook-2"]').isDisabled()).toBe(true);
        expect(await page.locator('[data-testid="dry-run-result"]').count()).toBe(0);

        // Open modal + re-run dry-run, then switch hubUrl -> modal closes, dry-run clears, stale hooks hidden!
        await page.click('[data-testid="dry-run-submit-btn"]');
        await page.waitForSelector('[data-testid="dry-run-result"]', { timeout: 5_000 });
        await page.click('[data-testid="hook-create-btn"]');
        await page.waitForSelector('[data-testid="hook-create-modal"]', { timeout: 5_000 });
        await page.evaluate(() => {
          (window as unknown as Record<string, any>).__SET_PROPS__((prev: any) => ({
            ...prev,
            hubUrl: "http://hub-b.test",
          }));
        });
        await page.waitForFunction(
          () => document.querySelector('[data-testid="hook-create-modal"]') === null,
          undefined,
          { timeout: 5_000 },
        );
        expect(await page.locator('[data-testid="dry-run-result"]').count()).toBe(0);
        expect(await page.locator('[data-testid="hook-item-hook-1"]').count()).toBe(0);

        // ------------------------------------------------------------------
        // 10a. NodeCliVersionsSection: Set<string> updatingClis prevents sibling busy stomp
        // ------------------------------------------------------------------
        await page.evaluate(() => {
          const w = window as unknown as Record<string, any>;
          w.__CLI_RESOLVERS__ = {};
          w.__FETCH_HANDLER__ = async (_url: string, init?: RequestInit) => {
            const payload = JSON.parse(String(init?.body ?? "{}"));
            return await new Promise<Response>((resolve) => {
              w.__CLI_RESOLVERS__[payload.cli] = () =>
                resolve(
                  new Response(JSON.stringify({ ok: true, previousVersion: "1.0.0", newVersion: "2.0.0" }), {
                    status: 200,
                    headers: { "content-type": "application/json" },
                  }),
                );
            });
          };
          w.__HARNESS__.mount("NodeCliVersionsSection", {
            hubUrl: "http://hub-a.test",
            nodeId: "node-1",
            nodeDisplayName: "Dev Box",
            online: true,
            report: {
              nodeId: "node-1",
              platform: "linux",
              arch: "x64",
              status: "ok",
              checkedAt: Date.now(),
              cached: false,
              outdatedCount: 2,
              entries: [
                {
                  id: "cli-a",
                  displayName: "CLI A",
                  category: "agent_cli",
                  installed: true,
                  installedVersion: "1.0.0",
                  latestVersion: "2.0.0",
                  status: "outdated",
                  installSource: "npm_global",
                  writable: true,
                  updatePlan: { runnable: true, command: "npm i -g cli-a" },
                  checkedAt: Date.now(),
                },
                {
                  id: "cli-b",
                  displayName: "CLI B",
                  category: "agent_cli",
                  installed: true,
                  installedVersion: "1.0.0",
                  latestVersion: "2.0.0",
                  status: "outdated",
                  installSource: "npm_global",
                  writable: true,
                  updatePlan: { runnable: true, command: "npm i -g cli-b" },
                  checkedAt: Date.now(),
                },
              ],
            },
          });
        });

        await page.click('[data-testid="node-cli-versions-toggle-node-1"]');
        await page.click('[data-testid="node-cli-update-node-1-cli-a"]');
        await page.waitForSelector('[data-testid="confirm-dialog-confirm-btn"]', { timeout: 5_000 });
        await page.click('[data-testid="confirm-dialog-confirm-btn"]');
        await page.click('[data-testid="node-cli-update-node-1-cli-b"]');
        await page.waitForSelector('[data-testid="confirm-dialog-confirm-btn"]', { timeout: 5_000 });
        await page.click('[data-testid="confirm-dialog-confirm-btn"]');

        expect(await page.locator('[data-testid="node-cli-update-node-1-cli-a"]').isDisabled()).toBe(true);
        expect(await page.locator('[data-testid="node-cli-update-node-1-cli-b"]').isDisabled()).toBe(true);

        // Resolving CLI A MUST NOT clear CLI B's busy state!
        await page.evaluate(() => {
          (window as unknown as Record<string, any>).__CLI_RESOLVERS__["cli-a"]?.();
        });
        await page.waitForFunction(
          () => (document.querySelector('[data-testid="node-cli-update-node-1-cli-a"]') as HTMLButtonElement | null)?.disabled === false,
          undefined,
          { timeout: 5_000 },
        );
        expect(await page.locator('[data-testid="node-cli-update-node-1-cli-b"]').isDisabled()).toBe(true);

        // ------------------------------------------------------------------
        // 10b. KnowledgeHistoryAndDoctorPanel: AbortController + seqRef fence on filter toggle
        // ------------------------------------------------------------------
        await page.evaluate(() => {
          const w = window as unknown as Record<string, any>;
          w.__RESOLVE_SLOW_UNFILTERED__ = null;
          w.__FETCH_HANDLER__ = async (url: string) => {
            if (url.includes("/api/v1/knowledge/diagnostics")) {
              return new Response(
                JSON.stringify({ healthy: true, invalidSkills: [], shadowedSkills: [], staleInvariants: [] }),
                { status: 200, headers: { "content-type": "application/json" } },
              );
            }
            if (url.includes("/api/v1/knowledge/commits/")) {
              return new Response(
                JSON.stringify({
                  sha: "sha_filtered",
                  shortSha: "sha_fil",
                  message: "Filtered commit",
                  authoredAtMs: Date.now(),
                  filesChanged: ["global/INVARIANTS.md"],
                  diff: "+ok",
                }),
                { status: 200, headers: { "content-type": "application/json" } },
              );
            }
            if (url.includes("/api/v1/knowledge/history")) {
              if (url.includes("path=")) {
                // Fast filtered response
                return new Response(
                  JSON.stringify({
                    commits: [
                      {
                        sha: "sha_filtered",
                        shortSha: "sha_fil",
                        message: "Filtered commit",
                        authoredAtMs: Date.now(),
                        filesChanged: ["global/INVARIANTS.md"],
                      },
                    ],
                  }),
                  { status: 200, headers: { "content-type": "application/json" } },
                );
              }
              // Slow unfiltered response that resolves AFTER filtered response
              return await new Promise<Response>((resolve) => {
                w.__RESOLVE_SLOW_UNFILTERED__ = () =>
                  resolve(
                    new Response(
                      JSON.stringify({
                        commits: [
                          {
                            sha: "sha_unfiltered_stale",
                            shortSha: "sha_unf",
                            message: "Stale unfiltered commit",
                            authoredAtMs: Date.now(),
                            filesChanged: ["other.md"],
                          },
                        ],
                      }),
                      { status: 200, headers: { "content-type": "application/json" } },
                    ),
                  );
              });
            }
            return new Response(JSON.stringify({ ok: true }), { status: 200 });
          };
          w.__HARNESS__.mount("KnowledgeHistoryAndDoctorPanel", {
            hubUrl: "http://hub-a.test",
            theme: "light",
            activeFilePath: "global/INVARIANTS.md",
          });
        });

        // Toggle "仅看当前文件" while initial unfiltered loadHistory is still pending
        await page.waitForSelector('[data-testid="knowledge-filter-active-file"]', { timeout: 5_000 });
        await page.click('[data-testid="knowledge-filter-active-file"]');
        await page.waitForSelector('[data-commit-sha="sha_filtered"]', { timeout: 5_000 });

        // Resolve stale slow unfiltered response -> MUST NOT overwrite filtered commit list!
        await page.evaluate(() => {
          (window as unknown as Record<string, any>).__RESOLVE_SLOW_UNFILTERED__?.();
        });
        await page.waitForTimeout(100);
        expect(await page.locator('[data-commit-sha="sha_filtered"]').count()).toBe(1);
        expect(await page.locator('[data-commit-sha="sha_unfiltered_stale"]').count()).toBe(0);

        expect(pageErrors).toEqual([]);
        expect(badResponses).toEqual([]);
      } finally {
        for (const fn of cleanups.splice(0).reverse()) {
          await fn();
        }
      }
    },
  );
});
