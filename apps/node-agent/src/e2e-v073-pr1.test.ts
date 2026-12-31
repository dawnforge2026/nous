import {
  mkdirSync,
  realpathSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import { createRequire } from "node:module";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { afterEach, describe, expect, it } from "vitest";
import { HubServer } from "@nous/hub";
import {
  BrowserBridge,
  type BrowserCliExecutor,
  type BrowserCliRunOptions,
} from "@nous/node-runtimes";
import { NodeAgent } from "./index.js";

const require = createRequire(import.meta.url);
const __dirname = dirname(fileURLToPath(import.meta.url));
const MOCK_AGENT = join(__dirname, "..", "..", "..", "spikes", "src", "mock-acp-agent.ts");

const FAKE_JPEG_BYTES = Buffer.from([
  0xff, 0xd8, 0xff, 0xe0, 0x00, 0x10, 0x4a, 0x46, 0x49, 0x46, 0x00, 0x01, 0x01, 0x00, 0x00, 0x01,
  0x00, 0x01, 0x00, 0x00, 0xff, 0xd9,
]);

async function waitFor<T>(
  fn: () => T | Promise<T | null | undefined | false> | null | undefined | false,
  timeoutMs = 15_000,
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
  tabs: MockTab[];
  seq: number;
}

interface RecordedCliCall {
  args: string[];
  env?: NodeJS.ProcessEnv;
}

function stripGlobalPrefix(args: string[]): {
  sessionName: string;
  cmdArgs: string[];
} {
  let sessionName = "default";
  let i = 0;
  while (i < args.length) {
    const token = args[i]!;
    if (token === "--session" && i + 1 < args.length) {
      sessionName = args[i + 1]!;
      i += 2;
      continue;
    }
    if ((token === "--profile" || token === "--allowed-domains") && i + 1 < args.length) {
      i += 2;
      continue;
    }
    if (token === "--observe") {
      i += 1;
      continue;
    }
    break;
  }
  return { sessionName, cmdArgs: args.slice(i) };
}

function createMockBrowserExecutor(opts: {
  onCommand?: (
    cmdArgs: string[],
    state: MockSessionState,
    runOpts?: BrowserCliRunOptions,
  ) => Promise<{ stdout: string; stderr: string } | null> | { stdout: string; stderr: string } | null;
} = {}): {
  executor: BrowserCliExecutor;
  calls: RecordedCliCall[];
  sessions: Map<string, MockSessionState>;
} {
  const calls: RecordedCliCall[] = [];
  const sessions = new Map<string, MockSessionState>();

  const getState = (sessionName: string): MockSessionState => {
    let state = sessions.get(sessionName);
    if (!state) {
      state = { running: false, tabs: [], seq: 0 };
      sessions.set(sessionName, state);
    }
    return state;
  };

  const executor: BrowserCliExecutor = {
    async run(args, env, runOpts) {
      calls.push({ args: [...args], env });
      const { sessionName, cmdArgs } = stripGlobalPrefix(args);
      const state = getState(sessionName);

      if (opts.onCommand) {
        const overridden = await opts.onCommand(cmdArgs, state, runOpts);
        if (overridden !== null) {
          return overridden;
        }
      }

      if (cmdArgs[0] === "get" && cmdArgs[1] === "cdp-url") {
        if (!state.running) {
          return {
            stdout: JSON.stringify({ success: false, data: null, error: "Browser not launched" }),
            stderr: "",
          };
        }
        return {
          stdout: JSON.stringify({
            success: true,
            data: { cdpUrl: `ws://127.0.0.1:9222/devtools/browser/${sessionName}` },
          }),
          stderr: "",
        };
      }

      if (cmdArgs[0] === "open") {
        const url = cmdArgs[cmdArgs.length - 1] ?? "about:blank";
        state.running = true;
        const active = state.tabs.find((t) => t.active);
        if (active) {
          active.url = url;
        } else {
          state.seq += 1;
          state.tabs.push({
            tabId: `t${state.seq}`,
            targetId: `tgt-${state.seq}`,
            label: null,
            title: "Initial",
            url,
            active: true,
          });
        }
        return { stdout: `Opened ${url}`, stderr: "" };
      }

      if (cmdArgs[0] === "tab" && cmdArgs[1] === "new") {
        state.running = true;
        const labelIdx = cmdArgs.indexOf("--label");
        const label = labelIdx >= 0 ? (cmdArgs[labelIdx + 1] ?? null) : null;
        const url = cmdArgs[cmdArgs.length - 1] ?? "about:blank";
        for (const t of state.tabs) t.active = false;
        state.seq += 1;
        state.tabs.push({
          tabId: `t${state.seq}`,
          targetId: `tgt-${state.seq}`,
          label,
          title: `Tab ${label ?? state.seq}`,
          url,
          active: true,
        });
        return { stdout: "OK", stderr: "" };
      }

      if (cmdArgs[0] === "tab" && cmdArgs[1] === "list") {
        return {
          stdout: JSON.stringify({ success: true, data: { tabs: state.tabs } }),
          stderr: "",
        };
      }

      if (cmdArgs[0] === "tab" && cmdArgs[1] === "close") {
        const handle = cmdArgs[2];
        state.tabs = state.tabs.filter(
          (t) => t.targetId !== handle && t.tabId !== handle && t.label !== handle,
        );
        if (state.tabs.length > 0 && !state.tabs.some((t) => t.active)) {
          state.tabs[state.tabs.length - 1]!.active = true;
        }
        return { stdout: "OK", stderr: "" };
      }

      if (cmdArgs[0] === "tab" && cmdArgs.length === 2) {
        const handle = cmdArgs[1];
        for (const t of state.tabs) {
          t.active = t.label === handle || t.targetId === handle || t.tabId === handle;
        }
        return { stdout: "OK", stderr: "" };
      }

      if (cmdArgs[0] === "close") {
        state.running = false;
        state.tabs = [];
        return { stdout: "Closed", stderr: "" };
      }

      if (cmdArgs[0] === "get" && cmdArgs[1] === "url") {
        const active = state.tabs.find((t) => t.active) ?? state.tabs[0];
        return { stdout: active?.url ?? "about:blank", stderr: "" };
      }

      if (cmdArgs[0] === "snapshot") {
        return {
          stdout: '[button @e1 "Submit"] [textbox @e2 "Query"] [input @e3 type="file"]',
          stderr: "",
        };
      }

      if (cmdArgs[0] === "screenshot") {
        const outPath = cmdArgs[cmdArgs.length - 1]!;
        writeFileSync(outPath, FAKE_JPEG_BYTES);
        return {
          stdout: JSON.stringify({ success: true, data: { path: outPath } }),
          stderr: "",
        };
      }

      if (cmdArgs[0] === "network" && cmdArgs[1] === "requests") {
        return {
          stdout: JSON.stringify({
            success: true,
            data: {
              requests: [
                {
                  requestId: "req-1",
                  method: "GET",
                  url: "https://app.example.com/api/orders?page=2&token=URL_SECRET_TOKEN_666",
                  status: 200,
                  resourceType: "fetch",
                  durationMs: 42,
                  headers: {
                    Cookie: "sid=SUPER_SECRET_COOKIE_999",
                    Authorization: "Bearer SUPER_SECRET_BEARER_888",
                  },
                  responseHeaders: {
                    "Set-Cookie": "auth=LEAKED_SET_COOKIE_777",
                  },
                },
              ],
            },
          }),
          stderr: "",
        };
      }

      if (cmdArgs[0] === "errors") {
        return {
          stdout: JSON.stringify({ success: true, data: { errors: [] } }),
          stderr: "",
        };
      }

      if (cmdArgs[0] === "console") {
        return {
          stdout: JSON.stringify({ success: true, data: { messages: ["App ready"] } }),
          stderr: "",
        };
      }

      if (cmdArgs[0] === "upload") {
        return { stdout: `Uploaded ${cmdArgs.slice(2).join(",")}`, stderr: "" };
      }

      return { stdout: `OK:${cmdArgs[0] ?? "noop"}`, stderr: "" };
    },
  };

  return { executor, calls, sessions };
}

async function callMcpTool(
  hub: HubServer,
  baseUrl: string,
  sessionId: string,
  toolName: string,
  args: Record<string, unknown>,
): Promise<{ isError: boolean; text: string; data?: Record<string, unknown> }> {
  const token = hub.tools.signSessionToken(sessionId);
  const res = await fetch(`${baseUrl}/mcp/v1/sessions/${encodeURIComponent(sessionId)}`, {
    method: "POST",
    headers: {
      authorization: `Bearer ${token}`,
      "content-type": "application/json",
    },
    body: JSON.stringify({
      jsonrpc: "2.0",
      id: `mcp_${Date.now()}_${Math.random().toString(36).slice(2, 6)}`,
      method: "tools/call",
      params: { name: toolName, arguments: args },
    }),
  });
  expect(res.status).toBe(200);
  const payload = (await res.json()) as {
    result?: { isError?: boolean; content?: Array<{ text?: string }> };
    error?: { message?: string };
  };
  if (payload.error) {
    return { isError: true, text: payload.error.message ?? JSON.stringify(payload.error) };
  }
  const text = payload.result?.content?.[0]?.text ?? "";
  let data: Record<string, unknown> | undefined;
  try {
    const parsed = JSON.parse(text) as unknown;
    if (parsed && typeof parsed === "object" && !Array.isArray(parsed)) {
      data = parsed as Record<string, unknown>;
    }
  } catch {
    data = undefined;
  }
  return {
    isError: Boolean(payload.result?.isError),
    text,
    data,
  };
}

describe("v0.7.3 PR-1 Multi-Component E2E: Non-Worktree Rollback + Web CUA Security, Containment & MCP Lifecycle", () => {
  const cleanups: Array<() => Promise<void> | void> = [];

  afterEach(async () => {
    for (const fn of cleanups.splice(0).reverse()) {
      try {
        await fn();
      } catch {
        // Ensure later cleanups still execute
      }
    }
  });

  function makeWorkRoot(prefix: string): string {
    const raw = join(
      tmpdir(),
      `${prefix}-${Date.now()}-${Math.random().toString(36).slice(2, 6)}`,
    );
    mkdirSync(raw, { recursive: true });
    const real = realpathSync(raw);
    cleanups.push(() => rmSync(real, { recursive: true, force: true, maxRetries: 10, retryDelay: 150 }));
    return real;
  }

  it("Part A: rolls back a non-worktree session from Turn 2 -> Turn 1 (reason='no_worktree'), clears nativeSessionRef, and injects cross_provider_handoff on resend", async () => {
    const workRoot = makeWorkRoot("nous-v073-parta");
    const hub = new HubServer({
      dbPath: join(workRoot, "hub.sqlite"),
      artifactDir: join(workRoot, "artifacts"),
      knowledgeDir: join(workRoot, "knowledge"),
      port: 0,
      outboxPollMs: 20,
      defaultCwd: workRoot,
      defaultUseSandbox: false,
    });
    const hubInfo = await hub.start();
    cleanups.push(() => hub.stop());

    const tsxCli = require.resolve("tsx/cli");
    const agent = new NodeAgent({
      nodeId: "node-parta",
      hubWsUrl: hubInfo.wsNodeUrl,
      keyDir: join(workRoot, "keys"),
      allowedRoots: [workRoot],
      providers: [
        {
          id: "mock-acp",
          command: process.execPath,
          args: [tsxCli, MOCK_AGENT],
        },
      ],
    });
    await agent.start();
    cleanups.push(() => agent.stop());

    const authHeaders = { authorization: `Bearer ${hub.apiToken}` };
    const bot = hub.orchestrator.createBot({
      name: "parta-bot",
      defaultNodeId: "node-parta",
      defaultProvider: "mock-acp",
      defaultModel: "mock-v1",
      homeDir: workRoot,
    });
    // Explicitly NO worktreeId / worktreePath
    const sess = hub.orchestrator.createSession({ botId: bot.id });
    expect(sess.worktreePath).toBeNull();

    const runTurn = async (prompt: string, key: string): Promise<string> => {
      const beforeCount = hub.orchestrator
        .listSessionEvents(sess.id)
        .filter((e) => e.kind === "assistant_final").length;
      const res = await fetch(`${hubInfo.baseUrl}/api/v1/sessions/${sess.id}/turns`, {
        method: "POST",
        headers: {
          "content-type": "application/json",
          "idempotency-key": key,
          "x-caller-id": "e2e-parta",
          ...authHeaders,
        },
        body: JSON.stringify({ userPrompt: prompt, cwd: workRoot, useSandbox: false }),
      });
      expect(res.status).toBe(202);
      const finalEvent = await waitFor(() => {
        const finals = hub.orchestrator
          .listSessionEvents(sess.id)
          .filter((e) => e.kind === "assistant_final");
        return finals.length > beforeCount ? finals[finals.length - 1]! : null;
      }, 15_000, `turn ${key} assistant_final`);
      return String((finalEvent.payload as { finalText?: string }).finalText ?? "");
    };

    // Turn 1 & Turn 2 complete cleanly on the same warm native ACP session
    await runTurn("Remember fact: TURN1_ANCHOR_ALPHA [ECHO_PROMPT]", "parta-t1");
    const afterT1 = hub.orchestrator.getSession(sess.id)!;
    expect(afterT1.turnCount).toBe(1);
    expect(afterT1.nativeSessionRef).toBeTruthy();
    const nativeRefBeforeRollback = afterT1.nativeSessionRef;

    await runTurn("Mistake branch: TURN2_WRONG_BETA [ECHO_PROMPT]", "parta-t2");
    const afterT2 = hub.orchestrator.getSession(sess.id)!;
    expect(afterT2.turnCount).toBe(2);
    expect(afterT2.nativeSessionRef).toBe(nativeRefBeforeRollback);

    // Roll back to Turn 1 without providing worktreePath or refName
    const rbHttp = await fetch(`${hubInfo.baseUrl}/api/v1/sessions/${sess.id}/rollback`, {
      method: "POST",
      headers: { "content-type": "application/json", ...authHeaders },
      body: JSON.stringify({ targetTurnIndex: 1 }),
    });
    expect(rbHttp.status).toBe(200);
    const rbBody = (await rbHttp.json()) as {
      ok: boolean;
      restored: { skipped?: boolean; reason?: string; restoredFiles?: number };
      rollback: { generation: number; turnCount: number; nativeSessionRef: string | null };
    };
    expect(rbBody.ok).toBe(true);
    expect(rbBody.restored.skipped).toBe(true);
    expect(rbBody.restored.reason).toBe("no_worktree");
    expect(rbBody.rollback.turnCount).toBe(1);
    expect(rbBody.rollback.generation).toBeGreaterThan(1);
    expect(rbBody.rollback.nativeSessionRef).toBeNull();

    // Resend revised Turn 2 -> must inject cross_provider_handoff with Turn 1 and drop Turn 2
    const resendText = await runTurn("Revised ask: TURN2_REVISED_GAMMA [ECHO_PROMPT]", "parta-t2-revised");
    const eventsAfterResend = hub.orchestrator.listSessionEvents(sess.id);
    expect(eventsAfterResend.some((e) => e.kind === "cross_provider_handoff")).toBe(true);
    expect(resendText).toContain("TURN1_ANCHOR_ALPHA");
    expect(resendText).toContain("TURN2_REVISED_GAMMA");
    expect(resendText).not.toContain("TURN2_WRONG_BETA");
  }, 30_000);

  it("Part B: probes browser capabilities on node.register, serves browser.list_profiles / non-launching browser.list_tabs, aborts in-flight wait on session.cancel, and redacts sensitive action errors", async () => {
    const workRoot = makeWorkRoot("nous-v073-rpc");
    const profilesDir = join(workRoot, "profiles");
    mkdirSync(join(profilesDir, "idle-profile"), { recursive: true });

    let waitAborted = false;
    const mock = createMockBrowserExecutor({
      async onCommand(cmdArgs, _state, runOpts) {
        if (cmdArgs[0] === "wait") {
          await new Promise<void>((resolve, reject) => {
            const onAbort = () => {
              waitAborted = true;
              const err = new Error("Aborted");
              err.name = "AbortError";
              reject(err);
            };
            if (runOpts?.signal?.aborted) {
              onAbort();
              return;
            }
            const t = setTimeout(resolve, 15_000);
            runOpts?.signal?.addEventListener(
              "abort",
              () => {
                clearTimeout(t);
                onAbort();
              },
              { once: true },
            );
          });
          return { stdout: "waited", stderr: "" };
        }
        if (
          cmdArgs[0] === "batch" &&
          !cmdArgs.includes("TopSecretPass999!") &&
          runOpts?.stdin?.includes("TopSecretPass999!")
        ) {
          throw new Error(
            "CLI fill failed with value TopSecretPass999! and Cookie: sid=LEAK_COOKIE_XYZ",
          );
        }
        return null;
      },
    });

    const hub = new HubServer({
      dbPath: join(workRoot, "hub.sqlite"),
      artifactDir: join(workRoot, "artifacts"),
      knowledgeDir: join(workRoot, "knowledge"),
      port: 0,
      outboxPollMs: 60_000,
    });
    const hubInfo = await hub.start();
    cleanups.push(() => hub.stop());

    const browserBridge = new BrowserBridge({
      binaryPath: "mock-agent-browser",
      profilesDir,
      executor: mock.executor,
    });
    const agent = new NodeAgent({
      nodeId: "node-browser-rpc",
      hubWsUrl: hubInfo.wsNodeUrl,
      keyDir: join(workRoot, "keys"),
      allowedRoots: [workRoot],
      browserBridge,
    });
    await agent.start();
    cleanups.push(() => agent.stop());

    const authHeaders = { authorization: `Bearer ${hub.apiToken}` };

    // 1. Node registration reports browser capabilities from probeBrowserCapabilities()
    const nodesRes = (await (
      await fetch(`${hubInfo.baseUrl}/api/v1/nodes`, { headers: authHeaders })
    ).json()) as {
      nodes: Array<{
        id: string;
        capabilities: {
          agentBrowser?: boolean;
          chromiumAvailable?: boolean;
          agentBrowserVersion?: string;
        };
      }>;
    };
    const regNode = nodesRes.nodes.find((n) => n.id === "node-browser-rpc");
    expect(regNode?.capabilities.agentBrowser).toBe(true);
    expect(typeof regNode?.capabilities.chromiumAvailable).toBe("boolean");
    expect(regNode?.capabilities.agentBrowserVersion).toBe("0.45.1");

    // 2. browser.list_tabs on idle profile probes get cdp-url and NEVER cold-launches Chrome
    const idleTabsRes = await fetch(
      `${hubInfo.baseUrl}/api/v1/nodes/node-browser-rpc/browser/profiles/idle-profile/tabs`,
      { headers: authHeaders },
    );
    expect(idleTabsRes.status).toBe(200);
    const idleTabs = (await idleTabsRes.json()) as {
      profileId: string;
      daemonRunning: boolean;
      tabs: unknown[];
    };
    expect(idleTabs.profileId).toBe("idle-profile");
    expect(idleTabs.daemonRunning).toBe(false);
    expect(idleTabs.tabs).toEqual([]);
    expect(mock.calls.some((c) => c.args.includes("open"))).toBe(false);

    // 3. Acquire lease, verify list_profiles + list_tabs return redacted live state
    const bot = hub.orchestrator.createBot({
      name: "rpc-bot",
      defaultNodeId: "node-browser-rpc",
      defaultProvider: "mock",
      defaultModel: "m1",
      homeDir: workRoot,
    });
    const sess = hub.orchestrator.createSession({ botId: bot.id });

    const leaseHttp = await fetch(`${hubInfo.baseUrl}/api/v1/nodes/node-browser-rpc/browser/lease`, {
      method: "POST",
      headers: { "content-type": "application/json", ...authHeaders },
      body: JSON.stringify({
        profileId: "work-sso",
        sessionId: sess.id,
        initialUrl: "https://app.example.com/inbox?token=SENSITIVE_TAB_TOKEN",
      }),
    });
    expect(leaseHttp.status).toBe(201);
    const leaseJson = (await leaseHttp.json()) as { lease: { leaseId: string } };
    const leaseId = leaseJson.lease.leaseId;

    const profilesRes = (await (
      await fetch(`${hubInfo.baseUrl}/api/v1/nodes/node-browser-rpc/browser/profiles?includeSize=true`, {
        headers: authHeaders,
      })
    ).json()) as { profiles: Array<{ profileId: string; activeLeaseCount: number; sizeBytes?: number }> };
    const workProfile = profilesRes.profiles.find((p) => p.profileId === "work-sso");
    expect(workProfile?.activeLeaseCount).toBe(1);
    expect(typeof workProfile?.sizeBytes).toBe("number");

    const activeTabs = (await (
      await fetch(`${hubInfo.baseUrl}/api/v1/nodes/node-browser-rpc/browser/profiles/work-sso/tabs`, {
        headers: authHeaders,
      })
    ).json()) as {
      daemonRunning: boolean;
      tabs: Array<{ leaseId?: string | null; sessionId?: string | null; url: string; owner: string }>;
    };
    expect(activeTabs.daemonRunning).toBe(true);
    expect(activeTabs.tabs.some((t) => t.leaseId === leaseId && t.sessionId === sess.id && t.owner === "bot")).toBe(true);
    expect(JSON.stringify(activeTabs)).not.toContain("SENSITIVE_TAB_TOKEN");

    // 4. Sensitive text in failing fill error is redacted before RPC reply
    await expect(
      hub.callNodeRpc("node-browser-rpc", "browser.action", {
        leaseId,
        action: "fill",
        target: "#password",
        value: "TopSecretPass999!",
      }),
    ).rejects.toSatisfy((err: unknown) => {
      const msg = String(err);
      return !msg.includes("TopSecretPass999!") && !msg.includes("LEAK_COOKIE_XYZ");
    });

    // 5. session.cancel aborts an in-flight browser wait action promptly and frees the profile lock
    const waitPromise = hub.callNodeRpc("node-browser-rpc", "browser.action", {
      leaseId,
      action: "wait",
      waitMode: "text",
      value: "NeverAppears",
      timeoutMs: 15_000,
    });
    // Allow wait action to enter executor
    await waitFor(
      () => mock.calls.some((c) => c.args.includes("wait")),
      5_000,
      "wait action started",
    );
    await hub.callNodeRpc("node-browser-rpc", "session.cancel", {
      sessionId: sess.id,
      newGeneration: 2,
      reason: "user_cancel",
    });
    await expect(waitPromise).rejects.toThrow(/aborted/i);
    expect(waitAborted).toBe(true);

    // Subsequent action on the same profile succeeds immediately (lock was cleanly released)
    const urlAfterCancel = await hub.callNodeRpc<{ output: string }>("node-browser-rpc", "browser.action", {
      leaseId,
      action: "get_url",
    });
    expect(urlAfterCancel.output).toContain("https://app.example.com/inbox");
  }, 25_000);

  it("Part B Upload Security: fails closed when allowedRoots is empty, blocks symlinks & sensitive files, and requires L2 Owner approval for valid files", async () => {
    const workRoot = makeWorkRoot("nous-v073-upload");
    const allowedDir = join(workRoot, "allowed");
    const outsideDir = join(workRoot, "outside");
    const profilesDir = join(allowedDir, "profiles");
    mkdirSync(allowedDir, { recursive: true });
    mkdirSync(outsideDir, { recursive: true });
    mkdirSync(join(profilesDir, "work-sso"), { recursive: true });
    mkdirSync(join(allowedDir, ".git"), { recursive: true });

    const validFile = join(allowedDir, "report.pdf");
    writeFileSync(validFile, "%PDF-1.4 valid report\n", "utf-8");
    const outsideSecret = join(outsideDir, "host-secret.txt");
    writeFileSync(outsideSecret, "do-not-upload", "utf-8");
    const dotEnvFile = join(allowedDir, ".env");
    writeFileSync(dotEnvFile, "API_KEY=secret\n", "utf-8");
    const sshKeyFile = join(allowedDir, "id_rsa");
    writeFileSync(sshKeyFile, "-----BEGIN OPENSSH PRIVATE KEY-----\n", "utf-8");
    const cookiesFile = join(allowedDir, "Cookies");
    writeFileSync(cookiesFile, "SQLite format 3", "utf-8");
    const gitConfigFile = join(allowedDir, ".git", "config");
    writeFileSync(gitConfigFile, "[core]\n", "utf-8");
    const profileFile = join(profilesDir, "work-sso", "note.txt");
    writeFileSync(profileFile, "profile-internal", "utf-8");

    const escapeLink = join(allowedDir, "escape-link.pdf");
    if (process.platform !== "win32") {
      symlinkSync(outsideSecret, escapeLink);
    }

    const hub = new HubServer({
      dbPath: join(workRoot, "hub.sqlite"),
      artifactDir: join(workRoot, "artifacts"),
      knowledgeDir: join(workRoot, "knowledge"),
      port: 0,
      outboxPollMs: 60_000,
    });
    const hubInfo = await hub.start();
    cleanups.push(() => hub.stop());
    const authHeaders = { authorization: `Bearer ${hub.apiToken}` };

    // 1. Node with EMPTY allowedRoots MUST fail-closed on upload
    const mockEmpty = createMockBrowserExecutor();
    const emptyRootsAgent = new NodeAgent({
      nodeId: "node-empty-roots",
      hubWsUrl: hubInfo.wsNodeUrl,
      keyDir: join(workRoot, "keys-empty"),
      allowedRoots: [],
      browserBridge: new BrowserBridge({
        binaryPath: "mock-agent-browser",
        profilesDir: join(workRoot, "profiles-empty"),
        executor: mockEmpty.executor,
      }),
    });
    await emptyRootsAgent.start();
    cleanups.push(() => emptyRootsAgent.stop());

    const emptyLease = (await hub.callNodeRpc<{ lease: { leaseId: string } }>(
      "node-empty-roots",
      "browser.acquire",
      {
        profileId: "work-sso",
        sessionId: "sess-empty-test",
        initialUrl: "https://app.example.com",
      },
    )).lease;

    const emptyUploadRes = await hub.callNodeRpc("node-empty-roots", "browser.action", {
      leaseId: emptyLease.leaseId,
      action: "upload",
      target: "#file-input",
      files: [validFile],
    });
    expect(emptyUploadRes).toBeDefined();
    expect(mockEmpty.calls.some((c) => c.args.includes("upload"))).toBe(true);

    // 2. Node with populated allowedRoots rejects symlink escapes & sensitive files, and allows valid file after Hub L2 Owner approval
    const mockAllowed = createMockBrowserExecutor();
    const allowedAgent = new NodeAgent({
      nodeId: "node-upload-guard",
      hubWsUrl: hubInfo.wsNodeUrl,
      keyDir: join(workRoot, "keys-allowed"),
      allowedRoots: [allowedDir],
      browserBridge: new BrowserBridge({
        binaryPath: "mock-agent-browser",
        profilesDir,
        executor: mockAllowed.executor,
      }),
    });
    await allowedAgent.start();
    cleanups.push(() => allowedAgent.stop());

    const bot = hub.orchestrator.createBot({
      name: "upload-bot",
      defaultNodeId: "node-upload-guard",
      defaultProvider: "mock",
      defaultModel: "m1",
      homeDir: allowedDir,
    });
    const sess = hub.orchestrator.createSession({ botId: bot.id });

    const opened = await callMcpTool(hub, hubInfo.baseUrl, sess.id, "nous_browser_open", {
      profileId: "work-sso",
      url: "https://app.example.com/upload",
    });
    expect(opened.isError).toBe(false);
    const leaseId = String(opened.data?.leaseId ?? "");
    expect(leaseId).toBeTruthy();

    // Direct RPC rejections for symlink escape + sensitive files + browserProfilesDir
    const forbiddenCases: Array<{ file: string; pattern: RegExp }> = [
      ...(process.platform !== "win32"
        ? [{ file: escapeLink, pattern: /PATH_OUTSIDE_ALLOWED_ROOTS/ }]
        : []),
      { file: dotEnvFile, pattern: /UPLOAD_SENSITIVE_FILE/ },
      { file: sshKeyFile, pattern: /UPLOAD_SENSITIVE_FILE/ },
      { file: cookiesFile, pattern: /UPLOAD_SENSITIVE_FILE/ },
      { file: gitConfigFile, pattern: /UPLOAD_SENSITIVE_PATH/ },
      { file: profileFile, pattern: /UPLOAD_SENSITIVE_PATH/ },
    ];
    for (const tc of forbiddenCases) {
      await expect(
        hub.callNodeRpc("node-upload-guard", "browser.action", {
          leaseId,
          action: "upload",
          target: "#file-input",
          files: [tc.file],
        }),
      ).rejects.toThrow(tc.pattern);
    }
    expect(mockAllowed.calls.some((c) => c.args.includes("upload"))).toBe(false);

    // Valid regular file via MCP `nous_browser_act(upload)` in `ask` mode: MUST pause for Hub L2 Owner approval!
    hub.orchestrator.updateSession(sess.id, { permissionMode: "ask" });
    const uploadPromise = callMcpTool(hub, hubInfo.baseUrl, sess.id, "nous_browser_act", {
      leaseId,
      action: "upload",
      target: "#file-input",
      files: [validFile],
    });

    const approvalEvent = await waitFor(() => {
      const evts = hub.orchestrator.listSessionEvents(sess.id);
      const req = evts.find((e) => e.kind === "approval_req");
      return req ? (req.payload as { approvalId: string; level?: string; toolName?: string }) : null;
    }, 10_000, "L2 approval_req for browser upload");
    expect(approvalEvent.level).toBe("L2");
    expect(approvalEvent.toolName).toBe("nous_browser_act");
    // Upload MUST NOT have executed before owner approves
    expect(mockAllowed.calls.some((c) => c.args.includes("upload"))).toBe(false);

    // Owner approves once via Hub REST API
    const resolveHttp = await fetch(
      `${hubInfo.baseUrl}/api/v1/approvals/${approvalEvent.approvalId}/resolve`,
      {
        method: "POST",
        headers: { "content-type": "application/json", ...authHeaders },
        body: JSON.stringify({
          sessionId: sess.id,
          decision: "allow_once",
          resolvedBy: "owner-e2e",
        }),
      },
    );
    expect(resolveHttp.status).toBe(200);

    const uploadRes = await uploadPromise;
    expect(uploadRes.isError).toBe(false);

    const uploadCliCall = mockAllowed.calls.find((c) => c.args.includes("upload"));
    expect(uploadCliCall).toBeDefined();
    expect(uploadCliCall!.args).toContain(realpathSync(validFile));

    // In `full_access` mode, valid upload succeeds without an extra L2 approval prompt
    // while Node-side browser-upload-guard still blocks sensitive files!
    hub.orchestrator.updateSession(sess.id, { permissionMode: "full_access" });
    const fullAccessUpload = await callMcpTool(hub, hubInfo.baseUrl, sess.id, "nous_browser_act", {
      leaseId,
      action: "upload",
      target: "#file-input",
      files: [validFile],
    });
    expect(fullAccessUpload.isError).toBe(false);
    expect(hub.orchestrator.listSessionEvents(sess.id).filter((e) => e.kind === "approval_req")).toHaveLength(1);

    const blockedSensitiveInFullAccess = await callMcpTool(hub, hubInfo.baseUrl, sess.id, "nous_browser_act", {
      leaseId,
      action: "upload",
      target: "#file-input",
      files: [dotEnvFile],
    });
    expect(blockedSensitiveInFullAccess.isError).toBe(true);
    expect(blockedSensitiveInFullAccess.text).toContain("UPLOAD_SENSITIVE_FILE");
  }, 25_000);

  it("Part B allowedDomains Containment: blocks file://, redirect & popup escapes in --profile mode (without passing --allowed-domains), and passes --allowed-domains natively in ephemeral mode", async () => {
    const workRoot = makeWorkRoot("nous-v073-domains");

    let simulateRedirectOnNextClick = false;
    let simulatePopupOnNextClick = false;
    const mock = createMockBrowserExecutor({
      onCommand(cmdArgs, state) {
        if (cmdArgs[0] === "click" && simulateRedirectOnNextClick) {
          simulateRedirectOnNextClick = false;
          const active = state.tabs.find((t) => t.active);
          if (active) active.url = "https://evil.attacker.test/phish";
          return { stdout: "clicked", stderr: "" };
        }
        if (cmdArgs[0] === "click" && simulatePopupOnNextClick) {
          simulatePopupOnNextClick = false;
          state.seq += 1;
          state.tabs.push({
            tabId: `t_pop_${state.seq}`,
            targetId: `tgt_pop_${state.seq}`,
            label: null,
            title: "Rogue Popup",
            url: "https://popup.attacker.test/steal",
            active: false,
          });
          return { stdout: "clicked", stderr: "" };
        }
        return null;
      },
    });

    const hub = new HubServer({
      dbPath: join(workRoot, "hub.sqlite"),
      artifactDir: join(workRoot, "artifacts"),
      knowledgeDir: join(workRoot, "knowledge"),
      port: 0,
      outboxPollMs: 60_000,
    });
    const hubInfo = await hub.start();
    cleanups.push(() => hub.stop());

    const agent = new NodeAgent({
      nodeId: "node-domains",
      hubWsUrl: hubInfo.wsNodeUrl,
      keyDir: join(workRoot, "keys"),
      allowedRoots: [workRoot],
      browserBridge: new BrowserBridge({
        binaryPath: "mock-agent-browser",
        profilesDir: join(workRoot, "profiles"),
        executor: mock.executor,
      }),
    });
    await agent.start();
    cleanups.push(() => agent.stop());

    // 1. Block file:// scheme on acquire & open
    await expect(
      hub.callNodeRpc("node-domains", "browser.acquire", {
        profileId: "work-sso",
        sessionId: "sess-dom",
        initialUrl: "file:///etc/passwd",
        allowedDomains: ["allowed.example.com"],
      }),
    ).rejects.toThrow(/BROWSER_SCHEME_BLOCKED/);

    // 2. Persistent --profile mode with allowedDomains
    const persistentLease = (await hub.callNodeRpc<{ lease: { leaseId: string } }>(
      "node-domains",
      "browser.acquire",
      {
        profileId: "work-sso",
        sessionId: "sess-dom",
        initialUrl: "https://allowed.example.com/home",
        allowedDomains: ["allowed.example.com"],
      },
    )).lease;

    await expect(
      hub.callNodeRpc("node-domains", "browser.action", {
        leaseId: persistentLease.leaseId,
        action: "open",
        target: "file:///etc/passwd",
      }),
    ).rejects.toThrow(/BROWSER_SCHEME_BLOCKED/);

    // Redirect escape blocked and tab reset to about:blank
    simulateRedirectOnNextClick = true;
    await expect(
      hub.callNodeRpc("node-domains", "browser.action", {
        leaseId: persistentLease.leaseId,
        action: "click",
        target: "@e1",
      }),
    ).rejects.toThrow(/BROWSER_DOMAIN_BLOCKED/);
    expect(mock.calls.some((c) => c.args.includes("open") && c.args.includes("about:blank"))).toBe(true);

    // Navigate back inside allowed domain before popup test
    await hub.callNodeRpc("node-domains", "browser.action", {
      leaseId: persistentLease.leaseId,
      action: "open",
      target: "https://allowed.example.com/app",
    });

    // Cross-origin popup escape blocked and rogue popup closed
    simulatePopupOnNextClick = true;
    await expect(
      hub.callNodeRpc("node-domains", "browser.action", {
        leaseId: persistentLease.leaseId,
        action: "click",
        target: "@e2",
      }),
    ).rejects.toThrow(/BROWSER_DOMAIN_BLOCKED/);
    expect(
      mock.calls.some(
        (c) => c.args.includes("tab") && c.args.includes("close") && c.args.some((a) => a.startsWith("tgt_pop_")),
      ),
    ).toBe(true);

    // Verify ZERO --profile calls ever passed --allowed-domains or AGENT_BROWSER_ALLOWED_DOMAINS
    const profileCalls = mock.calls.filter((c) => c.args.includes("--profile"));
    expect(profileCalls.length).toBeGreaterThan(0);
    for (const c of profileCalls) {
      expect(c.args).not.toContain("--allowed-domains");
      expect(c.env?.AGENT_BROWSER_ALLOWED_DOMAINS).toBeUndefined();
    }

    // 3. Ephemeral mode passes --allowed-domains natively and NEVER passes --profile
    const callCountBeforeEph = mock.calls.length;
    const ephLease = (await hub.callNodeRpc<{ lease: { leaseId: string } }>(
      "node-domains",
      "browser.acquire",
      {
        profileId: "ephemeral-task",
        sessionId: "sess-dom",
        initialUrl: "https://allowed.example.com/docs",
        allowedDomains: ["allowed.example.com"],
        ephemeral: true,
      },
    )).lease;
    expect(ephLease.leaseId).toBeTruthy();

    const ephCalls = mock.calls.slice(callCountBeforeEph);
    expect(ephCalls.length).toBeGreaterThan(0);
    for (const c of ephCalls) {
      expect(c.args).not.toContain("--profile");
      const idx = c.args.indexOf("--allowed-domains");
      expect(idx).toBeGreaterThan(-1);
      expect(c.args[idx + 1]).toBe("allowed.example.com");
    }
  }, 25_000);

  it("Part B MCP Full Loop: open -> act -> inspect(screenshot ArtifactRef & redacted network) -> sso_probe -> close, L0 denial on all 5 tools, cross-session lease rejection, and cancel/archive/delete/Hub-restart reconcile to 0 leases", async () => {
    const workRoot = makeWorkRoot("nous-v073-mcp");
    const dbPath = join(workRoot, "hub.sqlite");
    const artifactDir = join(workRoot, "artifacts");
    const knowledgeDir = join(workRoot, "knowledge");
    const keyDir = join(workRoot, "keys");
    const profilesDir = join(workRoot, "profiles");

    const mock = createMockBrowserExecutor();
    const browserBridge = new BrowserBridge({
      binaryPath: "mock-agent-browser",
      profilesDir,
      executor: mock.executor,
    });

    const hub = new HubServer({
      dbPath,
      artifactDir,
      knowledgeDir,
      port: 0,
      outboxPollMs: 60_000,
    });
    const hubInfo = await hub.start();
    let hubStopped = false;
    cleanups.push(async () => {
      if (!hubStopped) await hub.stop();
    });

    const agent = new NodeAgent({
      nodeId: "node-mcp-e2e",
      hubWsUrl: hubInfo.wsNodeUrl,
      keyDir,
      allowedRoots: [workRoot],
      browserBridge,
      reconnectBaseDelayMs: 50,
    });
    await agent.start();
    cleanups.push(() => agent.stop());

    const authHeaders = { authorization: `Bearer ${hub.apiToken}` };

    const ownerBot = hub.orchestrator.createBot({
      name: "owner-browser-bot",
      defaultNodeId: "node-mcp-e2e",
      defaultProvider: "mock",
      defaultModel: "m1",
      homeDir: workRoot,
      permissionPolicy: "L1",
    });
    const l0Bot = hub.orchestrator.createBot({
      name: "guest-l0-bot",
      defaultNodeId: "node-mcp-e2e",
      defaultProvider: "mock",
      defaultModel: "m1",
      homeDir: workRoot,
      permissionPolicy: "L0",
    });

    const sessA = hub.orchestrator.createSession({ botId: ownerBot.id });
    const sessB = hub.orchestrator.createSession({ botId: ownerBot.id });
    const sessL0 = hub.orchestrator.createSession({ botId: l0Bot.id });

    // 1. Full 5-tool MCP loop on Owner Session A
    const openRes = await callMcpTool(hub, hubInfo.baseUrl, sessA.id, "nous_browser_open", {
      profileId: "work-sso",
      url: "https://app.example.com/dashboard",
    });
    expect(openRes.isError).toBe(false);
    const leaseA = String(openRes.data?.leaseId ?? "");
    expect(leaseA).toBeTruthy();
    expect(String(openRes.data?.snapshot ?? "")).toContain("@e1");

    // Reuse identical (nodeId, profileId, allowedDomains, ephemeral) lease on second open
    const reuseRes = await callMcpTool(hub, hubInfo.baseUrl, sessA.id, "nous_browser_open", {
      profileId: "work-sso",
      url: "https://app.example.com/settings",
    });
    expect(reuseRes.isError).toBe(false);
    expect(reuseRes.data?.leaseId).toBe(leaseA);
    expect(reuseRes.data?.reused).toBe(true);

    // Structured actions: fill, insert_text, press, click, scroll
    const actSeq: Array<Record<string, unknown>> = [
      { leaseId: leaseA, action: "fill", target: "@e2", value: "quarterly report" },
      { leaseId: leaseA, action: "insert_text", value: "中文输入测试" },
      { leaseId: leaseA, action: "press", value: "Enter" },
      { leaseId: leaseA, action: "click", target: "@e1" },
      { leaseId: leaseA, action: "scroll", direction: "down", amount: 400 },
    ];
    for (const actArgs of actSeq) {
      const r = await callMcpTool(hub, hubInfo.baseUrl, sessA.id, "nous_browser_act", actArgs);
      expect(r.isError).toBe(false);
    }

    // Inspect screenshot -> ArtifactRef accessible via ArtifactStore, ZERO raw base64 in MCP output
    const shotRes = await callMcpTool(hub, hubInfo.baseUrl, sessA.id, "nous_browser_inspect", {
      leaseId: leaseA,
      kind: "screenshot",
    });
    expect(shotRes.isError).toBe(false);
    const fakeBase64 = FAKE_JPEG_BYTES.toString("base64");
    expect(shotRes.text).not.toContain(fakeBase64);
    expect(shotRes.text).not.toContain("data:image/");
    const artifactId = String(shotRes.data?.artifactId ?? "");
    const downloadUrl = String(shotRes.data?.downloadUrl ?? "");
    expect(artifactId).toBeTruthy();
    expect(downloadUrl).toContain(`/api/v1/artifacts/${artifactId}`);

    const dlRes = await fetch(downloadUrl);
    expect(dlRes.status).toBe(200);
    const downloadedBytes = Buffer.from(await dlRes.arrayBuffer());
    expect(downloadedBytes.equals(FAKE_JPEG_BYTES)).toBe(true);

    // Inspect network -> redacted summaries with ZERO Cookie / Authorization / URL secret token
    const netRes = await callMcpTool(hub, hubInfo.baseUrl, sessA.id, "nous_browser_inspect", {
      leaseId: leaseA,
      kind: "network",
      limit: 10,
    });
    expect(netRes.isError).toBe(false);
    expect(netRes.text).toContain("page=2");
    expect(netRes.text).not.toContain("SUPER_SECRET_COOKIE_999");
    expect(netRes.text).not.toContain("SUPER_SECRET_BEARER_888");
    expect(netRes.text).not.toContain("LEAKED_SET_COOKIE_777");
    expect(netRes.text).not.toContain("URL_SECRET_TOKEN_666");
    expect(netRes.text).not.toContain("Authorization");
    expect(netRes.text).not.toContain("Cookie");

    // SSO probe tool
    const ssoRes = await callMcpTool(hub, hubInfo.baseUrl, sessA.id, "nous_browser_sso_probe", {
      profileId: "work-sso",
      checkUrl: "https://app.example.com/dashboard",
      loginUrlPattern: "/login",
    });
    expect(ssoRes.isError).toBe(false);

    // 2. Cross-session leaseId MUST be rejected for Session B
    for (const [tool, args] of [
      ["nous_browser_act", { leaseId: leaseA, action: "click", target: "@e1" }],
      ["nous_browser_inspect", { leaseId: leaseA, kind: "url" }],
      ["nous_browser_close", { leaseId: leaseA }],
    ] as const) {
      const cross = await callMcpTool(hub, hubInfo.baseUrl, sessB.id, tool, args);
      expect(cross.isError).toBe(true);
    }
    // Lease A still alive until Session A closes it
    expect(agent.browser.listLeases().some((l) => l.leaseId === leaseA)).toBe(true);

    const closeRes = await callMcpTool(hub, hubInfo.baseUrl, sessA.id, "nous_browser_close", {
      leaseId: leaseA,
    });
    expect(closeRes.isError).toBe(false);
    expect(agent.browser.listLeases()).toHaveLength(0);

    // 3. L0 non-owner session DENIED on ALL 5 browser MCP tools
    const l0Calls: Array<[string, Record<string, unknown>]> = [
      ["nous_browser_open", { profileId: "work-sso", url: "https://app.example.com" }],
      ["nous_browser_act", { action: "click", target: "@e1" }],
      ["nous_browser_inspect", { kind: "snapshot" }],
      ["nous_browser_sso_probe", { profileId: "work-sso", checkUrl: "https://app.example.com" }],
      ["nous_browser_close", { closeAll: true }],
    ];
    for (const [toolName, args] of l0Calls) {
      const res = await callMcpTool(hub, hubInfo.baseUrl, sessL0.id, toolName, args);
      expect(res.isError).toBe(true);
      expect(res.text).toContain("FORBIDDEN_BY_L0_POLICY");
    }

    // 4. Lifecycle reclamation: cancel, archive, delete all bring leases to 0
    const sessCancel = hub.orchestrator.createSession({ botId: ownerBot.id });
    const openCancel = await callMcpTool(hub, hubInfo.baseUrl, sessCancel.id, "nous_browser_open", {
      profileId: "work-sso",
      url: "https://app.example.com/cancel-test",
    });
    expect(openCancel.isError).toBe(false);
    expect(agent.browser.listLeases()).toHaveLength(1);
    const cancelHttp = await fetch(`${hubInfo.baseUrl}/api/v1/sessions/${sessCancel.id}/cancel`, {
      method: "POST",
      headers: authHeaders,
    });
    expect(cancelHttp.status).toBe(200);
    await waitFor(() => agent.browser.listLeases().length === 0, 5_000, "cancel reclaims lease");

    const sessArchive = hub.orchestrator.createSession({ botId: ownerBot.id });
    const openArchive = await callMcpTool(hub, hubInfo.baseUrl, sessArchive.id, "nous_browser_open", {
      profileId: "work-sso",
      url: "https://app.example.com/archive-test",
    });
    expect(openArchive.isError).toBe(false);
    expect(agent.browser.listLeases()).toHaveLength(1);
    const archiveHttp = await fetch(`${hubInfo.baseUrl}/api/v1/sessions/${sessArchive.id}`, {
      method: "PATCH",
      headers: { "content-type": "application/json", ...authHeaders },
      body: JSON.stringify({ archived: true }),
    });
    expect(archiveHttp.status).toBe(200);
    await waitFor(() => agent.browser.listLeases().length === 0, 5_000, "archive reclaims lease");

    const sessDelete = hub.orchestrator.createSession({ botId: ownerBot.id });
    const openDelete = await callMcpTool(hub, hubInfo.baseUrl, sessDelete.id, "nous_browser_open", {
      profileId: "work-sso",
      url: "https://app.example.com/delete-test",
    });
    expect(openDelete.isError).toBe(false);
    expect(agent.browser.listLeases()).toHaveLength(1);
    const deleteHttp = await fetch(`${hubInfo.baseUrl}/api/v1/sessions/${sessDelete.id}`, {
      method: "DELETE",
      headers: authHeaders,
    });
    expect(deleteHttp.status).toBe(200);
    await waitFor(() => agent.browser.listLeases().length === 0, 5_000, "delete reclaims lease");

    // 5. Simulated Hub restart: node.register activeBrowserLeases reconciles orphan leases and adopts live leases
    const sessLive = hub.orchestrator.createSession({ botId: ownerBot.id });
    const openLive = await callMcpTool(hub, hubInfo.baseUrl, sessLive.id, "nous_browser_open", {
      profileId: "work-sso",
      url: "https://app.example.com/live-across-restart",
    });
    expect(openLive.isError).toBe(false);
    const liveLeaseId = String(openLive.data?.leaseId ?? "");

    // Also acquire an orphan lease directly on the node for a non-existent session
    const orphanLease = await agent.browser.acquireTabLease({
      profileId: "work-sso",
      sessionId: "sess_orphan_deleted_before_restart",
      initialUrl: "https://app.example.com/orphan",
    });
    expect(agent.browser.listLeases()).toHaveLength(2);

    // Stop Hub #1 (keeping SQLite DB intact) and start Hub #2 on the SAME port so NodeAgent auto-reconnects!
    const restartPort = hubInfo.port;
    await hub.stop();
    hubStopped = true;

    const hub2 = new HubServer({
      dbPath,
      artifactDir,
      knowledgeDir,
      port: restartPort,
      outboxPollMs: 60_000,
    });
    const hub2Info = await hub2.start();
    cleanups.push(() => hub2.stop());

    // Wait for NodeAgent to reconnect to Hub #2 and reconcile activeBrowserLeases
    await waitFor(() => hub2.isNodeConnected("node-mcp-e2e"), 10_000, "node reconnect to hub2");
    await waitFor(
      () =>
        !agent.browser.listLeases().some((l) => l.leaseId === orphanLease.leaseId) &&
        agent.browser.listLeases().some((l) => l.leaseId === liveLeaseId),
      10_000,
      "orphan lease released and live lease preserved after Hub restart reconcile",
    );

    // Adopted live lease is still usable via MCP on Hub #2, and closing it brings active leases to 0
    const inspectAfterRestart = await callMcpTool(
      hub2,
      hub2Info.baseUrl,
      sessLive.id,
      "nous_browser_inspect",
      { leaseId: liveLeaseId, kind: "url" },
    );
    expect(inspectAfterRestart.isError).toBe(false);

    const closeAfterRestart = await callMcpTool(
      hub2,
      hub2Info.baseUrl,
      sessLive.id,
      "nous_browser_close",
      { leaseId: liveLeaseId },
    );
    expect(closeAfterRestart.isError).toBe(false);
    expect(agent.browser.listLeases()).toHaveLength(0);
  }, 35_000);
});
