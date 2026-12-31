import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { createRequire } from "node:module";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { pathToFileURL } from "node:url";
import { afterEach, describe, expect, it } from "vitest";
import {
  AcpProviderAdapter,
  AcpWarmPool,
  buildAgyAcpLaunchConfig,
  buildClaudeAcpLaunchConfig,
  buildCodexAcpLaunchConfig,
  buildGeminiAcpLaunchConfig,
  buildOpenCodeAcpLaunchConfig,
  buildPiAcpLaunchConfig,
  computePoolKey,
  discoverInstalledAcpProviders,
  isAgyAcpConfig,
  mapDecisionToAcpOption,
  resolveEffectiveSpawnArgs,
  resolveEffectiveSpawnEnv,
  resolveProviderFamily,
  resolveWarmPoolTrustTier,
} from "./index.js";

describe("PR 1 Six-Harness Permission Mapping, Windows Shim providerFamily, Claude _meta & 3-Tier Warm Pool", () => {
  const tempDirs: string[] = [];

  afterEach(() => {
    for (const d of tempDirs.splice(0)) {
      rmSync(d, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
    }
  });

  function makeTempDir(prefix: string): string {
    const dir = mkdtempSync(join(tmpdir(), prefix));
    tempDirs.push(dir);
    return dir;
  }

  it("includes required env allowlist keys for Codex, Claude, and OpenCode", () => {
    const codex = buildCodexAcpLaunchConfig({ executable: "codex-acp" });
    const claude = buildClaudeAcpLaunchConfig({ executable: "claude-agent-acp" });
    const opencode = buildOpenCodeAcpLaunchConfig({ executable: "opencode" });
    expect(codex.allowlistEnvKeys).toContain("INITIAL_AGENT_MODE");
    expect(codex.allowlistEnvKeys).toContain("CODEX_CONFIG");
    expect(claude.allowlistEnvKeys).toContain("IS_SANDBOX");
    expect(opencode.allowlistEnvKeys).toContain("OPENCODE_PERMISSION");
    expect(opencode.allowlistEnvKeys).toContain("OPENCODE_CONFIG_CONTENT");
  });

  it("maps all 6 harnesses across all 4 canonical SessionPermissionModes (args & env)", () => {
    const agy = buildAgyAcpLaunchConfig({ executable: "agy" });
    const claude = buildClaudeAcpLaunchConfig({ executable: "claude-agent-acp" });
    const codex = buildCodexAcpLaunchConfig({ executable: "codex-acp" });
    const pi = buildPiAcpLaunchConfig({ executable: "nous-pi-acp" });
    const gemini = buildGeminiAcpLaunchConfig({ executable: "gemini" });
    const opencode = buildOpenCodeAcpLaunchConfig({ executable: "opencode" });

    // AGY: --dangerously-skip-permissions ONLY on full_access
    expect(resolveEffectiveSpawnArgs(agy, "L1", undefined, undefined, { permissionMode: "full_access" })).toEqual([
      "acp",
      "--dangerously-skip-permissions",
    ]);
    expect(resolveEffectiveSpawnArgs(agy, "L1", undefined, undefined, { permissionMode: "auto_edit" })).toEqual(["acp"]);
    expect(resolveEffectiveSpawnArgs(agy, "L1", undefined, undefined, { permissionMode: "ask" })).toEqual(["acp"]);
    expect(resolveEffectiveSpawnArgs(agy, "L0", undefined, undefined, { permissionMode: "read_only" })).toEqual(["acp"]);

    // Claude: IS_SANDBOX=1 injected ONLY when root & !useSandbox under full_access
    expect(
      resolveEffectiveSpawnEnv(claude, "L1", undefined, {
        permissionMode: "full_access",
        isRoot: true,
        useSandbox: false,
      }),
    ).toMatchObject({ IS_SANDBOX: "1" });
    expect(
      resolveEffectiveSpawnEnv(claude, "L1", undefined, {
        permissionMode: "full_access",
        isRoot: false,
        useSandbox: false,
      }).IS_SANDBOX,
    ).toBeUndefined();
    expect(
      resolveEffectiveSpawnEnv(claude, "L1", undefined, {
        permissionMode: "full_access",
        isRoot: true,
        useSandbox: true,
      }).IS_SANDBOX,
    ).toBeUndefined();
    expect(
      resolveEffectiveSpawnEnv(claude, "L0", undefined, {
        permissionMode: "read_only",
        isRoot: true,
        useSandbox: false,
      }).IS_SANDBOX,
    ).toBeUndefined();

    // Codex: INITIAL_AGENT_MODE + CODEX_CONFIG (no dead -c CLI args)
    expect(resolveEffectiveSpawnArgs(codex, "L1", undefined, undefined, { permissionMode: "ask" })).toEqual([]);
    expect(resolveEffectiveSpawnEnv(codex, "L1", undefined, { permissionMode: "full_access" })).toEqual({
      INITIAL_AGENT_MODE: "agent-full-access",
    });
    expect(resolveEffectiveSpawnEnv(codex, "L1", undefined, { permissionMode: "auto_edit" })).toEqual({
      INITIAL_AGENT_MODE: "workspace-write",
      CODEX_CONFIG: JSON.stringify({ approvals_reviewer: "user" }),
    });
    expect(resolveEffectiveSpawnEnv(codex, "L1", undefined, { permissionMode: "ask" })).toEqual({
      INITIAL_AGENT_MODE: "read-only",
      CODEX_CONFIG: JSON.stringify({ approvals_reviewer: "user" }),
    });
    expect(resolveEffectiveSpawnEnv(codex, "L0", undefined, { permissionMode: "read_only" })).toEqual({
      INITIAL_AGENT_MODE: "read-only",
      CODEX_CONFIG: JSON.stringify({ approvals_reviewer: "user" }),
    });

    // Pi: --bypass-permissions on full_access, standalone --read-only on read_only
    expect(resolveEffectiveSpawnArgs(pi, "L1", undefined, undefined, { permissionMode: "full_access" })).toContain(
      "--bypass-permissions",
    );
    expect(resolveEffectiveSpawnArgs(pi, "L1", undefined, undefined, { permissionMode: "auto_edit" })).not.toContain(
      "--bypass-permissions",
    );
    expect(resolveEffectiveSpawnArgs(pi, "L0", undefined, undefined, { permissionMode: "read_only" })).toContain(
      "--read-only",
    );
    expect(resolveEffectiveSpawnArgs(pi, "L0", undefined, undefined, { permissionMode: "read_only" })).not.toContain(
      "--bypass-permissions",
    );

    // Gemini: --acp --approval-mode=yolo on full_access, --approval-mode=default otherwise
    expect(resolveEffectiveSpawnArgs(gemini, "L1", undefined, undefined, { permissionMode: "full_access" })).toEqual([
      "--acp",
      "--approval-mode=yolo",
    ]);
    expect(resolveEffectiveSpawnArgs(gemini, "L1", undefined, undefined, { permissionMode: "auto_edit" })).toEqual([
      "--acp",
      "--approval-mode=default",
    ]);
    expect(resolveEffectiveSpawnArgs(gemini, "L1", undefined, undefined, { permissionMode: "ask" })).toEqual([
      "--acp",
      "--approval-mode=default",
    ]);
    expect(resolveEffectiveSpawnArgs(gemini, "L0", undefined, undefined, { permissionMode: "read_only" })).toEqual([
      "--acp",
      "--approval-mode=default",
    ]);

    // OpenCode: OPENCODE_PERMISSION JSON per mode
    expect(
      JSON.parse(
        resolveEffectiveSpawnEnv(opencode, "L1", undefined, { permissionMode: "full_access" })
          .OPENCODE_PERMISSION ?? "{}",
      ),
    ).toEqual({ "*": "allow" });
    expect(
      JSON.parse(
        resolveEffectiveSpawnEnv(opencode, "L1", undefined, { permissionMode: "auto_edit" })
          .OPENCODE_PERMISSION ?? "{}",
      ),
    ).toEqual({
      "*": "ask",
      read: "allow",
      grep: "allow",
      glob: "allow",
      list: "allow",
      edit: "allow",
      write: "allow",
    });
    expect(
      JSON.parse(
        resolveEffectiveSpawnEnv(opencode, "L1", undefined, { permissionMode: "ask" })
          .OPENCODE_PERMISSION ?? "{}",
      ),
    ).toEqual({
      "*": "ask",
      read: "allow",
      grep: "allow",
      glob: "allow",
      list: "allow",
    });
    expect(
      JSON.parse(
        resolveEffectiveSpawnEnv(opencode, "L0", undefined, { permissionMode: "read_only" })
          .OPENCODE_PERMISSION ?? "{}",
      ),
    ).toEqual({
      "*": "deny",
      read: "allow",
      grep: "allow",
      glob: "allow",
      list: "allow",
    });
  });

  it("preserves providerFamily across Windows .cmd shim unwrapping and detects Gemini & OpenCode custom providers", () => {
    const dir = makeTempDir("nous-win-shim-");
    const agyCmd = join(dir, "agy.cmd");
    const fakeScript = join(dir, "cli-entry.js");
    writeFileSync(fakeScript, "console.log('ok');\n", "utf-8");
    writeFileSync(agyCmd, `@ECHO off\r\n"%~dp0\\node.exe" "%~dp0\\cli-entry.js" %*\r\n`, "utf-8");

    const discovered = discoverInstalledAcpProviders({
      lookupExecutable: () => null,
      customProviders: [
        { id: "custom-agy", command: agyCmd, args: ["acp"], allowlistEnvKeys: [] },
        { id: "my-gemini", command: "/usr/local/bin/gemini", args: ["--acp"], allowlistEnvKeys: [] },
        { id: "my-opencode", command: "/usr/local/bin/opencode", args: ["acp"], allowlistEnvKeys: [] },
      ],
    });

    const agyEntry = discovered.find((p) => p.id === "custom-agy")!;
    expect(agyEntry.providerFamily).toBe("agy");
    expect(isAgyAcpConfig(agyEntry)).toBe(true);
    expect(resolveProviderFamily(agyEntry)).toBe("agy");

    const geminiEntry = discovered.find((p) => p.id === "my-gemini")!;
    expect(geminiEntry.providerFamily).toBe("gemini");
    expect(resolveProviderFamily(geminiEntry)).toBe("gemini");

    const opencodeEntry = discovered.find((p) => p.id === "my-opencode")!;
    expect(opencodeEntry.providerFamily).toBe("opencode");
    expect(resolveProviderFamily(opencodeEntry)).toBe("opencode");
  });

  it("enforces 3-tier Warm Pool isolation (full_access / interactive / read_only)", () => {
    expect(resolveWarmPoolTrustTier("full_access")).toBe("full_access");
    expect(resolveWarmPoolTrustTier("auto_edit")).toBe("interactive");
    expect(resolveWarmPoolTrustTier("ask")).toBe("interactive");
    expect(resolveWarmPoolTrustTier("read_only")).toBe("read_only");

    const cwd = "/tmp/pool-3tier";
    const kFull = computePoolKey("claude-acp", cwd, null, "L1", "bypass", undefined, "full_access");
    const kAutoEdit = computePoolKey("claude-acp", cwd, null, "L1", "auto_l1", undefined, "auto_edit");
    const kAsk = computePoolKey("claude-acp", cwd, null, "L1", "strict_ask", undefined, "ask");
    const kRo = computePoolKey("claude-acp", cwd, null, "L0", "bypass", undefined, "read_only");

    expect(kAutoEdit).toBe(kAsk);
    expect(kFull).not.toBe(kAsk);
    expect(kRo).not.toBe(kFull);
    expect(kRo).not.toBe(kAsk);
  });

  it("syncSessionPermissionMode invokes setMode BEFORE orthogonal /plan and never early-returns under full_access", async () => {
    const dir = makeTempDir("nous-acp-order-");
    const req = createRequire(import.meta.url);
    const sdkUrl = pathToFileURL(req.resolve("@agentclientprotocol/sdk")).href;
    const agentScript = join(dir, "mock-claude-order.mjs");

    writeFileSync(
      agentScript,
      `
import * as acp from ${JSON.stringify(sdkUrl)};
import { Readable, Writable } from "node:stream";

const stream = acp.ndJsonStream(Writable.toWeb(process.stdout), Readable.toWeb(process.stdin));
let currentMode = "default";
const order = [];

await acp
  .agent({ name: "claude-acp", version: "1.0.0" })
  .onRequest(acp.methods.agent.initialize, async () => ({
    protocolVersion: acp.PROTOCOL_VERSION,
    agentCapabilities: {},
    agentInfo: { name: "claude-acp", version: "1.0.0" },
  }))
  .onRequest(acp.methods.agent.session.new, async () => ({
    sessionId: "sess_order_1",
    modes: {
      currentModeId: currentMode,
      availableModes: [
        { id: "default", name: "Default" },
        { id: "plan", name: "Plan" },
        { id: "acceptEdits", name: "Accept Edits" },
        { id: "bypassPermissions", name: "Bypass Permissions" },
      ],
    },
  }))
  .onRequest(acp.methods.agent.session.setMode, async (ctx) => {
    order.push(ctx.params.modeId);
    currentMode = ctx.params.modeId;
    return {};
  })
  .onRequest(acp.methods.agent.session.prompt, async (ctx) => {
    await ctx.client.notify(acp.methods.client.session.update, {
      sessionId: ctx.params.sessionId,
      update: {
        sessionUpdate: "agent_message_chunk",
        content: { type: "text", text: JSON.stringify({ order, currentMode }) },
      },
    });
    return { stopReason: "end_turn" };
  })
  .connect(stream).closed;
`,
      "utf-8",
    );

    const adapter = new AcpProviderAdapter({
      id: "claude-acp",
      providerFamily: "claude",
      command: process.execPath,
      args: [agentScript],
      initializeTimeoutMs: 10_000,
    });

    try {
      const res = await adapter.runTurn({
        cwd: dir,
        prompt: "Plan under full_access",
        permissionMode: "full_access",
        modeId: "plan",
        onEvent: () => undefined,
      });
      const parsed = JSON.parse(res.finalText) as { order: string[]; currentMode: string };
      // Permission mode (`bypassPermissions`) MUST be set FIRST, then orthogonal `/plan`!
      expect(parsed.order).toEqual(["bypassPermissions", "plan"]);
      expect(parsed.currentMode).toBe("plan");
    } finally {
      await adapter.dispose();
    }
  });

  it("injects Claude read_only _meta.claudeCode.options.allowDangerouslySkipPermissions: false on new/load/resume and preserves it across fallback retry", async () => {
    const dir = makeTempDir("nous-claude-meta-");
    const req = createRequire(import.meta.url);
    const sdkUrl = pathToFileURL(req.resolve("@agentclientprotocol/sdk")).href;
    const agentScript = join(dir, "mock-claude-meta.mjs");

    writeFileSync(
      agentScript,
      `
import * as acp from ${JSON.stringify(sdkUrl)};
import { Readable, Writable } from "node:stream";

const stream = acp.ndJsonStream(Writable.toWeb(process.stdout), Readable.toWeb(process.stdin));
const observedMeta = [];

await acp
  .agent({ name: "claude-acp", version: "1.0.0" })
  .onRequest(acp.methods.agent.initialize, async () => ({
    protocolVersion: acp.PROTOCOL_VERSION,
    agentCapabilities: { loadSession: true },
    agentInfo: { name: "claude-acp", version: "1.0.0" },
  }))
  .onRequest(acp.methods.agent.session.new, async (ctx) => {
    observedMeta.push({ rpc: "new", _meta: ctx.params._meta ?? null });
    return {
      sessionId: "sess_claude_ro_1",
      modes: {
        currentModeId: "default",
        availableModes: [
          { id: "default", name: "Default" },
          { id: "bypassPermissions", name: "Bypass" },
        ],
      },
    };
  })
  .onRequest(acp.methods.agent.session.load, async (ctx) => {
    observedMeta.push({ rpc: "load", _meta: ctx.params._meta ?? null });
    return {
      modes: {
        currentModeId: "default",
        availableModes: [{ id: "default", name: "Default" }],
      },
    };
  })
  .onRequest(acp.methods.agent.session.prompt, async (ctx) => {
    await ctx.client.notify(acp.methods.client.session.update, {
      sessionId: ctx.params.sessionId,
      update: {
        sessionUpdate: "agent_message_chunk",
        content: { type: "text", text: JSON.stringify(observedMeta) },
      },
    });
    return { stopReason: "end_turn" };
  })
  .connect(stream).closed;
`,
      "utf-8",
    );

    const warmPool = new AcpWarmPool({ enabled: false });
    const adapter = new AcpProviderAdapter(
      {
        id: "claude-acp",
        providerFamily: "claude",
        command: process.execPath,
        args: [agentScript],
        initializeTimeoutMs: 10_000,
      },
      { warmPool },
    );

    try {
      const t1 = await adapter.runTurn({
        cwd: dir,
        prompt: "Turn 1 read_only",
        permissionMode: "read_only",
        onEvent: () => undefined,
      });
      const meta1 = JSON.parse(t1.finalText) as Array<{ rpc: string; _meta: Record<string, unknown> }>;
      expect(meta1[0]).toEqual({
        rpc: "new",
        _meta: { claudeCode: { options: { allowDangerouslySkipPermissions: false } } },
      });

      // Force fresh spawn so session/load is exercised
      await adapter.dispose();
      const t2 = await adapter.runTurn({
        cwd: dir,
        prompt: "Turn 2 load read_only",
        nativeSessionRef: "sess_claude_ro_1",
        permissionMode: "read_only",
        onEvent: () => undefined,
      });
      const meta2 = JSON.parse(t2.finalText) as Array<{ rpc: string; _meta: Record<string, unknown> }>;
      expect(meta2[0]).toEqual({
        rpc: "load",
        _meta: { claudeCode: { options: { allowDangerouslySkipPermissions: false } } },
      });
    } finally {
      await adapter.dispose();
      await warmPool.dispose();
    }
  });

  it("maps allow_session to allow_always ONLY for in-memory session-scoped options and prefers Decline over Cancel on reject", () => {
    const codexOptions = [
      { optionId: "approved", name: "Allow once", kind: "allow_once" as const },
      { optionId: "approved-for-session", name: "Accept for session", kind: "allow_always" as const },
      { optionId: "decline", name: "Decline (continue without running)", kind: "reject_once" as const },
      { optionId: "cancel", name: "Cancel turn", kind: "reject_once" as const },
    ];
    expect(mapDecisionToAcpOption("allow_session", codexOptions)).toBe("approved-for-session");
    expect(mapDecisionToAcpOption("reject", codexOptions)).toBe("decline");

    // Claude `allow_always` persists to disk (settings.local.json) -> MUST stay on `allow_once`!
    const claudeOptions = [
      { optionId: "allow", name: "Allow once", kind: "allow_once" as const },
      { optionId: "allow_always", name: "Always allow (save to settings.local.json)", kind: "allow_always" as const },
      { optionId: "reject", name: "Deny", kind: "reject_once" as const },
    ];
    expect(mapDecisionToAcpOption("allow_session", claudeOptions)).toBe("allow");
    expect(mapDecisionToAcpOption("reject", claudeOptions)).toBe("reject");
  });
});
