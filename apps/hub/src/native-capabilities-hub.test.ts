import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import WebSocket from "ws";
import { classifyNativeSlashCommand, type ProviderNativeCapabilitiesSnapshot } from "@nous/protocol";
import { generateEd25519KeyPair, signChallenge } from "./auth.js";
import { HubServer } from "./hub-server.js";

const cleanups: Array<() => Promise<void>> = [];

afterEach(async () => {
  while (cleanups.length > 0) {
    await cleanups.pop()!();
  }
});

async function connectMockNode(opts: {
  wsUrl: string;
  nodeId: string;
  keyPair?: { publicKeyPem: string; privateKeyPem: string };
  capabilities?: Record<string, unknown>;
  onRpc: (method: string, params: unknown) => unknown | Promise<unknown>;
}): Promise<{ ws: WebSocket; sendNotification: (method: string, params: unknown) => void; close: () => Promise<void> }> {
  const { publicKeyPem, privateKeyPem } = opts.keyPair ?? generateEd25519KeyPair();

  return new Promise((resolve, reject) => {
    const ws = new WebSocket(opts.wsUrl);
    let registered = false;

    ws.on("message", async (raw) => {
      const frame = JSON.parse(raw.toString()) as {
        id?: string | number;
        method?: string;
        params?: Record<string, unknown>;
      };

      if (frame.method === "node.challenge") {
        const nonce = String(frame.params?.nonce ?? "");
        const sig = signChallenge(nonce, opts.nodeId, privateKeyPem);
        ws.send(
          JSON.stringify({
            jsonrpc: "2.0",
            id: "reg-1",
            method: "node.register",
            params: {
              nodeId: opts.nodeId,
              name: opts.nodeId,
              platform: "linux",
              arch: "x64",
              publicKey: publicKeyPem,
              capabilities: opts.capabilities ?? {
                acpProviders: ["agy-acp", "claude-acp"],
                osSandbox: "none",
                cow: "none",
                herdrCore: false,
                agentBrowser: false,
              },
              allowedRoots: ["/tmp"],
              readOnlyRoots: [],
              activeRuns: [],
              challengeSignature: sig,
            },
          }),
        );
        return;
      }

      if (frame.id === "reg-1" && !registered) {
        registered = true;
        resolve({
          ws,
          sendNotification: (method: string, params: unknown) => {
            ws.send(JSON.stringify({ jsonrpc: "2.0", priority: "normal", method, params }));
          },
          close: () =>
            new Promise<void>((r) => {
              if (ws.readyState === WebSocket.CLOSED) return r();
              ws.once("close", () => r());
              ws.terminate();
            }),
        });
        return;
      }

      if (frame.method && frame.id !== undefined) {
        try {
          const result = await opts.onRpc(frame.method, frame.params);
          ws.send(JSON.stringify({ jsonrpc: "2.0", id: frame.id, result }));
        } catch (err) {
          ws.send(
            JSON.stringify({
              jsonrpc: "2.0",
              id: frame.id,
              error: { code: -32000, message: err instanceof Error ? err.message : String(err) },
            }),
          );
        }
      }
    });

    ws.on("error", reject);
  });
}

describe("Hub REST & WS: Native ACP Capabilities, Modes, L0 Guard, Tier 4 Slash Block & Compact", () => {
  it("serves native capabilities, enforces L0 mode guard, blocks Tier 4 slash commands, forwards RPCs & triggers /compact", async () => {
    const dir = mkdtempSync(join(tmpdir(), "nous-hub-native-cap-"));
    cleanups.push(async () => {
      rmSync(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
    });

    const hub = new HubServer({
      dbPath: join(dir, "hub.db"),
      artifactDir: join(dir, "artifacts"),
      knowledgeDir: join(dir, "knowledge"),
      apiToken: "test-hub-token",
      outboxPollMs: 50,
    });
    await hub.start();
    cleanups.push(async () => {
      await hub.stop();
    });

    const rpcCalls: Array<{ method: string; params: Record<string, unknown> }> = [];
    const node = await connectMockNode({
      wsUrl: hub.wsNodeUrl,
      nodeId: "node-native",
      onRpc: (method, params) => {
        const p = (params ?? {}) as Record<string, unknown>;
        rpcCalls.push({ method, params: p });
        if (method === "session.set_mode") {
          return { applied: true, warm: true, currentModeId: p.modeId };
        }
        if (method === "session.set_config_option") {
          return { applied: true, warm: true, configId: p.configId, value: p.value };
        }
        if (method === "session.run_turn") {
          return { accepted: true, runId: p.runId };
        }
        return {};
      },
    });
    cleanups.push(async () => {
      await node.close();
    });

    // Create an L1 bot + session and an L0 bot + session
    const l1Bot = hub.orchestrator.createBot({
      name: "l1-dev",
      defaultNodeId: "node-native",
      defaultProvider: "agy-acp",
      defaultModel: "gemini-2.5-pro",
      permissionPolicy: "L1",
      homeDir: dir,
    });
    const l0Bot = hub.orchestrator.createBot({
      name: "l0-reader",
      defaultNodeId: "node-native",
      defaultProvider: "agy-acp",
      defaultModel: "gemini-2.5-pro",
      permissionPolicy: "L0",
      homeDir: dir,
    });
    const l1Sess = hub.orchestrator.createSession({ botId: l1Bot.id });
    const l0Sess = hub.orchestrator.createSession({ botId: l0Bot.id });
    // Bind nativeSessionRef so Hub attempts live RPC on mode/config change
    hub.coreDb.db
      .prepare("UPDATE sessions SET native_session_ref = ? WHERE id = ?")
      .run("native_l1_ref", l1Sess.id);

    // Subscribe to /ws/ui before node pushes native_meta
    const uiEvents: Array<{ kind?: string; sessionId?: string; payload?: Record<string, unknown> }> = [];
    const uiWs = new WebSocket(`${hub.baseUrl.replace("http://", "ws://")}/ws/ui?token=test-hub-token`);
    uiWs.on("message", (raw) => {
      const msg = JSON.parse(raw.toString()) as { scope?: string; event?: { kind?: string; sessionId?: string; payload?: Record<string, unknown> } };
      if (msg.event) uiEvents.push(msg.event);
    });
    await new Promise<void>((r) => uiWs.once("open", () => r()));
    cleanups.push(
      () =>
        new Promise<void>((r) => {
          if (uiWs.readyState === WebSocket.CLOSED) return r();
          uiWs.once("close", () => r());
          uiWs.terminate();
        }),
    );

    const snapshot: ProviderNativeCapabilitiesSnapshot = {
      provider: "agy-acp",
      source: "live",
      availableCommands: [
        classifyNativeSlashCommand({ name: "compact", description: "Compact context" }),
        classifyNativeSlashCommand({ name: "plan", description: "Plan mode" }),
        classifyNativeSlashCommand({ name: "goal", description: "Goal loop", inputHint: "<obj>" }),
        classifyNativeSlashCommand({ name: "logout", description: "Sign out" }),
      ],
      availableModes: [
        { id: "default", name: "Default", semantic: "default", requiresWritePermission: false },
        { id: "plan", name: "Plan", semantic: "plan", requiresWritePermission: false },
        { id: "accept-edits", name: "Accept Edits", semantic: "accept_edits", requiresWritePermission: true },
        { id: "auto", name: "Auto", semantic: "auto", requiresWritePermission: true },
        { id: "bypassPermissions", name: "Bypass", semantic: "bypass", requiresWritePermission: true },
      ],
      currentModeId: "default",
      extraConfigOptions: [
        {
          id: "fast",
          name: "Fast Mode",
          type: "select",
          currentValue: "off",
          options: [
            { value: "off", name: "Off" },
            { value: "on", name: "On" },
          ],
        },
      ],
      supportsCompact: true,
      updatedAt: Date.now(),
    };

    node.sendNotification("session.native_meta", {
      nodeId: "node-native",
      sessionId: l1Sess.id,
      nativeSessionRef: "native_l1_ref",
      snapshot,
    });

    await new Promise((r) => setTimeout(r, 100));

    const headers = {
      authorization: "Bearer test-hub-token",
      "content-type": "application/json",
    };

    // 1. GET /api/v1/sessions/:id/native-capabilities works for both l1Sess and provider-cached l0Sess
    const capRes = await fetch(`${hub.baseUrl}/api/v1/sessions/${l1Sess.id}/native-capabilities`, { headers });
    expect(capRes.status).toBe(200);
    const capBody = (await capRes.json()) as ProviderNativeCapabilitiesSnapshot;
    expect(capBody.supportsCompact).toBe(true);
    expect(capBody.availableCommands.map((c) => c.name)).toContain("compact");
    expect(capBody.availableModes.map((m) => m.id)).toContain("accept-edits");

    const l0CapRes = await fetch(`${hub.baseUrl}/api/v1/sessions/${l0Sess.id}/native-capabilities`, { headers });
    expect(l0CapRes.status).toBe(200);
    const l0CapBody = (await l0CapRes.json()) as ProviderNativeCapabilitiesSnapshot;
    expect(l0CapBody.availableCommands.map((c) => c.name)).toContain("compact");

    // 2. L0 Mode Guard rejects accept-edits / auto / bypassPermissions with 403, allows plan
    for (const forbiddenMode of ["accept-edits", "auto", "bypassPermissions"]) {
      const res = await fetch(`${hub.baseUrl}/api/v1/sessions/${l0Sess.id}/mode`, {
        method: "POST",
        headers,
        body: JSON.stringify({ modeId: forbiddenMode }),
      });
      expect(res.status).toBe(403);
      const errBody = (await res.json()) as { error: string };
      expect(errBody.error).toBe("L0_MODE_FORBIDDEN");
    }
    const l0PlanRes = await fetch(`${hub.baseUrl}/api/v1/sessions/${l0Sess.id}/mode`, {
      method: "POST",
      headers,
      body: JSON.stringify({ modeId: "plan" }),
    });
    expect(l0PlanRes.status).toBe(200);

    // 3. L1 mode switch persists & calls session.set_mode RPC
    const modeRes = await fetch(`${hub.baseUrl}/api/v1/sessions/${l1Sess.id}/mode`, {
      method: "POST",
      headers,
      body: JSON.stringify({ modeId: "accept-edits" }),
    });
    expect(modeRes.status).toBe(200);
    const modeBody = (await modeRes.json()) as { ok: boolean; appliedLive: boolean; currentModeId: string };
    expect(modeBody.ok).toBe(true);
    expect(modeBody.appliedLive).toBe(true);
    expect(modeBody.currentModeId).toBe("accept-edits");
    expect(rpcCalls.some((c) => c.method === "session.set_mode" && c.params.modeId === "accept-edits")).toBe(true);

    // 4. Config option switch persists & calls session.set_config_option RPC
    const cfgRes = await fetch(`${hub.baseUrl}/api/v1/sessions/${l1Sess.id}/config-option`, {
      method: "POST",
      headers,
      body: JSON.stringify({ configId: "fast", value: "on" }),
    });
    expect(cfgRes.status).toBe(200);
    const cfgBody = (await cfgRes.json()) as { ok: boolean; appliedLive: boolean };
    expect(cfgBody.ok).toBe(true);
    expect(cfgBody.appliedLive).toBe(true);
    expect(
      rpcCalls.some(
        (c) =>
          c.method === "session.set_config_option" &&
          c.params.configId === "fast" &&
          c.params.value === "on" &&
          c.params.permissionLevel === "L1",
      ),
    ).toBe(true);

    // 5. Tier 4 Blocked Slash Guard blocks /logout and /remote-control with 400 NATIVE_SLASH_BLOCKED
    for (const blockedPrompt of ["/logout", "/remote-control enable", "/plugin list"]) {
      const turnRes = await fetch(`${hub.baseUrl}/api/v1/sessions/${l1Sess.id}/turns`, {
        method: "POST",
        headers,
        body: JSON.stringify({ userPrompt: blockedPrompt, cwd: dir }),
      });
      expect(turnRes.status).toBe(400);
      const errBody = (await turnRes.json()) as { error: string };
      expect(errBody.error).toBe("NATIVE_SLASH_BLOCKED");
    }

    // 6. POST /api/v1/sessions/:id/compact dispatches `/compact` turn (202) and propagates modeId + extraConfigOptions
    const compactRes = await fetch(`${hub.baseUrl}/api/v1/sessions/${l1Sess.id}/compact`, {
      method: "POST",
      headers,
      body: JSON.stringify({ cwd: dir }),
    });
    expect(compactRes.status).toBe(202);

    // Wait briefly for outbox worker to dispatch `session.run_turn`
    await new Promise((r) => setTimeout(r, 200));
    const runTurnCall = rpcCalls.find((c) => c.method === "session.run_turn");
    expect(runTurnCall).toBeDefined();
    expect(runTurnCall?.params.userPrompt).toBe("/compact");
    expect(runTurnCall?.params.modeId).toBe("accept-edits");
    expect(runTurnCall?.params.extraConfigOptions).toEqual({ fast: "on" });

    // Second /compact while session is running returns 409 SESSION_BUSY
    const compactBusyRes = await fetch(`${hub.baseUrl}/api/v1/sessions/${l1Sess.id}/compact`, {
      method: "POST",
      headers,
      body: JSON.stringify({ cwd: dir }),
    });
    expect(compactBusyRes.status).toBe(409);

    // Verify UI WS received session_native_meta broadcasts
    expect(uiEvents.some((e) => e.kind === "session_native_meta")).toBe(true);
  });

  it("serves static fallback catalog (source: 'fallback') for cold standard providers and immediately supersedes with live data (source: 'live')", async () => {
    const dir = mkdtempSync(join(tmpdir(), "nous-hub-native-fallback-"));
    cleanups.push(async () => {
      rmSync(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
    });

    const hub = new HubServer({
      dbPath: join(dir, "hub.db"),
      artifactDir: join(dir, "artifacts"),
      knowledgeDir: join(dir, "knowledge"),
      apiToken: "fallback-token",
    });
    await hub.start();
    cleanups.push(async () => {
      await hub.stop();
    });

    const coldKeyPair = generateEd25519KeyPair();
    hub.orchestrator.upsertNode({
      id: "node-cold",
      name: "Cold Node",
      platform: "linux",
      arch: "x64",
      publicKey: coldKeyPair.publicKeyPem,
      capabilities: {
        acpProviders: ["claude-acp", "codex-acp", "custom-acp"],
        osSandbox: "none",
        cow: "none",
        herdrCore: false,
        agentBrowser: false,
      },
      allowedRoots: [dir],
    });

    const claudeBot = hub.orchestrator.createBot({
      name: "claude-cold-bot",
      defaultNodeId: "node-cold",
      defaultProvider: "claude-acp",
      defaultModel: "claude-opus-4-6",
      permissionPolicy: "L1",
      homeDir: dir,
    });
    const customBot = hub.orchestrator.createBot({
      name: "custom-cold-bot",
      defaultNodeId: "node-cold",
      defaultProvider: "custom-acp",
      defaultModel: "custom-1",
      permissionPolicy: "L1",
      homeDir: dir,
    });
    const claudeSess = hub.orchestrator.createSession({ botId: claudeBot.id });
    const customSess = hub.orchestrator.createSession({ botId: customBot.id });

    // Persist session-level overrides before live data arrives
    hub.orchestrator.setSessionMode(claudeSess.id, "plan");
    hub.orchestrator.setSessionConfigOption(claudeSess.id, "fast", "on");

    const headers = {
      authorization: "Bearer fallback-token",
      "content-type": "application/json",
    };

    // Cold claude-acp session receives source="fallback" with built-in commands/modes/extraConfigOptions + persisted overrides
    const coldRes = await fetch(
      `${hub.baseUrl}/api/v1/sessions/${claudeSess.id}/native-capabilities`,
      { headers },
    );
    expect(coldRes.status).toBe(200);
    const coldSnap = (await coldRes.json()) as ProviderNativeCapabilitiesSnapshot;
    expect(coldSnap.source).toBe("fallback");
    expect(coldSnap.supportsCompact).toBe(true);
    expect(coldSnap.currentModeId).toBe("plan");
    expect(coldSnap.availableCommands.map((c) => c.name)).toContain("code-review");
    expect(coldSnap.availableCommands.map((c) => c.name)).toContain("recap");
    expect(coldSnap.extraConfigOptions.find((o) => o.id === "fast")?.currentValue).toBe("on");
    expect(coldSnap.extraConfigOptions.find((o) => o.id === "ultracode")?.currentValue).toBe("off");

    // Cold unknown custom provider returns empty fallback cleanly
    const customRes = await fetch(
      `${hub.baseUrl}/api/v1/sessions/${customSess.id}/native-capabilities`,
      { headers },
    );
    expect(customRes.status).toBe(200);
    const customSnap = (await customRes.json()) as ProviderNativeCapabilitiesSnapshot;
    expect(customSnap.source).toBe("fallback");
    expect(customSnap.availableCommands).toEqual([]);
    expect(customSnap.availableModes).toEqual([]);

    // Connect node and push live snapshot -> completely supersedes fallback with source="live"
    const node = await connectMockNode({
      wsUrl: hub.wsNodeUrl,
      nodeId: "node-cold",
      keyPair: coldKeyPair,
      onRpc: () => ({}),
    });
    cleanups.push(async () => {
      await node.close();
    });

    node.sendNotification("session.native_meta", {
      nodeId: "node-cold",
      snapshot: {
        provider: "claude-acp",
        source: "live",
        availableCommands: [
          classifyNativeSlashCommand({ name: "compact", description: "Live compact" }),
          classifyNativeSlashCommand({ name: "custom-live-cmd", description: "Live user cmd (user)" }),
        ],
        availableModes: [
          { id: "default", name: "Default", semantic: "default", requiresWritePermission: false },
          { id: "plan", name: "Plan", semantic: "plan", requiresWritePermission: false },
        ],
        currentModeId: "default",
        extraConfigOptions: [],
        supportsCompact: true,
        updatedAt: Date.now(),
      },
    });
    await new Promise((r) => setTimeout(r, 100));

    const liveRes = await fetch(
      `${hub.baseUrl}/api/v1/sessions/${claudeSess.id}/native-capabilities`,
      { headers },
    );
    expect(liveRes.status).toBe(200);
    const liveSnap = (await liveRes.json()) as ProviderNativeCapabilitiesSnapshot;
    expect(liveSnap.source).toBe("live");
    expect(liveSnap.availableCommands.map((c) => c.name)).toEqual(["compact", "custom-live-cmd"]);
    // Persisted session mode still reflected cleanly
    expect(liveSnap.currentModeId).toBe("plan");
  });

  it("replaces stale hardcoded agy-acp catalog models with live discovered availableModels, normalizes claude-code-acp -> claude-acp, and clears stale session capabilities on cross-CLI provider switch", async () => {
    const dir = mkdtempSync(join(tmpdir(), "nous-hub-live-models-"));
    cleanups.push(async () => {
      rmSync(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
    });

    const hub = new HubServer({
      dbPath: join(dir, "hub.db"),
      artifactDir: join(dir, "artifacts"),
      knowledgeDir: join(dir, "knowledge"),
      apiToken: "live-models-token",
    });
    await hub.start();
    cleanups.push(async () => {
      await hub.stop();
    });

    const keyPair = generateEd25519KeyPair();
    hub.orchestrator.upsertNode({
      id: "node-live-models",
      name: "Live Models Node",
      platform: "linux",
      arch: "x64",
      publicKey: keyPair.publicKeyPem,
      capabilities: {
        acpProviders: ["agy-acp", "pi-acp", "claude-code-acp"],
        providerModels: {
          "pi-acp": [
            { id: "anthropic/claude-sonnet-4", label: "Claude Sonnet 4 (Pi)", contextWindowTokens: 200_000 },
          ],
        },
        osSandbox: "none",
        cow: "none",
        herdrCore: false,
        agentBrowser: false,
      },
      allowedRoots: [dir],
    });

    const node = await connectMockNode({
      wsUrl: hub.wsNodeUrl,
      nodeId: "node-live-models",
      keyPair,
      capabilities: {
        acpProviders: ["agy-acp", "pi-acp", "claude-code-acp"],
        providerModels: {
          "pi-acp": [
            { id: "anthropic/claude-sonnet-4", label: "Claude Sonnet 4 (Pi)", contextWindowTokens: 200_000 },
          ],
        },
        osSandbox: "none",
        cow: "none",
        herdrCore: false,
        agentBrowser: false,
      },
      onRpc: () => ({}),
    });
    cleanups.push(async () => {
      await node.close();
    });

    const bot = hub.orchestrator.createBot({
      name: "agy-bot",
      defaultNodeId: "node-live-models",
      defaultProvider: "agy-acp",
      defaultModel: "gemini-3-pro",
      permissionPolicy: "L1",
      homeDir: dir,
    });
    const sess = hub.orchestrator.createSession({ botId: bot.id });
    const headers = {
      authorization: "Bearer live-models-token",
      "content-type": "application/json",
    };

    // Verify default catalog before any custom provider is advertised contains ONLY the 4 first-class providers
    const defaultCatalogRes = await fetch(`${hub.baseUrl}/api/v1/providers/models`, { headers });
    expect(defaultCatalogRes.status).toBe(200);
    const defaultCatalog = (await defaultCatalogRes.json()) as {
      providers: Array<{ id: string }>;
    };
    expect(defaultCatalog.providers.map((p) => p.id).sort()).toEqual([
      "agy-acp",
      "claude-acp",
      "codex-acp",
      "pi-acp",
    ]);

    // Push live agy-acp capabilities with real discovered models & per-model efforts
    node.sendNotification("session.native_meta", {
      nodeId: "node-live-models",
      sessionId: sess.id,
      snapshot: {
        provider: "agy-acp",
        source: "live",
        availableCommands: [],
        availableModes: [
          { id: "default", name: "Default", semantic: "default", requiresWritePermission: false },
          { id: "plan", name: "Plan", semantic: "plan", requiresWritePermission: false },
        ],
        currentModeId: "default",
        extraConfigOptions: [],
        availableModels: [
          {
            id: "gemini-3-pro",
            label: "Gemini 3 Pro",
            supportedEfforts: ["low", "medium", "high", "xhigh"],
            supportsEffort: true,
          },
          {
            id: "gemini-3-flash",
            label: "Gemini 3 Flash",
            supportedEfforts: ["low", "medium", "high"],
            supportsEffort: true,
          },
        ],
        availableEfforts: ["low", "medium", "high", "xhigh"],
        supportsEffort: true,
        supportsCompact: true,
        updatedAt: Date.now(),
      },
    });
    // Push live claude-acp (with `max` on Opus, unsupported on Haiku) & codex-acp (supportsEffort: false)
    node.sendNotification("session.native_meta", {
      nodeId: "node-live-models",
      snapshot: {
        provider: "claude-acp",
        source: "live",
        availableCommands: [],
        availableModes: [],
        currentModeId: null,
        extraConfigOptions: [],
        availableModels: [
          {
            id: "claude-opus-4-6",
            label: "Claude Opus 4.6",
            supportedEfforts: ["low", "medium", "high", "max"],
            supportsEffort: true,
          },
          {
            id: "claude-haiku-4-5",
            label: "Claude Haiku 4.5",
            supportedEfforts: [],
            supportsEffort: false,
          },
        ],
        availableEfforts: ["low", "medium", "high", "max"],
        supportsEffort: true,
        supportsCompact: true,
        updatedAt: Date.now(),
      },
    });
    node.sendNotification("session.native_meta", {
      nodeId: "node-live-models",
      snapshot: {
        provider: "codex-acp",
        source: "live",
        availableCommands: [],
        availableModes: [],
        currentModeId: null,
        extraConfigOptions: [],
        availableModels: [
          { id: "gpt-5.4", label: "GPT-5.4", supportedEfforts: [], supportsEffort: false },
        ],
        supportsEffort: false,
        supportsCompact: false,
        updatedAt: Date.now(),
      },
    });
    await new Promise((r) => setTimeout(r, 100));

    const catalogRes = await fetch(`${hub.baseUrl}/api/v1/providers/models`, { headers });
    expect(catalogRes.status).toBe(200);
    const catalog = (await catalogRes.json()) as {
      providers: Array<{
        id: string;
        availableOnNodes: string[];
        availableEfforts?: string[];
        supportsEffort?: boolean;
        models: Array<{ id: string; supportedEfforts?: string[]; supportsEffort?: boolean }>;
      }>;
    };

    // 1. agy-acp now shows live discovered models + provider & per-model efforts
    const agyEntry = catalog.providers.find((p) => p.id === "agy-acp");
    expect(agyEntry?.models.map((m) => m.id)).toEqual(["gemini-3-pro", "gemini-3-flash"]);
    expect(agyEntry?.availableEfforts).toEqual(["low", "medium", "high", "xhigh"]);
    expect(agyEntry?.supportsEffort).toBe(true);
    expect(agyEntry?.models.find((m) => m.id === "gemini-3-flash")?.supportedEfforts).toEqual([
      "low",
      "medium",
      "high",
    ]);
    // 2. pi-acp retains live providerModels discovery
    const piEntry = catalog.providers.find((p) => p.id === "pi-acp");
    expect(piEntry?.models.map((m) => m.id)).toContain("anthropic/claude-sonnet-4");
    // 3. claude-code-acp is normalized cleanly to claude-acp and preserves Opus max + Haiku supportsEffort:false
    const claudeEntry = catalog.providers.find((p) => p.id === "claude-acp");
    expect(claudeEntry?.availableOnNodes).toContain("node-live-models");
    expect(claudeEntry?.availableEfforts).toEqual(["low", "medium", "high", "max"]);
    expect(claudeEntry?.supportsEffort).toBe(true);
    expect(claudeEntry?.models.find((m) => m.id === "claude-opus-4-6")?.supportedEfforts).toEqual([
      "low",
      "medium",
      "high",
      "max",
    ]);
    expect(claudeEntry?.models.find((m) => m.id === "claude-haiku-4-5")).toMatchObject({
      supportedEfforts: [],
      supportsEffort: false,
    });
    expect(catalog.providers.some((p) => p.id === "claude-code-acp")).toBe(false);
    expect(catalog.providers.some((p) => p.id === "gemini-cli")).toBe(false);
    expect(catalog.providers.some((p) => p.id === "opencode")).toBe(false);
    // 4. codex-acp explicitly propagates supportsEffort: false and omits fake availableEfforts
    const codexEntry = catalog.providers.find((p) => p.id === "codex-acp");
    expect(codexEntry?.supportsEffort).toBe(false);
    expect(codexEntry?.availableEfforts).toBeUndefined();

    // 4. Cross-provider switch clears stale agy-acp session snapshot so native-capabilities reflects pi-acp
    const swRes = await fetch(`${hub.baseUrl}/api/v1/sessions/${sess.id}/switch-model`, {
      method: "POST",
      headers,
      body: JSON.stringify({
        provider: "pi-acp",
        model: "anthropic/claude-sonnet-4",
        effort: "off",
      }),
    });
    expect(swRes.status).toBe(200);
    const swJson = (await swRes.json()) as { session: { provider: string; model: string; effort: string } };
    expect(swJson.session.provider).toBe("pi-acp");
    expect(swJson.session.model).toBe("anthropic/claude-sonnet-4");
    expect(swJson.session.effort).toBe("off");

    const capsAfter = (await (
      await fetch(`${hub.baseUrl}/api/v1/sessions/${sess.id}/native-capabilities`, { headers })
    ).json()) as ProviderNativeCapabilitiesSnapshot;
    expect(capsAfter.provider).toBe("pi-acp");
    expect(capsAfter.availableEfforts).toBeUndefined();

    // 5. Server-side effort clamping on switch-model & sidechat create when live pi-acp catalog only supports off..high (NO xhigh)
    node.sendNotification("session.native_meta", {
      nodeId: "node-live-models",
      snapshot: {
        provider: "pi-acp",
        source: "live",
        availableCommands: [],
        availableModes: [],
        currentModeId: null,
        extraConfigOptions: [],
        availableModels: [
          {
            id: "anthropic/claude-sonnet-4",
            label: "Claude Sonnet 4 (Pi)",
            supportedEfforts: ["off", "minimal", "low", "medium", "high"],
            supportsEffort: true,
          },
          {
            id: "custom/no-reasoning",
            label: "No Reasoning Model",
            supportedEfforts: [],
            supportsEffort: false,
          },
        ],
        availableEfforts: ["off", "minimal", "low", "medium", "high"],
        supportsEffort: true,
        supportsCompact: true,
        updatedAt: Date.now(),
      },
    });
    await new Promise((r) => setTimeout(r, 100));

    // 5a. Explicit effort: "xhigh" -> clamped to "high" and persisted in SQLite
    const clampExplicitRes = await fetch(`${hub.baseUrl}/api/v1/sessions/${sess.id}/switch-model`, {
      method: "POST",
      headers,
      body: JSON.stringify({
        provider: "pi-acp",
        model: "anthropic/claude-sonnet-4",
        effort: "xhigh",
      }),
    });
    expect(clampExplicitRes.status).toBe(200);
    const clampExplicitJson = (await clampExplicitRes.json()) as {
      session: { provider: string; model: string; effort: string };
    };
    expect(clampExplicitJson.session.effort).toBe("high");
    expect(hub.orchestrator.getSession(sess.id)?.effort).toBe("high");

    // 5b. Switch back to agy-acp with effort: "xhigh", then switch to pi-acp OMITTING effort -> still clamps xhigh -> high
    await fetch(`${hub.baseUrl}/api/v1/sessions/${sess.id}/switch-model`, {
      method: "POST",
      headers,
      body: JSON.stringify({
        provider: "agy-acp",
        model: "gemini-3-pro",
        effort: "xhigh",
      }),
    });
    expect(hub.orchestrator.getSession(sess.id)?.effort).toBe("xhigh");

    const clampOmittedRes = await fetch(`${hub.baseUrl}/api/v1/sessions/${sess.id}/switch-model`, {
      method: "POST",
      headers,
      body: JSON.stringify({
        provider: "pi-acp",
        model: "anthropic/claude-sonnet-4",
      }),
    });
    expect(clampOmittedRes.status).toBe(200);
    const clampOmittedJson = (await clampOmittedRes.json()) as {
      session: { provider: string; model: string; effort: string };
    };
    expect(clampOmittedJson.session.effort).toBe("high");
    expect(hub.orchestrator.getSession(sess.id)?.effort).toBe("high");

    // 5c. Sidechat create with explicit/inherited xhigh targeting pi-acp off..high model -> clamped to high
    const sidechatRes = await fetch(`${hub.baseUrl}/api/v1/sessions/${sess.id}/sidechats`, {
      method: "POST",
      headers,
      body: JSON.stringify({
        provider: "pi-acp",
        model: "anthropic/claude-sonnet-4",
        effort: "xhigh",
      }),
    });
    expect(sidechatRes.status).toBe(201);
    const sidechatJson = (await sidechatRes.json()) as { sidechat: { effort: string } };
    expect(sidechatJson.sidechat.effort).toBe("high");

    // 5d. Non-effort model (supportsEffort: false / supportedEfforts: []) preserves incoming effort cleanly
    const noEffRes = await fetch(`${hub.baseUrl}/api/v1/sessions/${sess.id}/switch-model`, {
      method: "POST",
      headers,
      body: JSON.stringify({
        provider: "pi-acp",
        model: "custom/no-reasoning",
        effort: "medium",
      }),
    });
    expect(noEffRes.status).toBe(200);
    const noEffJson = (await noEffRes.json()) as { session: { effort: string } };
    expect(noEffJson.session.effort).toBe("medium");
  });

  it("clears currentModeId & extraConfigOptions on cross-provider switch-model, validates effort (rejects invalid, never persists ''), isolates cold mode/config updates, and blocks Tier 4b slash commands on /steer", async () => {
    const dir = mkdtempSync(join(tmpdir(), "nous-hub-prb-guards-"));
    cleanups.push(async () => {
      rmSync(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
    });

    const hub = new HubServer({
      dbPath: join(dir, "hub.db"),
      artifactDir: join(dir, "artifacts"),
      knowledgeDir: join(dir, "knowledge"),
      apiToken: "prb-guards-token",
      outboxPollMs: 30,
    });
    await hub.start();
    cleanups.push(async () => {
      await hub.stop();
    });

    const headers = {
      authorization: "Bearer prb-guards-token",
      "content-type": "application/json",
    };

    const keyPair = generateEd25519KeyPair();
    hub.orchestrator.upsertNode({
      id: "node-prb-cold",
      name: "PR-B Cold Node",
      platform: "linux",
      arch: "x64",
      publicKey: keyPair.publicKeyPem,
      capabilities: {
        acpProviders: ["claude-acp", "codex-acp", "agy-acp", "pi-acp"],
        osSandbox: "none",
        cow: "none",
        herdrCore: false,
        agentBrowser: false,
      },
      allowedRoots: [dir],
    });

    const claudeBot = hub.orchestrator.createBot({
      name: "claude-prb-bot",
      defaultNodeId: "node-prb-cold",
      defaultProvider: "claude-acp",
      defaultModel: "claude-opus-4-6",
      permissionPolicy: "L1",
      homeDir: dir,
    });

    const coldSessA = hub.orchestrator.createSession({ botId: claudeBot.id });
    const coldSessB = hub.orchestrator.createSession({ botId: claudeBot.id });

    // --- Fix 3: Cold-session POST /mode & /config-option must NOT poison providerSnapshots or leak to sibling ---
    const coldModeRes = await fetch(`${hub.baseUrl}/api/v1/sessions/${coldSessA.id}/mode`, {
      method: "POST",
      headers,
      body: JSON.stringify({ modeId: "plan" }),
    });
    expect(coldModeRes.status).toBe(200);
    const coldModeBody = (await coldModeRes.json()) as {
      appliedLive: boolean;
      snapshot: ProviderNativeCapabilitiesSnapshot;
    };
    expect(coldModeBody.appliedLive).toBe(false);
    expect(coldModeBody.snapshot.source).toBe("fallback");
    expect(coldModeBody.snapshot.currentModeId).toBe("plan");

    const coldCfgRes = await fetch(`${hub.baseUrl}/api/v1/sessions/${coldSessA.id}/config-option`, {
      method: "POST",
      headers,
      body: JSON.stringify({ configId: "fast", value: "on" }),
    });
    expect(coldCfgRes.status).toBe(200);
    const coldCfgBody = (await coldCfgRes.json()) as {
      appliedLive: boolean;
      snapshot: ProviderNativeCapabilitiesSnapshot;
    };
    expect(coldCfgBody.appliedLive).toBe(false);
    expect(coldCfgBody.snapshot.source).toBe("fallback");
    expect(coldCfgBody.snapshot.extraConfigOptions.find((o) => o.id === "fast")?.currentValue).toBe("on");

    // Node-wide live providerSnapshots must remain empty (no poisoning!)
    const nativeSvc = (
      hub as unknown as {
        ctx: { services: { nativeCapabilities: { listLiveProviderSnapshots: () => unknown[] } } };
      }
    ).ctx.services.nativeCapabilities;
    expect(nativeSvc.listLiveProviderSnapshots()).toEqual([]);

    // Sibling cold session B must still see source: "fallback" and its own clean defaults (no leakage from A)
    const siblingCapRes = await fetch(
      `${hub.baseUrl}/api/v1/sessions/${coldSessB.id}/native-capabilities`,
      { headers },
    );
    expect(siblingCapRes.status).toBe(200);
    const siblingCap = (await siblingCapRes.json()) as ProviderNativeCapabilitiesSnapshot;
    expect(siblingCap.source).toBe("fallback");
    expect(siblingCap.currentModeId).toBe("default");
    expect(siblingCap.extraConfigOptions.find((o) => o.id === "fast")?.currentValue).toBe("off");

    // --- Fix 2: POST /switch-model with effort: "" / null never persists "", rejects invalid strings with 400 ---
    const setHighRes = await fetch(`${hub.baseUrl}/api/v1/sessions/${coldSessA.id}/switch-model`, {
      method: "POST",
      headers,
      body: JSON.stringify({ model: "claude-opus-4-6", effort: "high" }),
    });
    expect(setHighRes.status).toBe(200);
    expect(hub.orchestrator.getSession(coldSessA.id)?.effort).toBe("high");

    const emptyEffortRes = await fetch(
      `${hub.baseUrl}/api/v1/sessions/${coldSessA.id}/switch-model`,
      {
        method: "POST",
        headers,
        body: JSON.stringify({ model: "claude-opus-4-6", effort: "" }),
      },
    );
    expect(emptyEffortRes.status).toBe(200);
    const emptyEffortBody = (await emptyEffortRes.json()) as { session: { effort: string } };
    expect(emptyEffortBody.session.effort).toBe("high");
    expect(hub.orchestrator.getSession(coldSessA.id)?.effort).toBe("high");

    const nullEffortRes = await fetch(
      `${hub.baseUrl}/api/v1/sessions/${coldSessA.id}/switch-model`,
      {
        method: "POST",
        headers,
        body: JSON.stringify({ model: "claude-opus-4-6", effort: null }),
      },
    );
    expect(nullEffortRes.status).toBe(200);
    expect(hub.orchestrator.getSession(coldSessA.id)?.effort).toBe("high");

    for (const badEffort of ["turbo", "   ", 123]) {
      const badRes = await fetch(`${hub.baseUrl}/api/v1/sessions/${coldSessA.id}/switch-model`, {
        method: "POST",
        headers,
        body: JSON.stringify({ model: "claude-opus-4-6", effort: badEffort }),
      });
      expect(badRes.status).toBe(400);
      const badBody = (await badRes.json()) as { error: string };
      expect(badBody.error).toBe("INVALID_EFFORT");
    }

    // --- Fix 1: Cross-provider switch-model clears currentModeId & extraConfigOptions and never forwards them ---
    const rpcCalls: Array<{ method: string; params: Record<string, unknown> }> = [];
    const node = await connectMockNode({
      wsUrl: hub.wsNodeUrl,
      nodeId: "node-prb-cold",
      keyPair,
      capabilities: {
        acpProviders: ["claude-acp", "codex-acp", "agy-acp", "pi-acp"],
        osSandbox: "none",
        cow: "none",
        herdrCore: false,
        agentBrowser: false,
      },
      onRpc: (method, params) => {
        const p = (params ?? {}) as Record<string, unknown>;
        rpcCalls.push({ method, params: p });
        if (method === "session.run_turn") return { accepted: true, runId: p.runId };
        if (method === "session.steer") return { delivered: true, mode: "live" };
        return {};
      },
    });
    cleanups.push(async () => {
      await node.close();
    });

    // Switch coldSessA from claude-acp (which has currentModeId="acceptEdits" & extraConfigOptions={fast:"on"}) to codex-acp
    const crossSwitchRes = await fetch(
      `${hub.baseUrl}/api/v1/sessions/${coldSessA.id}/switch-model`,
      {
        method: "POST",
        headers,
        body: JSON.stringify({ provider: "codex-acp", model: "gpt-5.4", effort: "" }),
      },
    );
    expect(crossSwitchRes.status).toBe(200);
    const crossSess = hub.orchestrator.getSession(coldSessA.id)!;
    expect(crossSess.provider).toBe("codex-acp");
    expect(crossSess.currentModeId).toBeNull();
    expect(crossSess.extraConfigOptions).toEqual({});
    expect(crossSess.effort).toBe("high");

    // Submit a turn after cross-provider switch + empty-effort switch: must succeed and NOT carry stale modeId/extraConfigOptions
    const turnRes = await fetch(`${hub.baseUrl}/api/v1/sessions/${coldSessA.id}/turns`, {
      method: "POST",
      headers,
      body: JSON.stringify({ userPrompt: "Inspect workspace", cwd: dir }),
    });
    expect(turnRes.status).toBe(202);
    await new Promise((r) => setTimeout(r, 150));

    const runTurn = rpcCalls.find((c) => c.method === "session.run_turn");
    expect(runTurn).toBeDefined();
    expect(runTurn?.params.provider).toBe("codex-acp");
    expect(runTurn?.params.effort).toBe("high");
    expect(runTurn?.params.modeId).toBeUndefined();
    expect(runTurn?.params.extraConfigOptions).toBeUndefined();

    // --- Fix 4: POST /sessions/:id/steer enforces Tier 4b blocked native slash guard even during an active turn ---
    for (const blockedSteer of ["/logout", "/plugin list", "/remote-control enable"]) {
      const steerRes = await fetch(`${hub.baseUrl}/api/v1/sessions/${coldSessA.id}/steer`, {
        method: "POST",
        headers,
        body: JSON.stringify({ text: blockedSteer }),
      });
      expect(steerRes.status).toBe(400);
      const steerErr = (await steerRes.json()) as { error: string; command?: string };
      expect(steerErr.error).toBe("NATIVE_SLASH_BLOCKED");
      expect(steerErr.command).toBeTruthy();
    }
    expect(rpcCalls.some((c) => c.method === "session.steer")).toBe(false);

    // Normal steer text during active turn still succeeds
    const okSteerRes = await fetch(`${hub.baseUrl}/api/v1/sessions/${coldSessA.id}/steer`, {
      method: "POST",
      headers,
      body: JSON.stringify({ text: "Focus on tests first" }),
    });
    expect(okSteerRes.status).toBe(200);
    expect(rpcCalls.some((c) => c.method === "session.steer")).toBe(true);
  });

  it("enforces L0 write-mode guard on POST /api/v1/sessions/:id/config-option (cold and warm) and forwards permissionLevel in session.set_config_option RPC", async () => {
    const dir = mkdtempSync(join(tmpdir(), "nous-hub-l0-cfg-guard-"));
    cleanups.push(async () => {
      rmSync(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
    });

    const hub = new HubServer({
      dbPath: join(dir, "hub.db"),
      artifactDir: join(dir, "artifacts"),
      knowledgeDir: join(dir, "knowledge"),
      apiToken: "l0-cfg-token",
    });
    await hub.start();
    cleanups.push(async () => {
      await hub.stop();
    });

    const keyPair = generateEd25519KeyPair();
    const rpcCalls: Array<{ method: string; params: Record<string, unknown> }> = [];
    const node = await connectMockNode({
      wsUrl: hub.wsNodeUrl,
      nodeId: "node-l0-cfg",
      keyPair,
      capabilities: {
        acpProviders: ["codex-acp"],
        osSandbox: "none",
        cow: "none",
        herdrCore: false,
        agentBrowser: false,
      },
      onRpc: (method, params) => {
        const p = (params ?? {}) as Record<string, unknown>;
        rpcCalls.push({ method, params: p });
        if (method === "session.set_config_option") {
          return {
            applied: true,
            warm: true,
            configId: String(p.configId ?? ""),
            value: String(p.value ?? ""),
          };
        }
        return {};
      },
    });
    cleanups.push(async () => {
      await node.close();
    });

    const l0Bot = hub.orchestrator.createBot({
      name: "l0-cfg-bot",
      defaultNodeId: "node-l0-cfg",
      defaultProvider: "codex-acp",
      defaultModel: "gpt-5.4",
      permissionPolicy: "L0",
      homeDir: dir,
    });
    const l1Bot = hub.orchestrator.createBot({
      name: "l1-cfg-bot",
      defaultNodeId: "node-l0-cfg",
      defaultProvider: "codex-acp",
      defaultModel: "gpt-5.4",
      permissionPolicy: "L1",
      homeDir: dir,
    });

    const coldL0Sess = hub.orchestrator.createSession({ botId: l0Bot.id });
    const warmL0Sess = hub.orchestrator.createSession({ botId: l0Bot.id });
    const warmL1Sess = hub.orchestrator.createSession({ botId: l1Bot.id });
    hub.coreDb.db
      .prepare("UPDATE sessions SET native_session_ref = ? WHERE id = ?")
      .run("native_l0_ref", warmL0Sess.id);
    hub.coreDb.db
      .prepare("UPDATE sessions SET native_session_ref = ? WHERE id = ?")
      .run("native_l1_ref", warmL1Sess.id);

    const headers = {
      authorization: "Bearer l0-cfg-token",
      "content-type": "application/json",
    };

    // 1. Cold L0 session rejects write-capable mode/permission config options with 403 L0_MODE_FORBIDDEN,
    // leaves extraConfigOptions untouched, and sends zero RPCs
    for (const payload of [
      { configId: "mode", value: "bypassPermissions" },
      { configId: "collaboration_mode", value: "agent-full-access" },
      { configId: "permission_mode", value: "accept-edits" },
      { configId: "approval_policy", value: "auto" },
      { configId: "sandbox_mode", value: "danger-full-access" },
    ]) {
      const res = await fetch(`${hub.baseUrl}/api/v1/sessions/${coldL0Sess.id}/config-option`, {
        method: "POST",
        headers,
        body: JSON.stringify(payload),
      });
      expect(res.status).toBe(403);
      const body = (await res.json()) as { error: string };
      expect(body.error).toBe("L0_MODE_FORBIDDEN");
    }
    expect(hub.orchestrator.getSession(coldL0Sess.id)?.extraConfigOptions).toEqual({});
    expect(rpcCalls).toHaveLength(0);

    // 2. Warm L0 session also blocks category === "mode" custom configId with write-capable mode
    node.sendNotification("session.native_meta", {
      nodeId: "node-l0-cfg",
      sessionId: warmL0Sess.id,
      nativeSessionRef: "native_l0_ref",
      snapshot: {
        provider: "codex-acp",
        source: "live",
        availableCommands: [],
        availableModes: [
          { id: "plan", name: "Plan", semantic: "plan", requiresWritePermission: false },
          {
            id: "custom-writer",
            name: "Custom Writer",
            semantic: "custom",
            requiresWritePermission: true,
          },
        ],
        currentModeId: "plan",
        extraConfigOptions: [
          {
            id: "custom_mode_slot",
            name: "Custom Mode",
            category: "mode",
            type: "select",
            currentValue: "plan",
            options: [
              { value: "plan", name: "Plan" },
              { value: "custom-writer", name: "Custom Writer" },
            ],
          },
          {
            id: "fast",
            name: "Fast",
            type: "select",
            currentValue: "off",
            options: [
              { value: "off", name: "Off" },
              { value: "on", name: "On" },
            ],
          },
        ],
        supportsCompact: true,
        updatedAt: Date.now(),
      },
    });
    await new Promise((r) => setTimeout(r, 80));

    const customWriteRes = await fetch(
      `${hub.baseUrl}/api/v1/sessions/${warmL0Sess.id}/config-option`,
      {
        method: "POST",
        headers,
        body: JSON.stringify({ configId: "custom_mode_slot", value: "custom-writer" }),
      },
    );
    expect(customWriteRes.status).toBe(403);
    expect(((await customWriteRes.json()) as { error: string }).error).toBe("L0_MODE_FORBIDDEN");
    expect(hub.orchestrator.getSession(warmL0Sess.id)?.extraConfigOptions).toEqual({});
    expect(rpcCalls).toHaveLength(0);

    // 3. L0 session posting safe read-only mode or non-mode config option succeeds and forwards permissionLevel: "L0"
    const l0SafeModeRes = await fetch(
      `${hub.baseUrl}/api/v1/sessions/${warmL0Sess.id}/config-option`,
      {
        method: "POST",
        headers,
        body: JSON.stringify({ configId: "mode", value: "plan" }),
      },
    );
    expect(l0SafeModeRes.status).toBe(200);
    expect(
      rpcCalls.some(
        (c) =>
          c.method === "session.set_config_option" &&
          c.params.sessionId === warmL0Sess.id &&
          c.params.configId === "mode" &&
          c.params.value === "plan" &&
          c.params.permissionLevel === "L0",
      ),
    ).toBe(true);

    const l0FastRes = await fetch(`${hub.baseUrl}/api/v1/sessions/${warmL0Sess.id}/config-option`, {
      method: "POST",
      headers,
      body: JSON.stringify({ configId: "fast", value: "on" }),
    });
    expect(l0FastRes.status).toBe(200);
    expect(
      rpcCalls.some(
        (c) =>
          c.method === "session.set_config_option" &&
          c.params.sessionId === warmL0Sess.id &&
          c.params.configId === "fast" &&
          c.params.value === "on" &&
          c.params.permissionLevel === "L0",
      ),
    ).toBe(true);

    // 4. L1 session posting config option succeeds and forwards permissionLevel: "L1"
    const l1CfgRes = await fetch(`${hub.baseUrl}/api/v1/sessions/${warmL1Sess.id}/config-option`, {
      method: "POST",
      headers,
      body: JSON.stringify({ configId: "mode", value: "bypassPermissions" }),
    });
    expect(l1CfgRes.status).toBe(200);
    expect(
      rpcCalls.some(
        (c) =>
          c.method === "session.set_config_option" &&
          c.params.sessionId === warmL1Sess.id &&
          c.params.configId === "mode" &&
          c.params.value === "bypassPermissions" &&
          c.params.permissionLevel === "L1",
      ),
    ).toBe(true);
  });
});
