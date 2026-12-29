import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { createRequire } from "node:module";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { afterEach, describe, expect, it } from "vitest";
import type { CanonicalTurnEvent } from "@nous/protocol";
import {
  AcpProviderAdapter,
  buildPiAcpLaunchConfig,
  computePoolKey,
  discoverInstalledAcpProviders,
  discoverPiModelsFromDir,
  resolveEffectiveSpawnArgs,
  stripCliBypassFlags,
} from "./index.js";

const require = createRequire(import.meta.url);
const __dirname = dirname(fileURLToPath(import.meta.url));
const MOCK_AGENT = join(__dirname, "..", "..", "..", "spikes", "src", "mock-acp-agent.ts");

const tempDirs: string[] = [];
function makeTempDir(prefix: string): string {
  const dir = mkdtempSync(join(tmpdir(), prefix));
  tempDirs.push(dir);
  return dir;
}

afterEach(() => {
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop()!;
    rmSync(dir, { recursive: true, force: true });
  }
});

describe("discoverPiModelsFromDir (pure-metadata, zero-secret invariant)", () => {
  it("parses models.json strictly into { id, label, contextWindowTokens? } and never leaks secrets or auth.json", () => {
    const piDir = makeTempDir("nous-pi-models-");
    writeFileSync(
      join(piDir, "auth.json"),
      JSON.stringify({
        "my-gateway": { type: "api_key", key: "sk-SUPER-SECRET-AUTH-JSON-KEY" },
      }),
      "utf-8",
    );
    writeFileSync(
      join(piDir, "models.json"),
      JSON.stringify({
        providers: {
          "my-gateway": {
            baseUrl: "https://internal-secret-gateway.example.invalid/v1",
            apiKey: "sk-MODELS-JSON-SECRET-KEY",
            headers: { "X-Secret-Header": "top-secret-header-val" },
            models: [
              {
                id: "gpt-4o-custom",
                name: "GPT-4o Custom",
                contextWindow: 128_000,
                cost: { input: 2.5, output: 10, cacheRead: 1.25, cacheWrite: 0 },
              },
              {
                id: "img-gen-1",
                name: "Image Model",
                type: "image",
              },
            ],
          },
          ollama: {
            baseUrl: "http://127.0.0.1:11434/v1",
            models: [{ id: "qwen2.5-coder:32b", contextWindow: 65_536 }],
          },
        },
      }),
      "utf-8",
    );

    const models = discoverPiModelsFromDir(piDir);
    expect(models).toEqual([
      {
        id: "my-gateway/gpt-4o-custom",
        label: "GPT-4o Custom (my-gateway)",
        contextWindowTokens: 128_000,
      },
      {
        id: "ollama/qwen2.5-coder:32b",
        label: "ollama/qwen2.5-coder:32b",
        contextWindowTokens: 65_536,
      },
    ]);

    const serialized = JSON.stringify(models);
    expect(serialized).not.toContain("sk-SUPER-SECRET-AUTH-JSON-KEY");
    expect(serialized).not.toContain("sk-MODELS-JSON-SECRET-KEY");
    expect(serialized).not.toContain("top-secret-header-val");
    expect(serialized).not.toContain("internal-secret-gateway.example.invalid");
    expect(serialized).not.toContain("11434");
  });

  it("fails safe to [] on missing or malformed models.json and propagates reasoning: false as supportsEffort: false", () => {
    const emptyDir = makeTempDir("nous-pi-empty-");
    expect(discoverPiModelsFromDir(emptyDir)).toEqual([]);
    expect(discoverPiModelsFromDir(join(emptyDir, "does-not-exist"))).toEqual([]);

    writeFileSync(join(emptyDir, "models.json"), "{ invalid json !!!", "utf-8");
    expect(discoverPiModelsFromDir(emptyDir)).toEqual([]);

    const reasoningDir = makeTempDir("nous-pi-reasoning-");
    writeFileSync(
      join(reasoningDir, "models.json"),
      JSON.stringify({
        providers: {
          "custom-llm": {
            models: [
              { id: "fast-chat", name: "Fast Chat", reasoning: false, contextWindow: 128_000 },
              { id: "deep-think", name: "Deep Think", reasoning: true, contextWindow: 200_000 },
            ],
          },
        },
      }),
      "utf-8",
    );
    const parsed = discoverPiModelsFromDir(reasoningDir);
    expect(parsed).toEqual([
      {
        id: "custom-llm/fast-chat",
        label: "Fast Chat (custom-llm)",
        contextWindowTokens: 128_000,
        supportsEffort: false,
        supportedEfforts: [],
      },
      {
        id: "custom-llm/deep-think",
        label: "Deep Think (custom-llm)",
        contextWindowTokens: 200_000,
        supportsEffort: true,
      },
    ]);
  });
});

describe("buildPiAcpLaunchConfig & discoverInstalledAcpProviders (pi-acp)", () => {
  it("isolates piAgentDir, defaults to deferred MCP exposure, and keeps --bypass-permissions strictly in cliBypassArgs", () => {
    const piDir = makeTempDir("nous-pi-launch-");
    const cfg = buildPiAcpLaunchConfig({
      executable: "/opt/bin/nous-pi-acp",
      piAgentDir: piDir,
      piMcpExposure: "codemode",
      piDirectMcpTools: ["nous_ask_decision", "nous_browser_request_takeover"],
      extraArgs: ["--bypass-permissions"],
    });

    expect(cfg.id).toBe("pi-acp");
    expect(cfg.extraEnv?.PI_SKIP_VERSION_CHECK).toBe("1");
    expect(cfg.extraEnv?.PI_CODING_AGENT_DIR).toBe(piDir);
    expect(cfg.sandboxAllowWriteDirs).toEqual([piDir]);
    expect(cfg.args).toContain("--agent-dir");
    expect(cfg.args).toContain(piDir);
    expect(cfg.args).toContain("--mcp-exposure");
    expect(cfg.args).toContain("codemode");
    expect(cfg.args).toContain("--mcp-direct-tools");
    expect(cfg.args).not.toContain("--bypass-permissions");
    expect(cfg.cliBypassArgs).toEqual(["--bypass-permissions"]);

    // Verify L0 NEVER receives --bypass-permissions even under bypass policy
    const l0Args = resolveEffectiveSpawnArgs(cfg, "L0", "bypass");
    expect(l0Args).not.toContain("--bypass-permissions");
    // Verify L1 + bypass receives --bypass-permissions when CLI bypass is NOT suppressed
    const l1BypassArgs = resolveEffectiveSpawnArgs(cfg, "L1", "bypass");
    expect(l1BypassArgs).toContain("--bypass-permissions");
    // Verify L1 + bypass with suppressCliBypass: true strips --bypass-permissions and isolates poolKey
    const l1SuppressedArgs = resolveEffectiveSpawnArgs(cfg, "L1", "bypass", undefined, {
      suppressCliBypass: true,
    });
    expect(l1SuppressedArgs).not.toContain("--bypass-permissions");
    const poolWithBypass = computePoolKey("pi-acp", piDir, null, "L1", "bypass", undefined, false);
    const poolSuppressed = computePoolKey("pi-acp", piDir, null, "L1", "bypass", undefined, true);
    expect(poolSuppressed).not.toBe(poolWithBypass);
    // Verify L1 + auto_l1 NEVER receives --bypass-permissions
    const l1AutoArgs = resolveEffectiveSpawnArgs(cfg, "L1", "auto_l1");
    expect(l1AutoArgs).not.toContain("--bypass-permissions");

    const stripped = stripCliBypassFlags(["--agent-dir", piDir, "--bypass-permissions"]);
    expect(stripped.cleanArgs).toEqual(["--agent-dir", piDir]);
    expect(stripped.extractedBypassArgs).toEqual(["--bypass-permissions"]);
  });

  it("discovers nous-pi-acp cleanly via discoverInstalledAcpProviders", () => {
    const piDir = makeTempDir("nous-pi-discover-");
    const providers = discoverInstalledAcpProviders({
      piAgentDir: piDir,
      lookupExecutable: (name) => (name === "nous-pi-acp" ? "/usr/local/bin/nous-pi-acp" : null),
    });
    expect(providers.map((p) => p.id)).toEqual(["pi-acp"]);
    expect(providers[0]?.extraEnv?.PI_CODING_AGENT_DIR).toBe(piDir);
    expect(providers[0]?.cliBypassArgs).toEqual(["--bypass-permissions"]);
  });

  it("preserves profile-isolated piAgentDir when a custom profile.json pi-acp override omits piAgentDir", () => {
    const profilePiDir = makeTempDir("nous-pi-profile-override-");
    const providers = discoverInstalledAcpProviders({
      piAgentDir: profilePiDir,
      lookupExecutable: (name) => (name === "nous-pi-acp" ? "/usr/local/bin/nous-pi-acp" : null),
      customProviders: [
        {
          id: "pi-acp",
          command: "/usr/local/bin/nous-pi-acp",
          args: [],
          allowlistEnvKeys: ["CUSTOM_GATEWAY_KEY"],
          extraEnv: {},
          piMcpExposure: "codemode",
        },
      ],
    });
    expect(providers).toHaveLength(1);
    const pi = providers[0]!;
    expect(pi.id).toBe("pi-acp");
    expect(pi.args).toContain("--agent-dir");
    expect(pi.args).toContain(profilePiDir);
    expect(pi.args).toContain("--mcp-exposure");
    expect(pi.args).toContain("codemode");
    expect(pi.extraEnv?.PI_CODING_AGENT_DIR).toBe(profilePiDir);
    expect(pi.extraEnv?.PI_SKIP_VERSION_CHECK).toBe("1");
    expect(pi.sandboxAllowWriteDirs).toContain(profilePiDir);
    expect(pi.cliBypassArgs).toEqual(["--bypass-permissions"]);
  });

  it("gives explicit piAgentDir strict precedence over conflicting --agent-dir flags and PI_CODING_AGENT_DIR", () => {
    const dirA = resolve(join(tmpdir(), "nous-pi-explicit-a"));
    const dirB = resolve(join(tmpdir(), "nous-pi-conflicting-b"));
    const dirC = resolve(join(tmpdir(), "nous-pi-conflicting-c"));
    const fakeBin = join(tmpdir(), "nous-pi-acp");

    const providers = discoverInstalledAcpProviders({
      lookupExecutable: () => null,
      customProviders: [
        {
          id: "pi-acp",
          command: fakeBin,
          args: ["--agent-dir", dirB, `--agent-dir=${dirC}`, "--mcp-exposure", "direct"],
          extraEnv: { PI_CODING_AGENT_DIR: dirB, CUSTOM_KEEP: "yes" },
          piAgentDir: dirA,
        },
      ],
    });
    expect(providers).toHaveLength(1);
    const pi = providers[0]!;
    const args = pi.args ?? [];
    const agentDirFlagCount = args.filter((a) => a === "--agent-dir" || a.startsWith("--agent-dir=")).length;
    expect(agentDirFlagCount).toBe(1);
    expect(args).toContain("--agent-dir");
    expect(args).toContain(dirA);
    expect(args).not.toContain(dirB);
    expect(args).not.toContain(dirC);
    expect(args).not.toContain(`--agent-dir=${dirC}`);
    expect(args).toContain("--mcp-exposure");
    expect(args).toContain("direct");
    expect(pi.extraEnv?.PI_CODING_AGENT_DIR).toBe(dirA);
    expect(pi.extraEnv?.CUSTOM_KEEP).toBe("yes");
    expect(pi.sandboxAllowWriteDirs).toContain(dirA);
  });
});

describe("AcpProviderAdapter steering protocol negotiation (_session/steering Request vs session/steer Notification)", () => {
  const tsxCli = require.resolve("tsx/cli");

  it("uses _session/steering JSON-RPC Request when agent advertises _meta.steering.supported", async () => {
    const adapter = new AcpProviderAdapter({
      id: "mock-steer-request",
      command: process.execPath,
      args: [tsxCli, MOCK_AGENT],
      extraEnv: { MOCK_STEER_MODE: "request" },
      idleTimeoutMs: 30_000,
    });
    try {
      const events: CanonicalTurnEvent[] = [];
      let steerResult: { delivered: boolean; mode: string } | undefined;
      let sent = false;
      const res = await adapter.runTurn({
        runId: "run-steer-req-ok",
        cwd: process.cwd(),
        prompt: "[STEER_TEST]",
        onEvent: (e) => {
          events.push(e);
          if (e.type === "text_delta" && !sent) {
            sent = true;
            void adapter.steer("run-steer-req-ok", "REQ_STEER_PAYLOAD").then((r) => {
              steerResult = r;
            });
          }
        },
      });
      expect(steerResult).toEqual({ delivered: true, mode: "native_steer" });
      expect(res.finalText).toContain("STEER_APPLIED:REQ_STEER_PAYLOAD");
      expect(events.some((e) => e.type === "steer_consumed" && e.mode === "native_steer")).toBe(true);
    } finally {
      await adapter.dispose();
    }
  }, 20_000);

  it("surfaces delivered:false and never emits steer_consumed when _session/steering rejects or returns accepted:false", async () => {
    for (const mode of ["reject", "reject_error"] as const) {
      const adapter = new AcpProviderAdapter({
        id: `mock-steer-${mode}`,
        command: process.execPath,
        args: [tsxCli, MOCK_AGENT],
        extraEnv: { MOCK_STEER_MODE: mode },
        idleTimeoutMs: 30_000,
      });
      try {
        const events: CanonicalTurnEvent[] = [];
        let steerResult: { delivered: boolean; mode: string } | undefined;
        let sent = false;
        await adapter.runTurn({
          runId: `run-steer-${mode}`,
          cwd: process.cwd(),
          prompt: "[STEER_TEST]",
          onEvent: (e) => {
            events.push(e);
            if (e.type === "text_delta" && !sent) {
              sent = true;
              void adapter.steer(`run-steer-${mode}`, "SHOULD_FAIL").then((r) => {
                steerResult = r;
              });
            }
          },
        });
        expect(steerResult).toEqual({ delivered: false, mode: "native_steer" });
        expect(events.some((e) => e.type === "steer_consumed")).toBe(false);
      } finally {
        await adapter.dispose();
      }
    }
  }, 25_000);

  it("uses session/steer Notification when agent advertises sessionCapabilities.steer", async () => {
    const adapter = new AcpProviderAdapter({
      id: "mock-steer-notif",
      command: process.execPath,
      args: [tsxCli, MOCK_AGENT],
      extraEnv: { MOCK_STEER_MODE: "notification" },
      idleTimeoutMs: 30_000,
    });
    try {
      const events: CanonicalTurnEvent[] = [];
      let steerResult: { delivered: boolean; mode: string } | undefined;
      let sent = false;
      const res = await adapter.runTurn({
        runId: "run-steer-notif-ok",
        cwd: process.cwd(),
        prompt: "[STEER_TEST]",
        onEvent: (e) => {
          events.push(e);
          if (e.type === "text_delta" && !sent) {
            sent = true;
            void adapter.steer("run-steer-notif-ok", "NOTIF_STEER_PAYLOAD").then((r) => {
              steerResult = r;
            });
          }
        },
      });
      expect(steerResult).toEqual({ delivered: true, mode: "native_steer" });
      expect(res.finalText).toContain("STEER_APPLIED:NOTIF_STEER_PAYLOAD");
      expect(events.some((e) => e.type === "steer_consumed" && e.mode === "native_steer")).toBe(true);
    } finally {
      await adapter.dispose();
    }
  }, 20_000);
});
