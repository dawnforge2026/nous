import { existsSync, mkdirSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import WebSocket from "ws";
import { afterEach, describe, expect, it } from "vitest";
import { CoreDatabase, CoreEventBus, CoreOrchestrator } from "@nous/core-engine";
import { ArtifactRefSchema, type BrowserTabLease } from "@nous/protocol";
import { generateEd25519KeyPair, signChallenge } from "./auth.js";
import { ControlledToolGateway } from "./controlled-tools.js";
import { HubServer, MAX_LEASES_PER_SESSION } from "./hub-server.js";

const HOST_PLATFORM =
  process.platform === "win32" ? "win32" : process.platform === "darwin" ? "darwin" : "linux";

describe("v0.7.3 Shared Security Infra + Part B4 Browser MCP, Lease Registry & REST APIs", () => {
  const cleanups: Array<() => Promise<void> | void> = [];

  afterEach(async () => {
    for (const fn of cleanups.splice(0).reverse()) {
      await fn();
    }
  });

  function makeDir(prefix: string): string {
    const d = join(tmpdir(), `${prefix}-${Date.now()}-${Math.random().toString(36).slice(2, 6)}`);
    mkdirSync(d, { recursive: true });
    cleanups.push(() => rmSync(d, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 }));
    return d;
  }

  async function connectMockNode(opts: {
    wsUrl: string;
    nodeId: string;
    allowedRoots: string[];
    activeBrowserLeases?: BrowserTabLease[];
    keyPair?: { publicKeyPem: string; privateKeyPem: string };
    onRpc?: (method: string, params: Record<string, unknown>) => unknown | Promise<unknown>;
  }): Promise<{
    ws: WebSocket;
    keyPair: { publicKeyPem: string; privateKeyPem: string };
    calls: Array<{ method: string; params: Record<string, unknown> }>;
  }> {
    const keyPair = opts.keyPair ?? generateEd25519KeyPair();
    const calls: Array<{ method: string; params: Record<string, unknown> }> = [];
    const ws = new WebSocket(opts.wsUrl);
    cleanups.push(() => {
      try {
        ws.terminate();
      } catch {
        // ignore
      }
    });

    await new Promise<void>((resolve, reject) => {
      const timer = setTimeout(() => reject(new Error(`Mock node ${opts.nodeId} handshake timeout`)), 5000);
      ws.on("message", async (raw) => {
        const msg = JSON.parse(raw.toString("utf-8")) as {
          id?: string;
          method?: string;
          params?: Record<string, unknown>;
          result?: { ok?: boolean };
        };
        if (msg.method === "node.challenge" && typeof msg.params?.nonce === "string") {
          const sig = signChallenge(msg.params.nonce, opts.nodeId, keyPair.privateKeyPem);
          ws.send(
            JSON.stringify({
              jsonrpc: "2.0",
              id: `reg-${opts.nodeId}`,
              priority: "control",
              method: "node.register",
              params: {
                nodeId: opts.nodeId,
                name: opts.nodeId,
                platform: HOST_PLATFORM,
                arch: "x64",
                publicKey: keyPair.publicKeyPem,
                challengeSignature: sig,
                capabilities: {
                  acpProviders: ["mock-acp"],
                  herdrCore: false,
                  agentBrowser: true,
                  chromiumAvailable: true,
                  agentBrowserVersion: "0.45.1",
                  osSandbox: "none",
                  cow: "none",
                },
                allowedRoots: opts.allowedRoots,
                activeRuns: [],
                activeBrowserLeases: opts.activeBrowserLeases ?? [],
              },
            }),
          );
          return;
        }
        if (msg.id === `reg-${opts.nodeId}` && msg.result?.ok) {
          clearTimeout(timer);
          resolve();
          return;
        }
        if (msg.method && msg.id) {
          const params = msg.params ?? {};
          calls.push({ method: msg.method, params });
          try {
            const result = opts.onRpc ? await opts.onRpc(msg.method, params) : { ok: true };
            ws.send(JSON.stringify({ jsonrpc: "2.0", id: msg.id, result }));
          } catch (err) {
            ws.send(
              JSON.stringify({
                jsonrpc: "2.0",
                id: msg.id,
                error: { code: -32000, message: err instanceof Error ? err.message : String(err) },
              }),
            );
          }
        }
      });
      ws.on("error", reject);
    });

    return { ws, keyPair, calls };
  }

  async function callMcpTool(
    baseUrl: string,
    hub: HubServer,
    sessionId: string,
    name: string,
    args: Record<string, unknown>,
  ): Promise<{ isError: boolean; text: string; data?: unknown }> {
    const token = hub.tools.signSessionToken(sessionId);
    const res = await fetch(`${baseUrl}/mcp/v1/sessions/${encodeURIComponent(sessionId)}`, {
      method: "POST",
      headers: {
        authorization: `Bearer ${token}`,
        "content-type": "application/json",
      },
      body: JSON.stringify({
        jsonrpc: "2.0",
        id: 1,
        method: "tools/call",
        params: { name, arguments: args },
      }),
    });
    expect(res.status).toBe(200);
    const body = (await res.json()) as {
      result: { isError: boolean; content: Array<{ text: string }> };
    };
    const text = body.result.content[0]?.text ?? "";
    let data: unknown;
    try {
      data = JSON.parse(text);
    } catch {
      data = undefined;
    }
    return { isError: body.result.isError, text, data };
  }

  it("[Shared Infra #1] ControlledToolGateway supports async resolveLevel, approvalScopeKey isolation, denyAllowSession, and summary overrides", async () => {
    const coreDb = new CoreDatabase(":memory:");
    cleanups.push(() => coreDb.close());
    const bus = new CoreEventBus();
    const orch = new CoreOrchestrator(coreDb, bus);

    orch.upsertNode({
      id: "n-ct",
      name: "N-CT",
      platform: HOST_PLATFORM,
      arch: "x64",
      publicKey: "pk",
      capabilities: { acpProviders: [], herdrCore: false, agentBrowser: false, osSandbox: "none", cow: "none" },
      allowedRoots: [],
    });
    const bot = orch.createBot({
      name: "ct-bot",
      defaultNodeId: "n-ct",
      defaultProvider: "mock",
      defaultModel: "m1",
      homeDir: "/tmp",
      permissionPolicy: "L1",
    });
    const sess = orch.createSession({ botId: bot.id });
    const gateway = new ControlledToolGateway(orch, bus, "secret-ct-1", 5000);
    cleanups.push(() => gateway.dispose());

    const seenCtx: Array<{ sessionId: string; botId: string; permissionLevel: string; isReadOnlyL0: boolean }> = [];
    let runs = 0;

    gateway.registerTool(
      {
        name: "scoped_cua_tool",
        description: "Scoped L2 tool",
        level: "L1",
        inputSchema: {
          type: "object",
          properties: {
            app: { type: "string" },
            sensitive: { type: "boolean" },
          },
        },
      },
      async (args) => {
        runs += 1;
        return { ok: true, app: args.app };
      },
      () => ({ summary: "Fallback summary" }),
      {
        resolveLevel: async (args, ctx) => {
          await new Promise((r) => setTimeout(r, 5));
          seenCtx.push({
            sessionId: ctx.sessionId,
            botId: ctx.botId,
            permissionLevel: ctx.permissionLevel,
            isReadOnlyL0: ctx.isReadOnlyL0,
          });
          const app = String(args.app ?? "");
          if (args.sensitive === true) {
            return {
              level: "L2",
              approvalScopeKey: `app:${app}`,
              denyAllowSession: true,
              summary: `Sensitive access to ${app} with token ghp_1234567890abcdef`,
            };
          }
          return {
            level: "L2",
            approvalScopeKey: `app:${app}`,
            summary: `Operate on app ${app}`,
          };
        },
      },
    );

    const approvalEvents: Array<{ approvalId: string; summary: string; matchedRule?: string }> = [];
    const unsub = bus.onDurable((evt) => {
      if (evt.kind === "approval_req") {
        const p = evt.payload as { approvalId: string; summary: string; matchedRule?: string };
        approvalEvents.push(p);
      }
    });
    cleanups.push(unsub);

    // 1. Approve scopeA with allow_session -> caches ONLY scopeA
    const pA1 = gateway.invokeTool(sess.id, "scoped_cua_tool", { app: "simulator" });
    await new Promise((r) => setTimeout(r, 30));
    expect(approvalEvents).toHaveLength(1);
    expect(approvalEvents[0]!.summary).toBe("Operate on app simulator");
    expect(seenCtx[0]).toEqual({
      sessionId: sess.id,
      botId: bot.id,
      permissionLevel: "L1",
      isReadOnlyL0: false,
    });
    orch.resolveApproval({
      approvalId: approvalEvents[0]!.approvalId,
      sessionId: sess.id,
      decision: "allow_session",
      resolvedBy: "owner",
      dispatchToNode: false,
    });
    expect((await pA1).ok).toBe(true);
    expect(runs).toBe(1);

    // Second call with same approvalScopeKey ("app:simulator") hits cache without new approval
    const pA2 = await gateway.invokeTool(sess.id, "scoped_cua_tool", { app: "simulator" });
    expect(pA2.ok).toBe(true);
    expect(approvalEvents).toHaveLength(1);
    expect(runs).toBe(2);

    // 2. Different approvalScopeKey ("app:keychain") MUST NOT inherit simulator's allow_session
    const pB1 = gateway.invokeTool(sess.id, "scoped_cua_tool", { app: "keychain" });
    await new Promise((r) => setTimeout(r, 30));
    expect(approvalEvents).toHaveLength(2);
    expect(approvalEvents[1]!.summary).toBe("Operate on app keychain");
    orch.resolveApproval({
      approvalId: approvalEvents[1]!.approvalId,
      sessionId: sess.id,
      decision: "reject",
      resolvedBy: "owner",
      dispatchToNode: false,
    });
    const rB1 = await pB1;
    expect(rB1.ok).toBe(false);
    expect(rB1.error).toContain("L2_APPROVAL_REJECTED");

    // 3. denyAllowSession: true ignores allow_session caching AND redacts custom summary
    const pSens1 = gateway.invokeTool(sess.id, "scoped_cua_tool", { app: "vault", sensitive: true });
    await new Promise((r) => setTimeout(r, 30));
    expect(approvalEvents).toHaveLength(3);
    expect(approvalEvents[2]!.summary).toContain("Sensitive access to vault");
    expect(approvalEvents[2]!.summary).not.toContain("ghp_1234567890abcdef");
    expect(approvalEvents[2]!.summary).toContain("[REDACTED_SECRET]");
    orch.resolveApproval({
      approvalId: approvalEvents[2]!.approvalId,
      sessionId: sess.id,
      decision: "allow_session",
      resolvedBy: "owner",
      dispatchToNode: false,
    });
    expect((await pSens1).ok).toBe(true);
    expect(runs).toBe(3);

    // Subsequent sensitive call STILL prompts for fresh approval even after allow_session!
    const pSens2 = gateway.invokeTool(sess.id, "scoped_cua_tool", { app: "vault", sensitive: true });
    await new Promise((r) => setTimeout(r, 30));
    expect(approvalEvents).toHaveLength(4);
    orch.resolveApproval({
      approvalId: approvalEvents[3]!.approvalId,
      sessionId: sess.id,
      decision: "allow_once",
      resolvedBy: "owner",
      dispatchToNode: false,
    });
    expect((await pSens2).ok).toBe(true);
    expect(runs).toBe(4);
  });

  it("[Shared Infra #2 & #3] prunes expired artifacts on startup + periodic interval, and redacts tool_start/tool_end secrets before SQLite session_events & session_fts", async () => {
    const dir = makeDir("nous-v073-infra");
    const dbPath = join(dir, "hub.sqlite");
    const artifactDir = join(dir, "artifacts");

    const hub = new HubServer({
      dbPath,
      artifactDir,
      knowledgeDir: join(dir, "knowledge"),
      artifactPruneIntervalMs: 40,
    });

    // Seed an already-expired artifact AND a live artifact BEFORE HubServer.start()
    const expiredPre = hub.artifacts.put({
      data: Buffer.from("expired-before-start"),
      mimeType: "text/plain",
      ttlMs: 1,
    });
    const liveArt = hub.artifacts.put({
      data: Buffer.from("live-artifact-data"),
      mimeType: "text/plain",
      ttlMs: 60_000,
    });
    // Force expiredPre.expires_at into the past so startup prune reaps it immediately
    hub.coreDb.db.prepare("UPDATE artifacts SET expires_at = ? WHERE id = ?").run(Date.now() - 1000, expiredPre.id);
    expect(existsSync(expiredPre.storagePath)).toBe(true);
    expect(existsSync(liveArt.storagePath)).toBe(true);

    const info = await hub.start();
    cleanups.push(() => hub.stop());

    // Startup prune cleaned expiredPre but kept liveArt
    expect(existsSync(expiredPre.storagePath)).toBe(false);
    expect(hub.artifacts.getMeta(expiredPre.id)).toBeNull();
    expect(existsSync(liveArt.storagePath)).toBe(true);
    expect(hub.artifacts.getMeta(liveArt.id)).not.toBeNull();

    // Insert an artifact that expires shortly after startup -> periodic sweeper cleans it
    const periodicArt = hub.artifacts.put({
      data: Buffer.from("expires-on-interval"),
      mimeType: "image/jpeg",
      ttlMs: 25,
    });
    expect(existsSync(periodicArt.storagePath)).toBe(true);
    await new Promise((r) => setTimeout(r, 140));
    expect(existsSync(periodicArt.storagePath)).toBe(false);
    expect(
      hub.coreDb.db.prepare("SELECT id FROM artifacts WHERE id = ?").get(periodicArt.id),
    ).toBeUndefined();

    // Shared Infra #3: incoming session.event tool_start / tool_end secrets MUST be redacted before SQLite & FTS5
    const node = await connectMockNode({
      wsUrl: info.wsNodeUrl,
      nodeId: "node-redact-1",
      allowedRoots: [dir],
      onRpc: () => ({ accepted: true }),
    });
    const bot = hub.orchestrator.createBot({
      name: "redact-bot",
      defaultNodeId: "node-redact-1",
      defaultProvider: "mock-acp",
      defaultModel: "m1",
      homeDir: dir,
      permissionPolicy: "L1",
    });
    const sess = hub.orchestrator.createSession({ botId: bot.id });
    const sub = hub.orchestrator.submitTurn({
      callerId: "test",
      requestId: "redact-turn-1",
      sessionId: sess.id,
      userPrompt: "Fetch API",
      cwd: dir,
    });

    const rawCookie = "session_secret_cookie_val=topsecret999";
    const rawBasic = "dXNlcjpzdXBlcnNlY3JldA==";
    const rawApiKey = "ak_live_999888777666";
    const rawJwt = "eyJhbGciOiJIUzI1NiIsInR5cCI6IkpXVCJ9.eyJzdWIiOiJ1c2VyMTIzIn0.SflKxwRJSMeKKF2QT4fwpMeJf36POk6yJV_adQssw5c";
    const rawQueryToken = "tok_url_secret_12345";
    const rawSetCookie = "sid=server_cookie_secret_777; HttpOnly";

    // Push tool_start and tool_end over real /ws/node channel
    node.ws.send(
      JSON.stringify({
        jsonrpc: "2.0",
        priority: "normal",
        method: "session.event",
        params: {
          sessionId: sess.id,
          runId: sub.runId,
          generation: sub.generation,
          seq: 1,
          event: {
            type: "tool_start",
            callId: "call_sec_1",
            name: `curl https://api.example.com/v1?access_token=${rawQueryToken}`,
            input: {
              url: `https://api.example.com/v1?token=${rawQueryToken}`,
              headers: {
                Cookie: rawCookie,
                Authorization: `Basic ${rawBasic}`,
                "X-API-Key": rawApiKey,
              },
              jwt: rawJwt,
            },
          },
        },
      }),
    );
    node.ws.send(
      JSON.stringify({
        jsonrpc: "2.0",
        priority: "normal",
        method: "session.event",
        params: {
          sessionId: sess.id,
          runId: sub.runId,
          generation: sub.generation,
          seq: 2,
          event: {
            type: "tool_end",
            callId: "call_sec_1",
            output: JSON.stringify({
              status: 200,
              url: `https://api.example.com/cb?code=${rawQueryToken}`,
              headers: {
                "Set-Cookie": [rawSetCookie],
                Authorization: `Bearer ${rawJwt}`,
              },
            }),
            isError: false,
            durationMs: 42,
          },
        },
      }),
    );
    await new Promise((r) => setTimeout(r, 80));

    const eventRows = hub.coreDb.db
      .prepare("SELECT kind, payload_json FROM session_events WHERE session_id = ? AND kind IN ('tool_call', 'tool_result')")
      .all(sess.id) as Array<{ kind: string; payload_json: string }>;
    expect(eventRows.length).toBe(2);

    const ftsRows = hub.coreDb.db
      .prepare("SELECT content FROM session_fts WHERE session_id = ?")
      .all(sess.id) as Array<{ content: string }>;

    const combinedPersisted = [
      ...eventRows.map((r) => r.payload_json),
      ...ftsRows.map((r) => r.content),
    ].join("\n");

    expect(combinedPersisted).toContain("[REDACTED_SECRET]");
    for (const secret of [rawCookie, rawBasic, rawApiKey, rawJwt, rawQueryToken, rawSetCookie]) {
      expect(combinedPersisted).not.toContain(secret);
    }
  });

  it("[Part B4 + C] exposes 6 L1 nous_browser_* MCP tools, enforces L0 deny, upload L2, ownership, MAX_LEASES_PER_SESSION, ArtifactRef screenshots, reconcile, lifecycle reclamation, and REST routes", async () => {
    const dir = makeDir("nous-v073-browser-mcp");
    const hub = new HubServer({
      dbPath: join(dir, "hub.sqlite"),
      knowledgeDir: join(dir, "knowledge"),
      browserLeaseSweepIntervalMs: 0,
      browserLeaseIdleTtlMs: 30 * 60_000,
    });
    const info = await hub.start();
    cleanups.push(() => hub.stop());

    const headers = {
      authorization: `Bearer ${hub.apiToken}`,
      "content-type": "application/json",
    };

    const fakeJpeg = Buffer.from([0xff, 0xd8, 0xff, 0xe0, 0x00, 0x10, 0x4a, 0x46, 0x49, 0x46, 0xff, 0xd9]);
    const fakeJpegBase64 = fakeJpeg.toString("base64");
    let leaseSeq = 0;

    const node = await connectMockNode({
      wsUrl: info.wsNodeUrl,
      nodeId: "node-br-1",
      allowedRoots: [dir],
      onRpc: (method, params) => {
        if (method === "browser.acquire") {
          leaseSeq += 1;
          return {
            lease: {
              leaseId: `lease_${leaseSeq}`,
              profileId: String(params.profileId ?? "default"),
              sessionId: String(params.sessionId ?? "unknown"),
              tabIndex: leaseSeq,
              url: typeof params.initialUrl === "string" ? params.initialUrl : "about:blank",
              createdAt: Date.now(),
              lastUsedAt: Date.now(),
              targetId: `target_${leaseSeq}`,
              owner: "bot",
            },
          };
        }
        if (method === "browser.action") {
          const action = String(params.action);
          if (action === "open" && (!params.target || typeof params.target !== "string")) {
            throw new Error("browser.action open requires `target` URL");
          }
          if (params.leaseId === "stale_node_lease") {
            throw new Error("Unknown or released browser tab lease: stale_node_lease");
          }
          if (action === "upload" && Array.isArray(params.files)) {
            const first = String(params.files[0] ?? "");
            if (first === "/sentinel/sensitive-file") {
              throw new Error('UPLOAD_SENSITIVE_FILE: browser upload cannot access sensitive file ".env"');
            }
            if (first === "/sentinel/sensitive-path") {
              throw new Error('UPLOAD_SENSITIVE_PATH: browser upload cannot access files inside protected directory ".ssh"');
            }
            if (first === "/sentinel/too-large") {
              throw new Error("UPLOAD_FILE_TOO_LARGE: browser upload file exceeds 50 MiB limit");
            }
            if (first === "/sentinel/not-found") {
              throw new Error("UPLOAD_FILE_NOT_FOUND: browser upload file cannot be resolved");
            }
            if (first === "/sentinel/not-regular") {
              throw new Error("UPLOAD_NOT_REGULAR_FILE: browser upload target must be a regular file");
            }
            if (first === "/sentinel/invalid-files") {
              throw new Error("UPLOAD_INVALID_FILES: resolved browser upload path must not start with '-'");
            }
            if (first === "/sentinel/too-many") {
              throw new Error("UPLOAD_TOO_MANY_FILES: browser upload accepts at most 10 files");
            }
          }
          if (action === "screenshot") {
            return {
              leaseId: String(params.leaseId),
              action: "screenshot",
              output: JSON.stringify({ mimeType: "image/jpeg", byteSize: fakeJpeg.byteLength }),
              screenshot: {
                mimeType: "image/jpeg",
                base64: fakeJpegBase64,
                byteSize: fakeJpeg.byteLength,
                annotations: [{ ref: "@e1", label: "Login" }],
              },
            };
          }
          if (action === "snapshot") {
            return {
              leaseId: String(params.leaseId),
              action: "snapshot",
              output: "@e1 button 'Submit'",
            };
          }
          if (action === "get_url") {
            return {
              leaseId: String(params.leaseId),
              action: "get_url",
              output: "https://app.example.com/dashboard",
            };
          }
          if (action === "network") {
            return {
              leaseId: String(params.leaseId),
              action: "network",
              output: JSON.stringify([{ id: "req1", method: "GET", url: "https://app.example.com/api", status: 200 }]),
              networkRequests: [{ id: "req1", method: "GET", url: "https://app.example.com/api", status: 200 }],
            };
          }
          return {
            leaseId: String(params.leaseId),
            action,
            output: `ok:${action}`,
          };
        }
        if (method === "browser.release") {
          return { released: true, leaseId: params.leaseId };
        }
        if (method === "browser.sso_probe") {
          return {
            profileId: String(params.profileId),
            status: "healthy",
            currentUrl: String(params.checkUrl),
            checkedAt: Date.now(),
          };
        }
        if (method === "browser.list_profiles") {
          return {
            profiles: [
              {
                profileId: "work-sso",
                activeLeaseCount: 1,
                streamActive: false,
                daemonRunning: true,
                ...(params.includeSize ? { sizeBytes: 4096 } : {}),
              },
            ],
          };
        }
        if (method === "browser.list_tabs") {
          return {
            profileId: String(params.profileId),
            daemonRunning: true,
            tabs: [
              {
                tabId: "t1",
                targetId: "target_1",
                label: "lease_1",
                title: "Dashboard",
                url: "https://app.example.com/dashboard",
                active: true,
                leaseId: "lease_1",
                sessionId: "sess-1",
                owner: "bot",
              },
            ],
          };
        }
        if (method === "browser.stream_start") {
          return { profileId: params.profileId, port: 9999 };
        }
        return { ok: true };
      },
    });

    const bot = hub.orchestrator.createBot({
      name: "browser-bot",
      defaultNodeId: "node-br-1",
      defaultProvider: "mock-acp",
      defaultModel: "m1",
      homeDir: dir,
      permissionPolicy: "L1",
    });

    const sessA = hub.orchestrator.createSession({ botId: bot.id });
    const sessB = hub.orchestrator.createSession({ botId: bot.id });
    const sessL0 = hub.orchestrator.createSession({ botId: bot.id });
    hub.orchestrator.submitTurn({
      callerId: "channel:feishu",
      requestId: "l0-guest-turn",
      sessionId: sessL0.id,
      userPrompt: "Guest message",
      cwd: dir,
      permissionLevel: "L0",
    });

    // 1. Verify exact 7 browser MCP tools (all L1)
    const browserSpecs = hub.tools.listTools().filter((t) => t.name.startsWith("nous_browser_"));
    expect(browserSpecs.map((t) => t.name).sort()).toEqual([
      "nous_browser_act",
      "nous_browser_close",
      "nous_browser_flow",
      "nous_browser_inspect",
      "nous_browser_open",
      "nous_browser_request_takeover",
      "nous_browser_sso_probe",
    ]);
    for (const spec of browserSpecs) {
      expect(spec.level).toBe("L1");
    }

    // 2. L0 read-only session is blocked on ALL 7 browser tools
    const l0Calls = [
      ["nous_browser_open", { profileId: "work-sso", url: "https://app.example.com" }],
      ["nous_browser_act", { action: "click", target: "@e1" }],
      ["nous_browser_inspect", { kind: "url" }],
      ["nous_browser_sso_probe", { profileId: "work-sso", checkUrl: "https://app.example.com" }],
      ["nous_browser_close", { closeAll: true }],
      ["nous_browser_request_takeover", { profileId: "work-sso", reason: "Need login" }],
      ["nous_browser_flow", { operation: "list" }],
    ] as const;
    for (const [toolName, toolArgs] of l0Calls) {
      const res = await callMcpTool(info.baseUrl, hub, sessL0.id, toolName, { ...toolArgs });
      expect(res.isError, `Expected L0 to be blocked on ${toolName}`).toBe(true);
      expect(res.text).toContain("FORBIDDEN_BY_L0_POLICY");
    }

    // 3. nous_browser_open acquires lease + runs initial snapshot -i, reuses identical scope, never widens
    const open1 = await callMcpTool(info.baseUrl, hub, sessA.id, "nous_browser_open", {
      profileId: "work-sso",
      url: "https://app.example.com/login",
      allowedDomains: ["APP.EXAMPLE.COM.", "auth.example.com"],
    });
    expect(open1.isError).toBe(false);
    const open1Data = open1.data as { leaseId: string; nodeId: string; profileId: string; snapshot: string; reused: boolean };
    expect(open1Data.leaseId).toBe("lease_1");
    expect(open1Data.nodeId).toBe("node-br-1");
    expect(open1Data.snapshot).toContain("@e1 button");
    expect(open1Data.reused).toBe(false);

    // Same (nodeId, profileId, ephemeral=false, normalized allowedDomains) -> REUSES lease_1!
    const open2 = await callMcpTool(info.baseUrl, hub, sessA.id, "nous_browser_open", {
      profileId: "work-sso",
      url: "https://app.example.com/home",
      allowedDomains: ["auth.example.com", "app.example.com"],
    });
    expect(open2.isError).toBe(false);
    expect((open2.data as { leaseId: string; reused: boolean }).leaseId).toBe("lease_1");
    expect((open2.data as { reused: boolean }).reused).toBe(true);

    // Different allowedDomains (wider or empty) -> MUST NOT reuse/widen, acquires lease_2!
    const openWider = await callMcpTool(info.baseUrl, hub, sessA.id, "nous_browser_open", {
      profileId: "work-sso",
      url: "https://other.example.com",
      allowedDomains: [],
    });
    expect(openWider.isError).toBe(false);
    expect((openWider.data as { leaseId: string; reused: boolean }).leaseId).toBe("lease_2");
    expect((openWider.data as { reused: boolean }).reused).toBe(false);

    // Different ephemeral flag -> MUST NOT reuse, acquires lease_3!
    const openEphem = await callMcpTool(info.baseUrl, hub, sessA.id, "nous_browser_open", {
      profileId: "work-sso",
      url: "https://app.example.com",
      allowedDomains: ["app.example.com", "auth.example.com"],
      ephemeral: true,
    });
    expect(openEphem.isError).toBe(false);
    expect((openEphem.data as { leaseId: string }).leaseId).toBe("lease_3");

    // 4. Cross-session leaseId ownership rejection on act, inspect, close
    for (const [toolName, args] of [
      ["nous_browser_act", { leaseId: "lease_1", action: "click", target: "@e1" }],
      ["nous_browser_inspect", { leaseId: "lease_1", kind: "url" }],
      ["nous_browser_close", { leaseId: "lease_1" }],
    ] as const) {
      const forbidden = await callMcpTool(info.baseUrl, hub, sessB.id, toolName, { ...args });
      expect(forbidden.isError).toBe(true);
      expect(forbidden.text).toContain("BROWSER_LEASE_FORBIDDEN");
    }

    // 5. MAX_LEASES_PER_SESSION = 5 enforced
    await callMcpTool(info.baseUrl, hub, sessA.id, "nous_browser_open", {
      profileId: "p4",
      url: "https://p4.example.com",
    });
    await callMcpTool(info.baseUrl, hub, sessA.id, "nous_browser_open", {
      profileId: "p5",
      url: "https://p5.example.com",
    });
    expect(hub.browserLeases.countBySession(sessA.id)).toBe(MAX_LEASES_PER_SESSION);
    const overCap = await callMcpTool(info.baseUrl, hub, sessA.id, "nous_browser_open", {
      profileId: "p6",
      url: "https://p6.example.com",
    });
    expect(overCap.isError).toBe(true);
    expect(overCap.text).toContain("BROWSER_LEASE_LIMIT_EXCEEDED");

    // 6. nous_browser_act(upload): direct allow in full_access, L2 approval in ask/auto_edit, blocked in read_only
    const uploadApprovals: Array<{ approvalId: string; summary: string; matchedRule?: string }> = [];
    const unsubUpload = hub.eventBus.onDurable((evt) => {
      if (evt.kind === "approval_req") {
        uploadApprovals.push(evt.payload as { approvalId: string; summary: string; matchedRule?: string });
      }
    });
    cleanups.push(unsubUpload);

    // 6a. full_access allows upload without approval prompt (Node-side browser-upload-guard still runs)
    const fullAccessUpload = await callMcpTool(info.baseUrl, hub, sessA.id, "nous_browser_act", {
      leaseId: "lease_1",
      action: "upload",
      target: "#file",
      files: [join(dir, "report.pdf")],
    });
    expect(fullAccessUpload.isError).toBe(false);
    expect(uploadApprovals).toHaveLength(0);

    // 6b. ask mode escalates upload to L2 approval
    hub.orchestrator.updateSession(sessA.id, { permissionMode: "ask" });
    const uploadPromise = callMcpTool(info.baseUrl, hub, sessA.id, "nous_browser_act", {
      leaseId: "lease_1",
      action: "upload",
      target: "#file",
      files: [join(dir, "report.pdf")],
    });
    await new Promise((r) => setTimeout(r, 30));
    expect(uploadApprovals).toHaveLength(1);
    expect(uploadApprovals[0]!.summary).toContain("Upload local file(s) to browser:");
    expect(uploadApprovals[0]!.summary).toContain("report.pdf");
    hub.orchestrator.resolveApproval({
      approvalId: uploadApprovals[0]!.approvalId,
      sessionId: sessA.id,
      decision: "allow_once",
      resolvedBy: "owner",
      dispatchToNode: false,
    });
    const uploadRes = await uploadPromise;
    expect(uploadRes.isError).toBe(false);

    // 6c. read_only denies upload
    hub.orchestrator.updateSession(sessA.id, { permissionMode: "read_only" });
    const roUpload = await callMcpTool(info.baseUrl, hub, sessA.id, "nous_browser_act", {
      leaseId: "lease_1",
      action: "upload",
      target: "#file",
      files: [join(dir, "report.pdf")],
    });
    expect(roUpload.isError).toBe(true);
    expect(roUpload.text).toContain("FORBIDDEN_BY_L0_POLICY");
    // Restore full_access for subsequent assertions
    hub.orchestrator.updateSession(sessA.id, { permissionMode: "full_access" });

    // 7. nous_browser_act(screenshot) and nous_browser_inspect(screenshot) return ArtifactRef (ZERO raw base64!)
    const actShot = await callMcpTool(info.baseUrl, hub, sessA.id, "nous_browser_act", {
      leaseId: "lease_1",
      action: "screenshot",
      fullPage: true,
    });
    expect(actShot.isError).toBe(false);
    expect(actShot.text).not.toContain(fakeJpegBase64);
    const actShotData = actShot.data as { screenshot: unknown; artifact: { artifactId: string; downloadUrl: string } };
    expect(ArtifactRefSchema.safeParse(actShotData.screenshot).success).toBe(true);
    const storedMeta = hub.artifacts.getMeta(actShotData.artifact.artifactId);
    expect(storedMeta?.sessionId).toBe(sessA.id);
    expect(storedMeta?.expiresAt).toBeTruthy();

    const inspectShot = await callMcpTool(info.baseUrl, hub, sessA.id, "nous_browser_inspect", {
      leaseId: "lease_1",
      kind: "screenshot",
      annotate: true,
    });
    expect(inspectShot.isError).toBe(false);
    expect(inspectShot.text).not.toContain(fakeJpegBase64);
    const inspectShotData = inspectShot.data as { artifactId: string; downloadUrl: string; artifact: unknown };
    expect(ArtifactRefSchema.safeParse(inspectShotData.artifact).success).toBe(true);
    // Artifact is downloadable over HTTP with signed token
    const dlRes = await fetch(inspectShotData.downloadUrl);
    expect(dlRes.status).toBe(200);
    expect(Buffer.from(await dlRes.arrayBuffer())).toEqual(fakeJpeg);

    // nous_browser_inspect(url) maps to get_url, network returns summary
    const inspectUrl = await callMcpTool(info.baseUrl, hub, sessA.id, "nous_browser_inspect", {
      leaseId: "lease_1",
      kind: "url",
    });
    expect(inspectUrl.isError).toBe(false);
    expect((inspectUrl.data as { output: string }).output).toBe("https://app.example.com/dashboard");

    const inspectNet = await callMcpTool(info.baseUrl, hub, sessA.id, "nous_browser_inspect", {
      leaseId: "lease_1",
      kind: "network",
      limit: 10,
    });
    expect(inspectNet.isError).toBe(false);
    expect((inspectNet.data as { networkRequests: Array<{ id: string }> }).networkRequests[0]?.id).toBe("req1");

    // 8. nous_browser_sso_probe
    const ssoRes = await callMcpTool(info.baseUrl, hub, sessA.id, "nous_browser_sso_probe", {
      profileId: "work-sso",
      checkUrl: "https://app.example.com/me",
    });
    expect(ssoRes.isError).toBe(false);
    expect((ssoRes.data as { status: string }).status).toBe("healthy");

    // 9. nous_browser_close single + closeAll
    const closeOne = await callMcpTool(info.baseUrl, hub, sessA.id, "nous_browser_close", { leaseId: "lease_1" });
    expect(closeOne.isError).toBe(false);
    expect(hub.browserLeases.get("lease_1")).toBeUndefined();
    expect(node.calls.some((c) => c.method === "browser.release" && c.params.leaseId === "lease_1")).toBe(true);

    const closeAll = await callMcpTool(info.baseUrl, hub, sessA.id, "nous_browser_close", { closeAll: true });
    expect(closeAll.isError).toBe(false);
    expect(hub.browserLeases.countBySession(sessA.id)).toBe(0);

    // 10. Browser REST APIs: profiles, tabs, lease (source=api), action (screenshot->ArtifactRef), ZodError -> 400 INVALID_REQUEST
    const profRes = await fetch(`${info.baseUrl}/api/v1/nodes/node-br-1/browser/profiles?includeSize=true`, {
      headers,
    });
    expect(profRes.status).toBe(200);
    const profBody = (await profRes.json()) as { profiles: Array<{ profileId: string; sizeBytes?: number }> };
    expect(profBody.profiles[0]?.profileId).toBe("work-sso");
    expect(profBody.profiles[0]?.sizeBytes).toBe(4096);

    const badProfRes = await fetch(`${info.baseUrl}/api/v1/nodes/node-br-1/browser/profiles?includeSize=maybe`, {
      headers,
    });
    expect(badProfRes.status).toBe(400);
    expect(((await badProfRes.json()) as { error: string }).error).toBe("INVALID_REQUEST");

    const tabsRes = await fetch(`${info.baseUrl}/api/v1/nodes/node-br-1/browser/profiles/work-sso/tabs`, {
      headers,
    });
    expect(tabsRes.status).toBe(200);
    const tabsBody = (await tabsRes.json()) as { daemonRunning: boolean; tabs: Array<{ tabId: string }> };
    expect(tabsBody.daemonRunning).toBe(true);
    expect(tabsBody.tabs[0]?.tabId).toBe("t1");

    const badLeaseRes = await fetch(`${info.baseUrl}/api/v1/nodes/node-br-1/browser/lease`, {
      method: "POST",
      headers,
      body: JSON.stringify({ profileId: "" }),
    });
    expect(badLeaseRes.status).toBe(400);
    expect(((await badLeaseRes.json()) as { error: string }).error).toBe("INVALID_REQUEST");

    const apiLeaseRes = await fetch(`${info.baseUrl}/api/v1/nodes/node-br-1/browser/lease`, {
      method: "POST",
      headers,
      body: JSON.stringify({
        profileId: "work-sso",
        sessionId: "web-takeover",
        initialUrl: "https://app.example.com",
      }),
    });
    expect(apiLeaseRes.status).toBe(201);
    const apiLeaseResp = (await apiLeaseRes.json()) as { lease: BrowserTabLease };
    const apiLease = apiLeaseResp.lease;
    expect(apiLease.leaseId).toBeTruthy();
    expect(hub.browserLeases.get(apiLease.leaseId)?.source).toBe("api");

    const badActionRes = await fetch(`${info.baseUrl}/api/v1/nodes/node-br-1/browser/action`, {
      method: "POST",
      headers,
      body: JSON.stringify({ leaseId: apiLease.leaseId, action: "not_a_real_action" }),
    });
    expect(badActionRes.status).toBe(400);
    expect(((await badActionRes.json()) as { error: string }).error).toBe("INVALID_REQUEST");

    const restShotRes = await fetch(`${info.baseUrl}/api/v1/nodes/node-br-1/browser/action`, {
      method: "POST",
      headers,
      body: JSON.stringify({ leaseId: apiLease.leaseId, action: "screenshot" }),
    });
    expect(restShotRes.status).toBe(200);
    const restShotText = await restShotRes.text();
    expect(restShotText).not.toContain(fakeJpegBase64);
    const restShotJson = JSON.parse(restShotText) as {
      screenshot: { artifactId: string; downloadUrl: string };
    };
    expect(ArtifactRefSchema.safeParse(restShotJson.screenshot).success).toBe(true);

    // REST upload guard error mapping: 403 for sensitive path/file, 400 for file validation errors (never HTTP 500)
    for (const [sentinelPath, expectedStatus, expectedCode] of [
      ["/sentinel/sensitive-file", 403, "UPLOAD_SENSITIVE_FILE"],
      ["/sentinel/sensitive-path", 403, "UPLOAD_SENSITIVE_PATH"],
      ["/sentinel/too-large", 400, "UPLOAD_FILE_TOO_LARGE"],
      ["/sentinel/not-found", 400, "UPLOAD_FILE_NOT_FOUND"],
      ["/sentinel/not-regular", 400, "UPLOAD_NOT_REGULAR_FILE"],
      ["/sentinel/invalid-files", 400, "UPLOAD_INVALID_FILES"],
      ["/sentinel/too-many", 400, "UPLOAD_TOO_MANY_FILES"],
    ] as const) {
      const uploadErrRes = await fetch(`${info.baseUrl}/api/v1/nodes/node-br-1/browser/action`, {
        method: "POST",
        headers,
        body: JSON.stringify({
          leaseId: apiLease.leaseId,
          action: "upload",
          target: "#file",
          files: [sentinelPath],
        }),
      });
      expect(uploadErrRes.status, `Expected ${expectedStatus} for ${expectedCode}`).toBe(expectedStatus);
      expect(((await uploadErrRes.json()) as { error: string }).error).toBe(expectedCode);
    }

    // Stale lease ("Unknown or released browser tab lease: ...") triggers automatic drop & re-acquire in nous_browser_open
    hub.browserLeases.register({
      leaseId: "stale_node_lease",
      nodeId: "node-br-1",
      profileId: "stale-prof",
      sessionId: sessA.id,
      allowedDomains: [],
      ephemeral: false,
      lastUsedAt: Date.now(),
      source: "mcp",
    });
    const reacquired = await callMcpTool(info.baseUrl, hub, sessA.id, "nous_browser_open", {
      profileId: "stale-prof",
      url: "https://fresh.example.com",
    });
    expect(reacquired.isError).toBe(false);
    const reacquiredData = reacquired.data as { leaseId: string; reused: boolean };
    expect(reacquiredData.leaseId).not.toBe("stale_node_lease");
    expect(reacquiredData.reused).toBe(false);
    expect(hub.browserLeases.get("stale_node_lease")).toBeUndefined();
    await callMcpTool(info.baseUrl, hub, sessA.id, "nous_browser_close", { closeAll: true });

    const badSsoRes = await fetch(`${info.baseUrl}/api/v1/nodes/node-br-1/browser/sso-probe`, {
      method: "POST",
      headers,
      body: JSON.stringify({ profileId: "work-sso", checkUrl: "not-a-url" }),
    });
    expect(badSsoRes.status).toBe(400);
    expect(((await badSsoRes.json()) as { error: string }).error).toBe("INVALID_REQUEST");

    // 11. Lifecycle reclamation: cancel, archive, workstream archive, delete, and 30m idle sweeper
    // 11a. Session cancel (POST /cancel)
    const openCancel = await callMcpTool(info.baseUrl, hub, sessB.id, "nous_browser_open", {
      profileId: "work-sso",
      url: "https://cancel.example.com",
    });
    const cancelLeaseId = (openCancel.data as { leaseId: string }).leaseId;
    expect(hub.browserLeases.get(cancelLeaseId)).toBeTruthy();
    const cancelRes = await fetch(`${info.baseUrl}/api/v1/sessions/${sessB.id}/cancel`, {
      method: "POST",
      headers,
      body: JSON.stringify({ reason: "stop" }),
    });
    expect(cancelRes.status).toBe(200);
    await new Promise((r) => setTimeout(r, 40));
    expect(hub.browserLeases.countBySession(sessB.id)).toBe(0);
    expect(node.calls.some((c) => c.method === "browser.release" && c.params.leaseId === cancelLeaseId)).toBe(true);

    // 11b. Session archive (PATCH archived: true)
    const sessArchive = hub.orchestrator.createSession({ botId: bot.id });
    const openArch = await callMcpTool(info.baseUrl, hub, sessArchive.id, "nous_browser_open", {
      profileId: "work-sso",
      url: "https://archive.example.com",
    });
    const archLeaseId = (openArch.data as { leaseId: string }).leaseId;
    const archRes = await fetch(`${info.baseUrl}/api/v1/sessions/${sessArchive.id}`, {
      method: "PATCH",
      headers,
      body: JSON.stringify({ archived: true }),
    });
    expect(archRes.status).toBe(200);
    await new Promise((r) => setTimeout(r, 40));
    expect(hub.browserLeases.countBySession(sessArchive.id)).toBe(0);
    expect(node.calls.some((c) => c.method === "browser.release" && c.params.leaseId === archLeaseId)).toBe(true);

    // 11c. Workstream archive (closeSessions: true)
    const ws = hub.orchestrator.createWorkstream({ title: "Browser WS" });
    const sessWs = hub.orchestrator.createSession({ botId: bot.id, workstreamId: ws.id });
    const openWs = await callMcpTool(info.baseUrl, hub, sessWs.id, "nous_browser_open", {
      profileId: "work-sso",
      url: "https://ws.example.com",
    });
    const wsLeaseId = (openWs.data as { leaseId: string }).leaseId;
    const wsArchRes = await fetch(`${info.baseUrl}/api/v1/workstreams/${ws.id}/archive`, {
      method: "POST",
      headers,
      body: JSON.stringify({ closeSessions: true, closureSummary: "Done" }),
    });
    expect(wsArchRes.status).toBe(200);
    await new Promise((r) => setTimeout(r, 40));
    expect(hub.browserLeases.countBySession(sessWs.id)).toBe(0);
    expect(node.calls.some((c) => c.method === "browser.release" && c.params.leaseId === wsLeaseId)).toBe(true);

    // 11d. Session delete
    const sessDel = hub.orchestrator.createSession({ botId: bot.id });
    const openDel = await callMcpTool(info.baseUrl, hub, sessDel.id, "nous_browser_open", {
      profileId: "work-sso",
      url: "https://delete.example.com",
    });
    const delLeaseId = (openDel.data as { leaseId: string }).leaseId;
    const delRes = await fetch(`${info.baseUrl}/api/v1/sessions/${sessDel.id}`, {
      method: "DELETE",
      headers,
    });
    expect(delRes.status).toBe(200);
    await new Promise((r) => setTimeout(r, 40));
    expect(hub.browserLeases.countBySession(sessDel.id)).toBe(0);
    expect(node.calls.some((c) => c.method === "browser.release" && c.params.leaseId === delLeaseId)).toBe(true);

    // 11e. 30m idle sweeper reaps idle leases while skipping profiles with active browser stream
    const sessIdle = hub.orchestrator.createSession({ botId: bot.id });
    const openIdle1 = await callMcpTool(info.baseUrl, hub, sessIdle.id, "nous_browser_open", {
      profileId: "idle-prof",
      url: "https://idle.example.com",
    });
    const idleLeaseId = (openIdle1.data as { leaseId: string }).leaseId;
    const openStreamProtected = await callMcpTool(info.baseUrl, hub, sessIdle.id, "nous_browser_open", {
      profileId: "stream-prof",
      url: "https://stream.example.com",
    });
    const streamLeaseId = (openStreamProtected.data as { leaseId: string }).leaseId;
    const oldTime = Date.now() - 31 * 60_000;
    hub.browserLeases.touch(idleLeaseId, { now: oldTime });
    hub.browserLeases.touch(streamLeaseId, { now: oldTime });

    // Attach a live /ws/browser viewer to stream-prof so idle reaper skips it
    const browserWs = new WebSocket(
      `${info.baseUrl.replace(/^http:/, "ws:")}/ws/browser/node-br-1/stream-prof?token=${encodeURIComponent(hub.apiToken)}`,
    );
    cleanups.push(() => {
      try {
        browserWs.terminate();
      } catch {
        // ignore
      }
    });
    await new Promise<void>((resolve, reject) => {
      browserWs.once("open", () => resolve());
      browserWs.once("error", reject);
    });
    await new Promise((r) => setTimeout(r, 30));
    expect(hub.hasActiveBrowserStream("node-br-1", "stream-prof")).toBe(true);

    const reaped = await hub.reapIdleBrowserLeases(Date.now());
    expect(reaped).toContain(idleLeaseId);
    expect(reaped).not.toContain(streamLeaseId);
    expect(hub.browserLeases.get(idleLeaseId)).toBeUndefined();
    expect(hub.browserLeases.get(streamLeaseId)).toBeTruthy();
    expect(node.calls.some((c) => c.method === "browser.release" && c.params.leaseId === idleLeaseId)).toBe(true);
    browserWs.close();

    // 11f. Durable session_rolled_over event reclaims leases via cleanupDeletedSessionMemory
    hub.eventBus.emitDurable({
      seq: 1,
      eventId: "evt_rollover_reclaim_1",
      sessionId: sessIdle.id,
      turnIndex: 1,
      generation: 1,
      kind: "session_rolled_over",
      payload: { fromSessionId: sessIdle.id, toSessionId: "sess_successor_1" },
      createdAt: Date.now(),
    });
    await new Promise((r) => setTimeout(r, 40));
    expect(hub.browserLeases.countBySession(sessIdle.id)).toBe(0);
    expect(node.calls.some((c) => c.method === "browser.release" && c.params.leaseId === streamLeaseId)).toBe(true);

    // 12. Bidirectional reconcile on node.register (`activeBrowserLeases`)
    const sessLive = hub.orchestrator.createSession({ botId: bot.id });
    const sessClosed = hub.orchestrator.createSession({ botId: bot.id });
    hub.coreDb.db.prepare("UPDATE sessions SET status = 'closed' WHERE id = ?").run(sessClosed.id);

    // Seed a Hub lease that will NOT be reported by the reconnecting node -> must be dropped
    hub.browserLeases.register({
      leaseId: "hub_ghost_lease",
      nodeId: "node-br-1",
      profileId: "work-sso",
      sessionId: sessLive.id,
      allowedDomains: [],
      ephemeral: false,
      lastUsedAt: Date.now(),
      source: "mcp",
    });

    const now = Date.now();
    const reconnected = await connectMockNode({
      wsUrl: info.wsNodeUrl,
      nodeId: "node-br-1",
      allowedRoots: [dir],
      keyPair: node.keyPair,
      activeBrowserLeases: [
        {
          leaseId: "orphan_missing_sess",
          profileId: "work-sso",
          sessionId: "sess_does_not_exist",
          tabIndex: 1,
          createdAt: now,
          lastUsedAt: now,
          owner: "bot",
        },
        {
          leaseId: "orphan_closed_sess",
          profileId: "work-sso",
          sessionId: sessClosed.id,
          tabIndex: 2,
          createdAt: now,
          lastUsedAt: now,
          owner: "bot",
        },
        {
          leaseId: "orphan_archived_sess",
          profileId: "work-sso",
          sessionId: sessArchive.id,
          tabIndex: 3,
          createdAt: now,
          lastUsedAt: now,
          owner: "bot",
        },
        {
          leaseId: "takeover_human_lease",
          profileId: "work-sso",
          sessionId: "web-takeover",
          tabIndex: 4,
          createdAt: now,
          lastUsedAt: now,
          owner: "human",
        },
        {
          leaseId: "adopted_live_lease",
          profileId: "work-sso",
          sessionId: sessLive.id,
          tabIndex: 5,
          createdAt: now,
          lastUsedAt: now,
          owner: "bot",
        },
      ],
      onRpc: (method, params) => {
        if (method === "browser.release") return { released: true, leaseId: params.leaseId };
        if (method === "browser.action") return { leaseId: params.leaseId, action: params.action, output: "adopted-ok" };
        return { ok: true };
      },
    });
    await new Promise((r) => setTimeout(r, 80));

    // Ghost Hub lease absent from node report is dropped
    expect(hub.browserLeases.get("hub_ghost_lease")).toBeUndefined();
    // Orphan node leases (missing, closed, archived) are NOT adopted AND released on node
    for (const orphanId of ["orphan_missing_sess", "orphan_closed_sess", "orphan_archived_sess"]) {
      expect(hub.browserLeases.get(orphanId)).toBeUndefined();
      expect(
        reconnected.calls.some((c) => c.method === "browser.release" && c.params.leaseId === orphanId),
        `Expected browser.release for ${orphanId}`,
      ).toBe(true);
    }
    // web-takeover lease is preserved as source: "api" and NEVER released
    expect(hub.browserLeases.get("takeover_human_lease")?.source).toBe("api");
    expect(
      reconnected.calls.some((c) => c.method === "browser.release" && c.params.leaseId === "takeover_human_lease"),
    ).toBe(false);
    // Live active-session lease is adopted and immediately usable via nous_browser_act
    expect(hub.browserLeases.get("adopted_live_lease")?.sessionId).toBe(sessLive.id);
    const adoptedAct = await callMcpTool(info.baseUrl, hub, sessLive.id, "nous_browser_act", {
      action: "get_url",
    });
    expect(adoptedAct.isError).toBe(false);
    expect((adoptedAct.data as { output: string }).output).toBe("adopted-ok");
  });

  it("maps agent-browser selector failures, browser timeouts, and generic NodeRpcError to structured 422/504/502 responses instead of 500", async () => {
    const dir = makeDir("nous-v073-browser-err-map");
    const hub = new HubServer({
      dbPath: join(dir, "hub.sqlite"),
      artifactDir: join(dir, "artifacts"),
      knowledgeDir: join(dir, "knowledge"),
    });
    const info = await hub.start();
    cleanups.push(() => hub.stop());

    const fakeToken = ["ghp", "1234567890abcdef"].join("_");

    await connectMockNode({
      wsUrl: info.wsNodeUrl,
      nodeId: "node-br-err",
      allowedRoots: [dir],
      onRpc: (method, params) => {
        if (method === "browser.action") {
          const target = String(params.target ?? "");
          if (target === "#missing-box") {
            throw new Error(
              `agent-browser failed (1): Element not found: #missing-box (Authorization: Bearer ${fakeToken})`,
            );
          }
          if (target === "#slow-wait") {
            throw new Error("agent-browser command timed out after 30000ms");
          }
          if (target === "#pw-timeout") {
            throw new Error(
              "agent-browser failed (1): Timeout 10000ms exceeded waiting for selector #pw-timeout",
            );
          }
          if (target === "#missing-bin") {
            throw new Error(
              "agent-browser binary not found. Install agent-browser@0.45.1 or run `nous doctor`.",
            );
          }
          if (target === "#daemon-crash") {
            throw new Error("Unexpected browser daemon crash");
          }
        }
        return { ok: true };
      },
    });

    const headers = {
      authorization: `Bearer ${hub.apiToken}`,
      "content-type": "application/json",
    };

    // 1. Missing CSS selector -> 422 BROWSER_ACTION_FAILED with actionable reason and redacted secrets
    const missingRes = await fetch(`${info.baseUrl}/api/v1/nodes/node-br-err/browser/action`, {
      method: "POST",
      headers,
      body: JSON.stringify({ leaseId: "lease_err_1", action: "click", target: "#missing-box" }),
    });
    expect(missingRes.status).toBe(422);
    const missingBody = (await missingRes.json()) as { error: string; message: string };
    expect(missingBody.error).toBe("BROWSER_ACTION_FAILED");
    expect(missingBody.message).toContain("Element not found: #missing-box");
    expect(missingBody.message).not.toContain(fakeToken);

    // 2. CLI command timeout -> 504 BROWSER_TIMEOUT
    const cliTimeoutRes = await fetch(`${info.baseUrl}/api/v1/nodes/node-br-err/browser/action`, {
      method: "POST",
      headers,
      body: JSON.stringify({ leaseId: "lease_err_1", action: "wait", target: "#slow-wait" }),
    });
    expect(cliTimeoutRes.status).toBe(504);
    const cliTimeoutBody = (await cliTimeoutRes.json()) as { error: string; message: string };
    expect(cliTimeoutBody.error).toBe("BROWSER_TIMEOUT");
    expect(cliTimeoutBody.message).toContain("timed out after 30000ms");

    // 3. Playwright wait timeout inside `agent-browser failed (1): Timeout ...` -> 504 BROWSER_TIMEOUT (not 422)
    const pwTimeoutRes = await fetch(`${info.baseUrl}/api/v1/nodes/node-br-err/browser/action`, {
      method: "POST",
      headers,
      body: JSON.stringify({ leaseId: "lease_err_1", action: "wait", target: "#pw-timeout" }),
    });
    expect(pwTimeoutRes.status).toBe(504);
    const pwTimeoutBody = (await pwTimeoutRes.json()) as { error: string; message: string };
    expect(pwTimeoutBody.error).toBe("BROWSER_TIMEOUT");
    expect(pwTimeoutBody.message).toContain("Timeout 10000ms exceeded");

    // 4. Missing binary / environment failure -> 502 BROWSER_RPC_FAILED
    const binRes = await fetch(`${info.baseUrl}/api/v1/nodes/node-br-err/browser/action`, {
      method: "POST",
      headers,
      body: JSON.stringify({ leaseId: "lease_err_1", action: "click", target: "#missing-bin" }),
    });
    expect(binRes.status).toBe(502);
    const binBody = (await binRes.json()) as { error: string; message: string };
    expect(binBody.error).toBe("BROWSER_RPC_FAILED");
    expect(binBody.message).toContain("agent-browser binary not found");

    // 5. Generic NodeRpcError -> 502 BROWSER_RPC_FAILED (never 500 INTERNAL_ERROR)
    const rpcRes = await fetch(`${info.baseUrl}/api/v1/nodes/node-br-err/browser/action`, {
      method: "POST",
      headers,
      body: JSON.stringify({ leaseId: "lease_err_1", action: "click", target: "#daemon-crash" }),
    });
    expect(rpcRes.status).toBe(502);
    const rpcBody = (await rpcRes.json()) as { error: string; message: string };
    expect(rpcBody.error).toBe("BROWSER_RPC_FAILED");
    expect(rpcBody.message).toContain("Unexpected browser daemon crash");
  });
});
