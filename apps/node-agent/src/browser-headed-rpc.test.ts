import { mkdirSync, realpathSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { HubServer } from "@nous/hub";
import {
  BrowserBridge,
  type BrowserCliExecutor,
  type BrowserCliRunOptions,
} from "@nous/node-runtimes";
import { NodeAgent } from "./index.js";

interface MockTab {
  tabId: string;
  targetId: string;
  label: string | null;
  title: string;
  url: string;
  active: boolean;
}

interface MockSessionState {
  running: boolean;
  headed: boolean;
  tabs: MockTab[];
  seq: number;
}

async function waitFor<T>(
  fn: () => T | Promise<T | null | undefined | false> | null | undefined | false,
  timeoutMs = 10_000,
  label = "condition",
): Promise<T> {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    const val = await fn();
    if (val) return val;
    await new Promise((r) => setTimeout(r, 30));
  }
  throw new Error(`waitFor(${label}) timed out after ${timeoutMs}ms`);
}

function stripGlobalFlags(args: string[]): {
  sessionName: string;
  headed: boolean;
  cmdArgs: string[];
} {
  let sessionName = "default";
  let headed = false;
  let i = 0;
  while (i < args.length) {
    const tok = args[i]!;
    if (tok === "--session" && i + 1 < args.length) {
      sessionName = args[i + 1]!;
      i += 2;
      continue;
    }
    if ((tok === "--profile" || tok === "--allowed-domains" || tok === "--cdp") && i + 1 < args.length) {
      i += 2;
      continue;
    }
    if (tok === "--headed") {
      headed = true;
      i += 1;
      continue;
    }
    if (tok === "--observe") {
      i += 1;
      continue;
    }
    break;
  }
  return { sessionName, headed, cmdArgs: args.slice(i) };
}

function createMockExecutor(): {
  executor: BrowserCliExecutor;
  calls: Array<{ args: string[]; headed: boolean }>;
  sessions: Map<string, MockSessionState>;
} {
  const calls: Array<{ args: string[]; headed: boolean }> = [];
  const sessions = new Map<string, MockSessionState>();

  const getState = (sessionName: string): MockSessionState => {
    let s = sessions.get(sessionName);
    if (!s) {
      s = { running: false, headed: false, tabs: [], seq: 0 };
      sessions.set(sessionName, s);
    }
    return s;
  };

  const executor: BrowserCliExecutor = {
    async run(args: string[], _env?: NodeJS.ProcessEnv, _opts?: BrowserCliRunOptions) {
      const { sessionName, headed, cmdArgs } = stripGlobalFlags(args);
      calls.push({ args: [...args], headed });
      const state = getState(sessionName);

      if (cmdArgs[0] === "get" && cmdArgs[1] === "cdp-url") {
        return {
          stdout: JSON.stringify({ success: false, data: null, error: "no cdp" }),
          stderr: "",
        };
      }
      if (cmdArgs[0] === "open") {
        const url = cmdArgs[cmdArgs.length - 1] ?? "about:blank";
        state.running = true;
        state.headed = headed;
        if (state.tabs.length === 0) {
          state.seq += 1;
          state.tabs.push({
            tabId: `t_${state.seq}`,
            targetId: `TGT_${state.seq}`,
            label: null,
            title: url === "about:blank" ? "about:blank" : "Loaded Page",
            url,
            active: true,
          });
        } else {
          const active = state.tabs.find((t) => t.active) ?? state.tabs[0]!;
          active.url = url;
          active.title = "Loaded Page";
        }
        return { stdout: "OK", stderr: "" };
      }
      if (cmdArgs[0] === "close") {
        state.running = false;
        state.tabs = [];
        return { stdout: "OK", stderr: "" };
      }
      if (cmdArgs[0] === "tab" && cmdArgs[1] === "list") {
        return {
          stdout: JSON.stringify({
            success: true,
            data: {
              tabs: state.tabs.map((t, index) => ({
                index,
                tabId: t.tabId,
                targetId: t.targetId,
                label: t.label,
                title: t.title,
                url: t.url,
                active: t.active,
              })),
            },
          }),
          stderr: "",
        };
      }
      if (cmdArgs[0] === "tab" && cmdArgs[1] === "new") {
        const labelIdx = cmdArgs.indexOf("--label");
        const label = labelIdx >= 0 ? (cmdArgs[labelIdx + 1] ?? null) : null;
        const url = cmdArgs[cmdArgs.length - 1] ?? "about:blank";
        state.running = true;
        state.headed = headed;
        for (const t of state.tabs) t.active = false;
        state.seq += 1;
        state.tabs.push({
          tabId: `t_${state.seq}`,
          targetId: `TGT_${state.seq}`,
          label,
          title: "Loaded Page",
          url,
          active: true,
        });
        return { stdout: "OK", stderr: "" };
      }
      if (cmdArgs[0] === "tab" && cmdArgs[1] === "close") {
        const target = cmdArgs[2];
        state.tabs = state.tabs.filter(
          (t) => t.tabId !== target && t.targetId !== target && t.label !== target,
        );
        if (state.tabs.length > 0 && !state.tabs.some((t) => t.active)) {
          state.tabs[0]!.active = true;
        }
        return { stdout: "OK", stderr: "" };
      }
      if (cmdArgs[0] === "tab" && cmdArgs.length === 2) {
        const target = cmdArgs[1];
        for (const t of state.tabs) {
          t.active = t.label === target || t.tabId === target || t.targetId === target;
        }
        return { stdout: "OK", stderr: "" };
      }
      if (cmdArgs[0] === "get" && cmdArgs[1] === "url") {
        const active = state.tabs.find((t) => t.active) ?? state.tabs[0];
        return { stdout: active?.url ?? "about:blank", stderr: "" };
      }
      if (cmdArgs[0] === "eval") {
        return { stdout: '"complete"', stderr: "" };
      }
      if (cmdArgs[0] === "snapshot") {
        return { stdout: "@e1 [button] Continue", stderr: "" };
      }
      return { stdout: "OK", stderr: "" };
    },
  };

  return { executor, calls, sessions };
}

describe("NodeAgent Browser Headed Escalation, Focus Window RPCs & Lease Reconnect Reconciliation", () => {
  const cleanups: Array<() => Promise<void> | void> = [];

  afterEach(async () => {
    for (const fn of cleanups.splice(0).reverse()) {
      try {
        await fn();
      } catch {
        // ignore cleanup error
      }
    }
  });

  function makeRoot(prefix: string): string {
    const dir = join(tmpdir(), `${prefix}-${Date.now()}-${Math.random().toString(36).slice(2, 6)}`);
    mkdirSync(dir, { recursive: true });
    const real = realpathSync(dir);
    cleanups.push(() => rmSync(real, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 }));
    return real;
  }

  it("wires browser.escalate_mode & browser.focus_window RPCs and preserves launchMode/inputMode across node.register reconnect", async () => {
    const root = makeRoot("nous-na-headed-rpc");
    const dbPath = join(root, "hub.sqlite");
    const knowledgeDir = join(root, "knowledge");
    const artifactDir = join(root, "artifacts");

    const hub = new HubServer({
      dbPath,
      knowledgeDir,
      artifactDir,
      port: 0,
      outboxPollMs: 50,
      browserLeaseSweepIntervalMs: 0,
    });
    const hubInfo = await hub.start();
    cleanups.push(() => hub.stop());

    const mockCli = createMockExecutor();
    const bridge = new BrowserBridge({
      binaryPath: "/mock/agent-browser",
      profilesDir: join(root, "profiles"),
      executor: mockCli.executor,
      hasGraphicalDesktop: () => true,
      focusNativeWindow: async () => ({ focused: true, method: "mock-activator" }),
    });

    const agent = new NodeAgent({
      nodeId: "node-headed-e2e",
      hubWsUrl: hubInfo.wsNodeUrl,
      keyDir: join(root, "keys"),
      allowedRoots: [root],
      browserBridge: bridge,
    });
    await agent.start();
    cleanups.push(() => agent.stop());

    // Node advertises hasGraphicalDesktop: true from BrowserBridge
    await waitFor(
      () => hub.orchestrator.getNode("node-headed-e2e")?.status === "online",
      5_000,
      "node online",
    );
    expect(hub.orchestrator.getNode("node-headed-e2e")?.capabilities.hasGraphicalDesktop).toBe(true);

    const bot = hub.orchestrator.createBot({
      name: "headed-e2e-bot",
      defaultNodeId: "node-headed-e2e",
      defaultProvider: "mock",
      defaultModel: "m1",
      homeDir: root,
    });
    const sess = hub.orchestrator.createSession({ botId: bot.id });
    const authHeaders = {
      authorization: `Bearer ${hub.apiToken}`,
      "content-type": "application/json",
    };

    // 1. Acquire headless lease with smooth inputMode
    const acqRes = await fetch(`${hubInfo.baseUrl}/api/v1/nodes/node-headed-e2e/browser/lease`, {
      method: "POST",
      headers: authHeaders,
      body: JSON.stringify({
        profileId: "work-headed",
        sessionId: sess.id,
        initialUrl: "https://portal.example.test/home",
        launchMode: "headless",
        inputMode: "smooth",
      }),
    });
    expect(acqRes.status).toBe(201);
    const acqBody = (await acqRes.json()) as {
      lease: { leaseId: string; launchMode: string; inputMode: string };
    };
    const leaseId = acqBody.lease.leaseId;
    expect(acqBody.lease.launchMode).toBe("headless");
    expect(acqBody.lease.inputMode).toBe("smooth");

    // 2. Escalate headless -> headed via REST -> NodeAgent RPC browser.escalate_mode
    const escRes = await fetch(
      `${hubInfo.baseUrl}/api/v1/nodes/node-headed-e2e/browser/profiles/work-headed/escalate`,
      {
        method: "POST",
        headers: authHeaders,
        body: JSON.stringify({
          leaseId,
          targetMode: "headed",
          inputMode: "human",
          focusWindow: true,
        }),
      },
    );
    expect(escRes.status).toBe(200);
    const escBody = (await escRes.json()) as {
      profileId: string;
      launchMode: string;
      inputMode: string;
      escalated: boolean;
      focused: boolean;
      leaseIds: string[];
    };
    expect(escBody.launchMode).toBe("headed");
    expect(escBody.inputMode).toBe("human");
    expect(escBody.escalated).toBe(true);
    expect(escBody.focused).toBe(true);
    expect(escBody.leaseIds).toContain(leaseId);
    expect(mockCli.calls.some((c) => c.headed)).toBe(true);

    // 3. Focus window via REST -> NodeAgent RPC browser.focus_window
    const focusRes = await fetch(
      `${hubInfo.baseUrl}/api/v1/nodes/node-headed-e2e/browser/profiles/work-headed/focus-window`,
      {
        method: "POST",
        headers: authHeaders,
        body: JSON.stringify({ leaseId }),
      },
    );
    expect(focusRes.status).toBe(200);
    const focusBody = (await focusRes.json()) as {
      focused: boolean;
      tabBroughtToFront: boolean;
      method: string;
    };
    expect(focusBody.focused).toBe(true);
    expect(focusBody.tabBroughtToFront).toBe(true);
    expect(focusBody.method).toContain("mock-activator");

    // 4. Verify NodeAgent's activeBrowserLeases preserves launchMode & inputMode on Hub reconnect reconciliation
    const listedLeases = bridge.listLeases("work-headed");
    expect(listedLeases[0]?.launchMode).toBe("headed");
    expect(listedLeases[0]?.inputMode).toBe("human");

    // Clear Hub in-memory registry and simulate Hub restart / node reconnect
    const hubPort = hubInfo.port;
    const savedApiToken = hub.apiToken;
    await hub.stop();

    const hub2 = new HubServer({
      dbPath,
      knowledgeDir,
      artifactDir,
      port: hubPort,
      apiToken: savedApiToken,
      outboxPollMs: 50,
      browserLeaseSweepIntervalMs: 0,
    });
    await hub2.start();
    cleanups.push(() => hub2.stop());

    await waitFor(
      () => hub2.browserLeases.get(leaseId)?.launchMode === "headed",
      10_000,
      "reconciled headed lease after node reconnect",
    );
    const reconciled = hub2.browserLeases.get(leaseId);
    expect(reconciled?.launchMode).toBe("headed");
    expect(reconciled?.inputMode).toBe("human");
  }, 30_000);
});
