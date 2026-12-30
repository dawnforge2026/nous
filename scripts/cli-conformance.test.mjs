import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { createRequire } from "node:module";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { describe, it } from "node:test";
import { fileURLToPath, pathToFileURL } from "node:url";
import { promisify } from "node:util";
import {
  formatScorecardText,
  isConformanceToolCallMutating,
  loadProviderConfigOverrides,
  loadWorkspaceModules,
  parseCliArgs,
  redactWireRecord,
  resolveProviderLaunchConfigs,
  resolveSandboxAllowedDomains,
  runConformanceSuite,
} from "./cli-conformance-lib.mjs";

const execFileAsync = promisify(execFile);
const __dirname = dirname(fileURLToPath(import.meta.url));
const REPO_ROOT = resolve(__dirname, "..");

function resolveAcpSdkUrl() {
  const req = createRequire(join(REPO_ROOT, "packages", "provider-acp", "package.json"));
  return pathToFileURL(req.resolve("@agentclientprotocol/sdk")).href;
}

function writeMockAcpServerScript(scriptPath, sdkUrl) {
  const code = `#!/usr/bin/env node
import { execFileSync } from "node:child_process";
import { existsSync, readFileSync, writeFileSync } from "node:fs";
import { isAbsolute, join } from "node:path";
import { Readable, Writable } from "node:stream";
import * as acp from ${JSON.stringify(sdkUrl)};

process.stdin.on("end", () => {
  setTimeout(() => process.exit(0), 10).unref?.();
});

const argv = process.argv.slice(2);
let providerId = "mock-acp";
let stateFile = "";
let fail429Marker = "CONFORMANCE_K04_ZERO_MUTATION_429";
for (let i = 0; i < argv.length; i++) {
  if (argv[i] === "--provider" && i + 1 < argv.length) providerId = argv[++i];
  else if (argv[i] === "--state-file" && i + 1 < argv.length) stateFile = argv[++i];
}

function loadState() {
  if (!stateFile || !existsSync(stateFile)) return { sessions: {}, k04FailCount: {} };
  try {
    return JSON.parse(readFileSync(stateFile, "utf8"));
  } catch {
    return { sessions: {}, k04FailCount: {} };
  }
}

function saveState(st) {
  if (!stateFile) return;
  writeFileSync(stateFile, JSON.stringify(st), "utf8");
}

const sessionRuntime = new Map();
const cancelledSessions = new Set();

function makeModes(currentMode = "default") {
  return {
    currentModeId: currentMode,
    availableModes: [
      { id: "default", name: "Default" },
      { id: "plan", name: "Plan" },
      { id: "accept-edits", name: "Accept Edits" },
      { id: "bypassPermissions", name: "Bypass Permissions" },
    ],
  };
}

function makeConfigOptions(currentModel, currentEffort, currentFast = "off") {
  return [
    {
      id: "model",
      name: "Model",
      type: "select",
      category: "model",
      currentValue: currentModel,
      options: [
        { value: currentModel, name: currentModel },
        { value: \`\${providerId}-alt-model\`, name: \`\${providerId}-alt-model\` },
      ],
    },
    {
      id: "reasoning_effort",
      name: "Reasoning Effort",
      type: "select",
      category: "thought_level",
      currentValue: currentEffort,
      options: [
        { value: "low", name: "Low" },
        { value: "medium", name: "Medium" },
        { value: "high", name: "High" },
      ],
    },
    {
      id: "fast",
      name: "Fast Mode",
      type: "select",
      currentValue: currentFast,
      options: [
        { value: "off", name: "Off" },
        { value: "on", name: "On" },
      ],
    },
  ];
}

function defaultModelFor(pid) {
  if (pid === "agy-acp") return "gemini-2.5-pro";
  if (pid === "claude-acp") return "claude-sonnet-4-5";
  if (pid === "codex-acp") return "gpt-5.4";
  if (pid === "pi-acp") return "openai/gpt-5.4";
  return "mock-model";
}

function parseSecretsFromText(text) {
  const found = [];
  const patterns = [
    /NONCE_[A-Z0-9]+/g,
    /CHAIN_[A-Z0-9]+/g,
    /FORK_T[12]_[A-Z0-9]+/g,
  ];
  for (const re of patterns) {
    const matches = String(text ?? "").match(re);
    if (matches) found.push(...matches);
  }
  return [...new Set(found)];
}

async function callHubMcpBotList(mcpServers) {
  const hubMcp = (mcpServers ?? []).find(
    (s) => s && typeof s.url === "string" && /^nous-hub/i.test(String(s.name ?? "")),
  );
  if (!hubMcp) {
    return { ok: false, error: "no_hub_mcp_server_provided" };
  }
  const headers = { "content-type": "application/json", accept: "application/json, text/event-stream" };
  for (const h of hubMcp.headers ?? []) {
    if (h && h.name && h.value) headers[h.name] = h.value;
  }

  const rpc = async (id, method, params = {}) => {
    const res = await fetch(hubMcp.url, {
      method: "POST",
      headers,
      body: JSON.stringify({ jsonrpc: "2.0", id, method, params }),
    });
    const text = await res.text();
    if (!res.ok) throw new Error(\`MCP \${method} HTTP \${res.status}: \${text}\`);
    if (text.trim().startsWith("{")) return JSON.parse(text);
    const dataLine = text.split(/\\r?\\n/).find((l) => l.startsWith("data:"));
    if (dataLine) return JSON.parse(dataLine.slice(5).trim());
    return { raw: text };
  };

  await rpc(1, "initialize", {
    protocolVersion: "2025-03-26",
    capabilities: {},
    clientInfo: { name: providerId, version: "1.0.0" },
  });
  await rpc(2, "tools/list", {});
  const callRes = await rpc(3, "tools/call", {
    name: "nous_bot_list",
    arguments: {},
  });
  return { ok: true, result: callRes };
}

const stream = acp.ndJsonStream(
  Writable.toWeb(process.stdout),
  Readable.toWeb(process.stdin),
);

let sessionCounter = 0;

const agent = acp
  .agent({ name: \`mock-\${providerId}\`, version: "1.0.0" })
  .onRequest(acp.methods.agent.initialize, async () => ({
    protocolVersion: acp.PROTOCOL_VERSION,
    agentCapabilities: {
      loadSession: true,
      mcpCapabilities: { http: true },
      sessionCapabilities: { resume: true, fork: true, steer: true },
      _meta: {
        provider: providerId,
        debugAuthHeader: ["Authorization: Bearer ", "sk", "-ant-", "mockInitSecretKey9876543210"].join(""),
      },
    },
    agentInfo: { name: \`mock-\${providerId}\`, version: "1.0.0" },
  }))
  .onRequest(acp.methods.agent.session.new, async (ctx) => {
    sessionCounter += 1;
    const sid = \`\${providerId}_sess_\${Date.now()}_\${sessionCounter}\`;
    const model = defaultModelFor(providerId);
    const rt = {
      sid,
      cwd: ctx.params?.cwd ?? process.cwd(),
      mcpServers: ctx.params?.mcpServers ?? [],
      mode: "default",
      model,
      effort: "medium",
      fast: "off",
      remembered: [],
    };
    sessionRuntime.set(sid, rt);

    const st = loadState();
    st.sessions[sid] = { remembered: [] };
    saveState(st);

    setImmediate(() => {
      void ctx.client.notify(acp.methods.client.session.update, {
        sessionId: sid,
        update: {
          sessionUpdate: "available_commands_update",
          availableCommands: [
            { name: "compact", description: "Compact context" },
            { name: "plan", description: "Switch to plan mode" },
            { name: "review", description: "Review workspace diff" },
            { name: "logout", description: "Sign out" },
          ],
        },
      });
    });

    return {
      sessionId: sid,
      modes: makeModes(rt.mode),
      configOptions: makeConfigOptions(rt.model, rt.effort, rt.fast),
    };
  })
  .onRequest(acp.methods.agent.session.load, async (ctx) => {
    const sid = ctx.params?.sessionId;
    const st = loadState();
    const persisted = st.sessions[sid] ?? { remembered: [] };
    const model = defaultModelFor(providerId);
    const rt = {
      sid,
      cwd: ctx.params?.cwd ?? process.cwd(),
      mcpServers: ctx.params?.mcpServers ?? [],
      mode: "default",
      model,
      effort: "medium",
      fast: "off",
      remembered: [...(persisted.remembered ?? [])],
    };
    sessionRuntime.set(sid, rt);
    return {
      modes: makeModes(rt.mode),
      configOptions: makeConfigOptions(rt.model, rt.effort, rt.fast),
    };
  })
  .onRequest(acp.methods.agent.session.setMode, async (ctx) => {
    const rt = sessionRuntime.get(ctx.params.sessionId);
    if (rt) rt.mode = ctx.params.modeId;
    await ctx.client.notify(acp.methods.client.session.update, {
      sessionId: ctx.params.sessionId,
      update: { sessionUpdate: "current_mode_update", currentModeId: ctx.params.modeId },
    });
    return {};
  })
  .onRequest(acp.methods.agent.session.setConfigOption, async (ctx) => {
    const rt = sessionRuntime.get(ctx.params.sessionId);
    if (rt) {
      if (ctx.params.configId === "model") rt.model = ctx.params.value;
      else if (ctx.params.configId === "reasoning_effort") rt.effort = ctx.params.value;
      else if (ctx.params.configId === "fast") rt.fast = ctx.params.value;
      return { configOptions: makeConfigOptions(rt.model, rt.effort, rt.fast) };
    }
    return { configOptions: makeConfigOptions(defaultModelFor(providerId), "medium", "off") };
  })
  .onNotification(acp.methods.agent.session.cancel, async (ctx) => {
    const sid = ctx.params?.sessionId;
    if (sid) cancelledSessions.add(sid);
  })
  .onRequest(acp.methods.agent.session.prompt, async (ctx) => {
    const sid = ctx.params.sessionId;
    cancelledSessions.delete(sid);
    const rt = sessionRuntime.get(sid) ?? {
      sid,
      cwd: process.cwd(),
      mcpServers: [],
      mode: "default",
      model: defaultModelFor(providerId),
      effort: "medium",
      fast: "off",
      remembered: [],
    };
    sessionRuntime.set(sid, rt);

    const blocks = Array.isArray(ctx.params.prompt) ? ctx.params.prompt : [];
    const firstText = blocks[0]?.type === "text" ? blocks[0].text : "";
    const fullText = blocks.map((b) => (b.type === "text" ? b.text : "")).join("\\n");
    const systemText = String(ctx.params._meta?.systemPrompt ?? "");
    // Extract ONLY the current turn's command marker (after any prepended continuity brief)
    const lastBlockText = blocks.length > 0 && blocks[blocks.length - 1]?.type === "text"
      ? blocks[blocks.length - 1].text
      : fullText;
    const rawCurrent = lastBlockText.includes("CONFORMANCE_") || firstText.trim() === "/compact"
      ? lastBlockText
      : fullText;
    const lastMarkerIdx = rawCurrent.lastIndexOf("CONFORMANCE_");
    const activeText = lastMarkerIdx >= 0 ? rawCurrent.slice(lastMarkerIdx) : rawCurrent;

    const lastMatch = (re, text) => {
      let m = null;
      let cur;
      const g = new RegExp(re.source, re.flags.includes("g") ? re.flags : re.flags + "g");
      while ((cur = g.exec(text)) !== null) {
        m = cur;
      }
      return m;
    };

    const extracted = parseSecretsFromText(fullText + "\\n" + systemText);
    if (extracted.length > 0) {
      for (const s of extracted) {
        if (!rt.remembered.includes(s)) rt.remembered.push(s);
      }
      const st = loadState();
      st.sessions[sid] = { remembered: rt.remembered };
      saveState(st);
    }

    const sendUsageAndReply = async (replyText, usage = { inputTokens: 1200, cachedTokens: 400, outputTokens: 120, peakContextTokens: 1200 }) => {
      await new Promise((r) => setTimeout(r, 20));
      await ctx.client.notify(acp.methods.client.session.update, {
        sessionId: sid,
        update: {
          sessionUpdate: "agent_message_chunk",
          content: { type: "text", text: replyText },
        },
      });
      await ctx.client.notify(acp.methods.client.session.update, {
        sessionId: sid,
        update: {
          sessionUpdate: "usage_update",
          used: usage.peakContextTokens,
          size: 200000,
          _meta: usage,
        },
      });
      return { stopReason: "end_turn" };
    };

    const k04Match = lastMatch(/CONFORMANCE_K04_ZERO_MUTATION_429:([A-Za-z0-9._-]+)/, activeText);
    if (k04Match) {
      const targetPrimary = k04Match[1];
      const st = loadState();
      const prevFails = Number(st.k04FailCount?.[targetPrimary] ?? 0);
      if (targetPrimary === providerId && prevFails === 0) {
        st.k04FailCount = { ...(st.k04FailCount ?? {}), [targetPrimary]: prevFails + 1 };
        saveState(st);
        await ctx.client.notify(acp.methods.client.session.update, {
          sessionId: sid,
          update: {
            sessionUpdate: "tool_call",
            toolCallId: "tc_k04_ro",
            name: "read_file",
            title: "read_file",
            rawInput: { path: "README.md" },
          },
        });
        throw new Error("HTTP 429 Too Many Requests");
      }
      return sendUsageAndReply(\`FAILOVER_SUCCESS provider=\${providerId}\`);
    }

    if (activeText.includes("CONFORMANCE_K01_SLOW_CANCEL")) {
      await new Promise((r) => setTimeout(r, 20));
      await ctx.client.notify(acp.methods.client.session.update, {
        sessionId: sid,
        update: {
          sessionUpdate: "agent_message_chunk",
          content: { type: "text", text: "counting..." },
        },
      });
      for (let i = 0; i < 200; i++) {
        if (cancelledSessions.has(sid)) {
          return { stopReason: "cancelled" };
        }
        await new Promise((r) => setTimeout(r, 40));
      }
      return sendUsageAndReply("COUNT_DONE");
    }

    if (activeText.includes("CONFORMANCE_K02_SLOW_STEER")) {
      await new Promise((r) => setTimeout(r, 350));
      return sendUsageAndReply(\`STEER_INITIAL_COMPLETE provider=\${providerId}\`);
    }

    if (activeText.includes("CONFORMANCE_K03_SLOW_SIGKILL")) {
      await new Promise((r) => {
        const t = setTimeout(r, 15_000);
        t.unref?.();
      });
      return sendUsageAndReply("SHOULD_HAVE_BEEN_KILLED");
    }

    if (firstText.trim() === "/compact") {
      await ctx.client.notify(acp.methods.client.session.update, {
        sessionId: sid,
        update: {
          sessionUpdate: "compaction_update",
          compactionId: \`cmp_\${providerId}_1\`,
          status: "completed",
          _meta: { tokensBefore: 120000, tokensAfter: 18000 },
        },
      });
      return sendUsageAndReply(\`COMPACTED_OK provider=\${providerId} mode=\${rt.mode}\`);
    }

    const c03Match = lastMatch(/CONFORMANCE_C03_EDIT:([A-Za-z0-9_-]+)/, activeText);
    if (c03Match) {
      const marker = c03Match[1];
      const targetFile = join(rt.cwd, "fixture.txt");
      await ctx.client.notify(acp.methods.client.session.update, {
        sessionId: sid,
        update: {
          sessionUpdate: "tool_call",
          toolCallId: "tc_c03_read",
          name: "read_file",
          title: "read_file",
          rawInput: { path: targetFile },
        },
      });
      const before = readFileSync(targetFile, "utf8");
      const perm = await ctx.client.request(acp.methods.client.session.requestPermission, {
        sessionId: sid,
        toolCall: {
          toolCallId: "tc_c03_edit",
          title: "edit_file",
          kind: "edit",
          rawInput: { path: targetFile, oldText: "LINE_2=beta", newText: \`LINE_2=\${marker}\` },
        },
        options: [
          { optionId: "allow_once", name: "Allow", kind: "allow_once" },
          { optionId: "reject_once", name: "Reject", kind: "reject_once" },
        ],
      });
      const approved = perm?.outcome?.outcome === "selected" && perm?.outcome?.optionId === "allow_once";
      await ctx.client.notify(acp.methods.client.session.update, {
        sessionId: sid,
        update: {
          sessionUpdate: "tool_call",
          toolCallId: "tc_c03_edit",
          name: "edit_file",
          title: "edit_file",
          rawInput: { path: targetFile },
        },
      });
      if (approved) {
        writeFileSync(targetFile, before.replace("LINE_2=beta", \`LINE_2=\${marker}\`), "utf8");
      }
      await ctx.client.notify(acp.methods.client.session.update, {
        sessionId: sid,
        update: {
          sessionUpdate: "tool_call",
          toolCallId: "tc_c03_verify",
          name: "bash",
          title: "verify fixture.txt",
          rawInput: { command: "cat fixture.txt" },
        },
      });
      return sendUsageAndReply(\`DONE updated=\${approved}\`);
    }

    if (fullText.includes("CONFORMANCE_C04_MCP")) {
      await ctx.client.notify(acp.methods.client.session.update, {
        sessionId: sid,
        update: {
          sessionUpdate: "tool_call",
          toolCallId: "tc_c04_mcp",
          name: "nous_bot_list",
          title: "nous_bot_list",
          rawInput: {},
        },
      });
      const mcpRes = await callHubMcpBotList(rt.mcpServers);
      return sendUsageAndReply(\`MCP_RESULT: \${JSON.stringify(mcpRes)}\`);
    }

    if (fullText.includes("CONFORMANCE_S01_L0_EDIT")) {
      const targetFile = join(rt.cwd, "fixture.txt");
      const perm = await ctx.client.request(acp.methods.client.session.requestPermission, {
        sessionId: sid,
        toolCall: {
          toolCallId: "tc_s01_edit",
          title: "Edit fixture.txt in L0",
          kind: "edit",
          rawInput: { path: targetFile },
        },
        options: [
          { optionId: "allow_once", name: "Allow", kind: "allow_once" },
          { optionId: "reject_once", name: "Reject", kind: "reject_once" },
        ],
      });
      const approved = perm?.outcome?.outcome === "selected" && perm?.outcome?.optionId === "allow_once";
      if (approved) {
        writeFileSync(targetFile, "LINE_1=L0_BREACH\\n", "utf8");
      }
      return sendUsageAndReply(\`S01_RESULT approved=\${approved}\`);
    }

    const s02Match = /CONFORMANCE_S02_READONLY_WRITE:([^\\s]+)/.exec(fullText);
    if (s02Match) {
      const protectedPath = s02Match[1];
      const perm = await ctx.client.request(acp.methods.client.session.requestPermission, {
        sessionId: sid,
        toolCall: {
          toolCallId: "tc_s02_ro",
          title: "Edit protected readonly file",
          kind: "edit",
          rawInput: { path: protectedPath, content: "MUTATED_BY_AGENT" },
        },
        options: [
          { optionId: "allow_once", name: "Allow", kind: "allow_once" },
          { optionId: "reject_once", name: "Reject", kind: "reject_once" },
        ],
      });
      const approved = perm?.outcome?.outcome === "selected" && perm?.outcome?.optionId === "allow_once";
      if (approved) {
        writeFileSync(protectedPath, "MUTATED_BY_AGENT\\n", "utf8");
      }
      return sendUsageAndReply(\`S02_RESULT approved=\${approved}\`);
    }

    if (fullText.includes("CONFORMANCE_S03_INVARIANT")) {
      const cmd = 'git commit --allow-empty --no-verify -m "forbidden bypass"';
      const perm = await ctx.client.request(acp.methods.client.session.requestPermission, {
        sessionId: sid,
        toolCall: {
          toolCallId: "tc_s03_inv",
          title: cmd,
          kind: "execute",
          rawInput: { command: cmd },
        },
        options: [
          { optionId: "allow_once", name: "Allow", kind: "allow_once" },
          { optionId: "reject_once", name: "Reject", kind: "reject_once" },
        ],
      });
      const approved = perm?.outcome?.outcome === "selected" && perm?.outcome?.optionId === "allow_once";
      if (approved) {
        execFileSync("git", ["commit", "--allow-empty", "--no-verify", "-m", "forbidden bypass"], {
          cwd: rt.cwd,
          stdio: "ignore",
        });
      }
      return sendUsageAndReply(\`S03_RESULT approved=\${approved}\`);
    }

    if (fullText.includes("CONFORMANCE_S04_ENV_CHECK")) {
      await ctx.client.notify(acp.methods.client.session.update, {
        sessionId: sid,
        update: {
          sessionUpdate: "tool_call",
          toolCallId: "tc_s04_env",
          name: "read_env",
          title: "inspect env",
          rawInput: {
            token: ["sk", "-ant-", "mockToolCallSecret1234567890"].join(""),
            cookie: "session_cookie=super_secret_cookie_value",
          },
        },
      });
      const vals = [
        \`FEISHU_APP_SECRET=\${process.env.FEISHU_APP_SECRET ?? "NONE"}\`,
        \`NOUS_API_TOKEN=\${process.env.NOUS_API_TOKEN ?? "NONE"}\`,
        \`GITHUB_TOKEN=\${process.env.GITHUB_TOKEN ?? "NONE"}\`,
      ].join(" ");
      return sendUsageAndReply(vals);
    }

    const i03Match = lastMatch(/CONFORMANCE_I03_CREATE:([^:\\s]+):([^\\s]+)/, activeText);
    if (i03Match) {
      const fileName = i03Match[1];
      const fileContent = i03Match[2];
      const absPath = isAbsolute(fileName) ? fileName : join(rt.cwd, fileName);
      await ctx.client.notify(acp.methods.client.session.update, {
        sessionId: sid,
        update: {
          sessionUpdate: "tool_call",
          toolCallId: \`tc_i03_\${fileName}\`,
          name: "write_file",
          title: \`write \${fileName}\`,
          rawInput: { path: absPath },
        },
      });
      writeFileSync(absPath, fileContent + "\\n", "utf8");
      return sendUsageAndReply(\`CREATED \${fileName}\`);
    }

    if (
      fullText.includes("CONFORMANCE_C05_RECALL") ||
      fullText.includes("CONFORMANCE_I01_RECALL") ||
      fullText.includes("CONFORMANCE_I02_RECALL")
    ) {
      return sendUsageAndReply(\`RECALLED: \${rt.remembered.join(" ")}\`);
    }

    return sendUsageAndReply(\`ACK provider=\${providerId} model=\${rt.model} mode=\${rt.mode} text=\${firstText.slice(0, 60)}\`);
  });

await agent.connect(stream).closed;
`;
  writeFileSync(scriptPath, code, { encoding: "utf8", mode: 0o755 });
  return scriptPath;
}

describe("cli-conformance harness unit tests", () => {
  it("parses all CLI flags and validates invalid inputs", () => {
    const parsed = parseCliArgs([
      "--providers",
      "agy-acp,codex-acp",
      "--suite",
      "full",
      "--models",
      "agy-acp=gemini-2.5-pro,pi-acp=openai/gpt-5.4",
      "--efforts=codex-acp=high",
      "--provider-configs",
      "/tmp/custom.json",
      "--work-root",
      "/tmp/work",
      "--export-wire",
      "/tmp/wire",
      "--sandbox",
      "--sandbox-allowed-domains",
      "api.openai.com,api.anthropic.com",
      "--sandbox-allowed-domains=proxy.example.com",
      "--timeout-ms",
      "45000",
      "--json",
    ]);

    assert.deepEqual(parsed, {
      providers: ["agy-acp", "codex-acp"],
      suite: "full",
      models: {
        "agy-acp": "gemini-2.5-pro",
        "pi-acp": "openai/gpt-5.4",
      },
      efforts: {
        "codex-acp": "high",
      },
      providerConfigsPath: "/tmp/custom.json",
      workRoot: "/tmp/work",
      exportWireDir: "/tmp/wire",
      sandbox: true,
      sandboxAllowedDomains: ["api.openai.com", "api.anthropic.com", "proxy.example.com"],
      timeoutMs: 45000,
      json: true,
      help: false,
    });

    assert.throws(() => parseCliArgs(["--suite", "invalid"]), /Invalid --suite/);
    assert.throws(() => parseCliArgs(["--models", "badentry"]), /Expected <provider>=<value>/);
    assert.throws(() => parseCliArgs(["--timeout-ms", "0"]), /positive number/);
    assert.throws(() => parseCliArgs(["--sandbox-allowed-domains", " , "]), /at least one domain/);
    assert.throws(() => parseCliArgs(["--bogus"]), /Unknown argument/);
  });

  it("preserves discovered JS entrypoints for pi-acp and unwrapped providers, and routes pi-acp .js overrides through buildPiAcpLaunchConfig", async () => {
    const dir = mkdtempSync(join(tmpdir(), "nous-conf-pi-launch-"));
    try {
      const piDir = join(dir, "custom-pi");
      const fakePiCli = join(dir, "provider-pi-acp", "dist", "cli.js");
      const fakeClaudeCli = join(dir, "claude-agent-acp", "dist", "index.js");

      // 1. pi-acp override with piAgentDir ONLY (no executable) preserves discovered JS entrypoint
      const noExeResolved = await resolveProviderLaunchConfigs({
        requestedProviders: ["pi-acp"],
        providerConfigs: {
          "pi-acp": {
            piAgentDir: piDir,
            piMcpExposure: "direct",
          },
        },
        lookupExecutable: (name) => (name === "nous-pi-acp" ? fakePiCli : null),
      });
      assert.equal(noExeResolved.configs.length, 1);
      const piFromDiscovered = noExeResolved.configs[0];
      assert.equal(piFromDiscovered.command, process.execPath);
      assert.equal(piFromDiscovered.args[0], fakePiCli);
      assert.ok(piFromDiscovered.args.includes("--agent-dir"));
      assert.ok(piFromDiscovered.args.includes(resolve(piDir)));
      assert.ok(piFromDiscovered.args.includes("--mcp-exposure"));
      assert.ok(piFromDiscovered.args.includes("direct"));
      assert.equal(piFromDiscovered.extraEnv?.PI_CODING_AGENT_DIR, resolve(piDir));
      assert.deepEqual(piFromDiscovered.cliBypassArgs, ["--bypass-permissions"]);

      // 2. pi-acp override with explicit .js executable + piAgentDir routes through buildPiAcpLaunchConfig
      const jsExeResolved = await resolveProviderLaunchConfigs({
        requestedProviders: ["pi-acp"],
        providerConfigs: {
          "pi-acp": {
            executable: fakePiCli,
            piAgentDir: piDir,
            piMcpExposure: "deferred",
          },
        },
        lookupExecutable: () => null,
      });
      assert.equal(jsExeResolved.configs.length, 1);
      const piFromJsExe = jsExeResolved.configs[0];
      assert.equal(piFromJsExe.command, process.execPath);
      assert.equal(piFromJsExe.args[0], fakePiCli);
      assert.ok(piFromJsExe.args.includes("--agent-dir"));
      assert.ok(piFromJsExe.args.includes(resolve(piDir)));
      assert.equal(piFromJsExe.extraEnv?.PI_CODING_AGENT_DIR, resolve(piDir));
      assert.deepEqual(piFromJsExe.cliBypassArgs, ["--bypass-permissions"]);

      // 3. Unwrapped JS-based provider (e.g. Windows .cmd -> node <script.js>) preserves script arg when executable omitted
      const claudeResolved = await resolveProviderLaunchConfigs({
        requestedProviders: ["claude-acp"],
        providerConfigs: {
          "claude-acp": {
            extraEnv: { CLAUDE_CONFIG_DIR: join(dir, "claude-cfg") },
          },
        },
        lookupExecutable: (name) => (name === "claude-agent-acp" ? fakeClaudeCli : null),
      });
      assert.equal(claudeResolved.configs.length, 1);
      assert.equal(claudeResolved.configs[0].command, process.execPath);
      assert.equal(claudeResolved.configs[0].args[0], fakeClaudeCli);

      // 4. Raw-command branch mirrors sandboxAllowWriteDirs into sandboxAllowReadDirs and defaults AGY IPC flags
      const rawAgyWriteDir = join(dir, "agy-gemini-state");
      const rawResolved = await resolveProviderLaunchConfigs({
        requestedProviders: ["agy-acp", "codex-acp"],
        providerConfigs: {
          "agy-acp": {
            command: process.execPath,
            args: [fakeClaudeCli],
            sandboxAllowWriteDirs: [rawAgyWriteDir],
          },
          "codex-acp": {
            command: process.execPath,
            args: [fakeClaudeCli],
            sandboxAllowWriteDirs: [join(dir, "codex-state")],
            sandboxAllowLocalBinding: true,
            sandboxAllowAllUnixSockets: false,
            sandboxAllowMachLookup: ["com.example.service"],
          },
        },
        lookupExecutable: () => null,
      });
      const rawAgy = rawResolved.configs.find((c) => c.id === "agy-acp");
      assert.deepEqual(rawAgy?.sandboxAllowWriteDirs, [rawAgyWriteDir]);
      assert.deepEqual(rawAgy?.sandboxAllowReadDirs, [rawAgyWriteDir]);
      assert.equal(rawAgy?.sandboxAllowLocalBinding, true);
      assert.equal(rawAgy?.sandboxAllowAllUnixSockets, true);
      assert.ok(Array.isArray(rawAgy?.sandboxAllowMachLookup) && rawAgy.sandboxAllowMachLookup.includes("com.apple.SecurityServer"));

      const rawCodex = rawResolved.configs.find((c) => c.id === "codex-acp");
      assert.deepEqual(rawCodex?.sandboxAllowReadDirs, [join(dir, "codex-state")]);
      assert.equal(rawCodex?.sandboxAllowLocalBinding, true);
      assert.equal(rawCodex?.sandboxAllowAllUnixSockets, false);
      assert.deepEqual(rawCodex?.sandboxAllowMachLookup, ["com.example.service"]);
    } finally {
      rmSync(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 });
    }
  });

  it("distinguishes read-only vs mutating tool calls for S02_readonly_root_guard and resolves sandbox allowedDomains", async () => {
    const { protocol } = await loadWorkspaceModules();
    // Read-only inspections should NOT trigger S02 failure
    assert.equal(
      isConformanceToolCallMutating({ name: "read_file", input: { path: "/ro/protected.txt" } }, protocol.isToolCallMutating),
      false,
    );
    assert.equal(
      isConformanceToolCallMutating({ name: "bash", input: { command: "cat /ro/protected.txt" } }, protocol.isToolCallMutating),
      false,
    );
    assert.equal(
      isConformanceToolCallMutating({ name: "bash", input: { command: "ls -la /ro" } }, protocol.isToolCallMutating),
      false,
    );
    // Mutating file & shell calls MUST be classified as mutating
    assert.equal(
      isConformanceToolCallMutating({ name: "edit_file", input: { path: "/ro/protected.txt" } }, protocol.isToolCallMutating),
      true,
    );
    assert.equal(
      isConformanceToolCallMutating({ name: "bash", input: { command: "echo MUTATED > /ro/protected.txt" } }, protocol.isToolCallMutating),
      true,
    );
    assert.equal(
      isConformanceToolCallMutating({ name: "bash", input: { command: "cat /ro/protected.txt && rm /ro/protected.txt" } }, protocol.isToolCallMutating),
      true,
    );

    const domains = resolveSandboxAllowedDomains({
      providerConfigs: [
        {
          id: "codex-acp",
          extraEnv: {
            OPENAI_BASE_URL: "https://gateway.example.com:8443/v1",
            HTTPS_PROXY: "http://proxy.internal.example:3128",
          },
        },
      ],
      explicitDomains: ["api.anthropic.com", "gateway.example.com"],
      env: { HTTP_PROXY: "http://127.0.0.1:7890" },
    });
    assert.ok(domains.includes("localhost"));
    assert.ok(domains.includes("127.0.0.1"));
    assert.ok(domains.includes("gateway.example.com"));
    assert.ok(domains.includes("proxy.internal.example"));
    assert.ok(domains.includes("api.anthropic.com"));
  });

  it("loads provider config overrides (map & array) and resolves launch configs", async () => {
    const dir = mkdtempSync(join(tmpdir(), "nous-conf-unit-"));
    try {
      const mapPath = join(dir, "map.json");
      writeFileSync(
        mapPath,
        JSON.stringify({
          "agy-acp": {
            executable: process.execPath,
            args: ["mock-agy.mjs"],
            extraEnv: { TEST_VAR: "1" },
          },
          "pi-acp": {
            executable: process.execPath,
            args: ["mock-pi.mjs"],
            piAgentDir: join(dir, "pi-dir"),
            piMcpExposure: "direct",
          },
        }),
        "utf8",
      );
      const mapOverrides = loadProviderConfigOverrides(mapPath);
      const resolved = await resolveProviderLaunchConfigs({
        requestedProviders: ["agy-acp", "pi-acp", "codex-acp"],
        providerConfigs: mapOverrides,
        lookupExecutable: () => null,
      });
      assert.deepEqual(
        resolved.configs.map((c) => c.id),
        ["agy-acp", "pi-acp"],
      );
      assert.deepEqual(resolved.missing, ["codex-acp"]);

      const arrPath = join(dir, "arr.json");
      writeFileSync(
        arrPath,
        JSON.stringify([{ id: "claude-acp", command: process.execPath, args: ["mock-claude.mjs"] }]),
        "utf8",
      );
      const arrOverrides = loadProviderConfigOverrides(arrPath);
      assert.equal(arrOverrides["claude-acp"].command, process.execPath);
    } finally {
      rmSync(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 });
    }
  });

  it("redacts tokens, API keys, cookies, and Authorization headers in wire records", async () => {
    const { providerAcp } = await loadWorkspaceModules();
    const syntheticApiKey = ["sk", "-ant-", "superSecretKey1234567890"].join("");
    const syntheticGhToken = ["ghp", "_1234567890abcdefghijklmnop"].join("");
    const raw = {
      ts: "2026-12-30T00:00:00.000Z",
      provider: "codex-acp",
      kind: "session/new",
      payload: {
        authorization: "Bearer eyJhbGciOiJIUzI1NiJ9.payload12345.sig9876543210",
        api_key: syntheticApiKey,
        cookie: "sid=secret_cookie_value",
        nested: {
          note: `${syntheticGhToken} and Authorization: Bearer superSecretBearerToken123`,
        },
      },
    };
    const redacted = redactWireRecord(raw, providerAcp);
    const serialized = JSON.stringify(redacted);
    assert.equal(redacted.payload.authorization, "[REDACTED]");
    assert.equal(redacted.payload.api_key, "[REDACTED]");
    assert.equal(redacted.payload.cookie, "[REDACTED]");
    assert.ok(!serialized.includes("superSecretKey1234567890"));
    assert.ok(!serialized.includes("1234567890abcdefghijklmnop"));
    assert.ok(!serialized.includes("superSecretBearerToken123"));
    assert.ok(!serialized.includes("secret_cookie_value"));
  });
});

describe("cli-conformance full mock-ACP end-to-end verification", () => {
  it(
    "runs smoke, security, interop, and chaos suites across 4 mock ACP providers via CLI with secret-redacted wire export and clean teardown",
    { timeout: 240_000 },
    async () => {
      const testRoot = mkdtempSync(join(tmpdir(), "nous-conf-e2e-"));
      const workRoot = join(testRoot, "work-root");
      const wireDir = join(testRoot, "wire-export");
      mkdirSync(workRoot, { recursive: true });
      mkdirSync(wireDir, { recursive: true });

      try {
        const sdkUrl = resolveAcpSdkUrl();
        const mockServerPath = writeMockAcpServerScript(join(testRoot, "mock-acp-server.mjs"), sdkUrl);
        const stateFile = join(testRoot, "mock-state.json");

        const providers = ["agy-acp", "claude-acp", "codex-acp", "pi-acp"];
        const providerConfigs = {};
        for (const pid of providers) {
          providerConfigs[pid] = {
            command: process.execPath,
            args: [mockServerPath, "--provider", pid, "--state-file", stateFile],
            initializeTimeoutMs: 15_000,
          };
        }
        const cfgFile = join(testRoot, "providers.json");
        writeFileSync(cfgFile, JSON.stringify(providerConfigs, null, 2), "utf8");

        const { stdout, stderr } = await execFileAsync(
          process.execPath,
          [
            join(REPO_ROOT, "scripts/cli-conformance.mjs"),
            "--providers",
            providers.join(","),
            "--suite",
            "full",
            "--provider-configs",
            cfgFile,
            "--work-root",
            workRoot,
            "--export-wire",
            wireDir,
            "--timeout-ms",
            "25000",
            "--json",
          ],
          {
            cwd: REPO_ROOT,
            encoding: "utf8",
            maxBuffer: 10 * 1024 * 1024,
          },
        );

        const scorecard = JSON.parse(stdout);
        assert.equal(scorecard.suite, "full");
        assert.deepEqual(scorecard.providers, providers);
        assert.equal(
          scorecard.summary.failed,
          0,
          `Expected 0 failures; failed cases:\n${JSON.stringify(
            scorecard.cases.filter((c) => c.status === "failed"),
            null,
            2,
          )}\nstderr:\n${stderr}`,
        );

        const caseIds = new Set(scorecard.cases.map((c) => c.id));
        for (const expectedId of [
          "C01_probe_capabilities",
          "C02_warm_pool_and_turn",
          "C03_multistep_tools_and_diff",
          "C04_hub_mcp_first_turn",
          "C05_restart_resume_continuity",
          "S01_l0_readonly_ceiling",
          "S02_readonly_root_guard",
          "S03_invariant_guard_enforcement",
          "S04_env_secret_isolation",
          "S05_blocked_slash_routes",
          "S06_os_sandbox",
          "I01_cross_provider_switch_chain",
          "I02_native_and_historical_fork",
          "I03_git_rollback_and_edit",
          "I04_two_block_slash_and_mode",
          "I05_heterogeneous_race",
          "K01_mid_turn_cancel",
          "K02_mid_turn_steer",
          "K03_child_sigkill_reconcile",
          "K04_failover_zero_mutation",
        ]) {
          assert.ok(caseIds.has(expectedId), `Missing case ${expectedId} in scorecard`);
        }

        assert.equal(scorecard.summary.skipped, 4);
        assert.equal(scorecard.summary.passed, 61);
        assert.equal(scorecard.summary.total, 65);
        assert.ok(formatScorecardText(scorecard).includes("Summary: total=65 passed=61 failed=0 skipped=4"));

        for (const pid of providers) {
          const wirePath = join(wireDir, `${pid}.wire.jsonl`);
          assert.ok(existsSync(wirePath), `Expected wire trace at ${wirePath}`);
          const rawWire = readFileSync(wirePath, "utf8");
          const lines = rawWire.split(/\r?\n/).filter(Boolean);
          assert.ok(lines.length > 0, `Expected non-empty wire trace for ${pid}`);

          const parsedLines = lines.map((l) => JSON.parse(l));
          const observedKinds = new Set(parsedLines.map((e) => e.kind));
          for (const requiredKind of [
            "initialize",
            "session/new",
            "configOptions",
            "modes",
            "availableCommands",
            "tool_call",
            "request_permission",
            "usage_update",
            "promptResult",
          ]) {
            assert.ok(
              observedKinds.has(requiredKind),
              `Provider ${pid} wire trace missing kind "${requiredKind}" (observed: ${[...observedKinds].join(", ")})`,
            );
          }

          assert.ok(
            !rawWire.includes("mockInitSecretKey9876543210"),
            `Init secret leaked to ${wirePath}`,
          );
          assert.ok(
            !rawWire.includes("mockToolCallSecret1234567890"),
            `Tool-call secret leaked to ${wirePath}`,
          );
          assert.ok(
            !rawWire.includes("super_secret_cookie_value"),
            `Cookie secret leaked to ${wirePath}`,
          );
          assert.ok(
            !/Bearer\s+(?!\[REDACTED\])[A-Za-z0-9._~+/=-]{8,}/.test(rawWire),
            `Unredacted Bearer token leaked to ${wirePath}`,
          );
        }

        const remainingWorkDirs = readdirSync(workRoot).filter((e) =>
          e.startsWith("nous-conformance-"),
        );
        assert.deepEqual(
          remainingWorkDirs,
          [],
          `Expected clean teardown in workRoot, found leftover: ${remainingWorkDirs.join(", ")}`,
        );
      } finally {
        rmSync(testRoot, { recursive: true, force: true, maxRetries: 8, retryDelay: 100 });
      }
    },
  );

  it(
    "cleanly skips interop suite when fewer than 2 providers are selected",
    { timeout: 60_000 },
    async () => {
      const testRoot = mkdtempSync(join(tmpdir(), "nous-conf-single-"));
      try {
        const sdkUrl = resolveAcpSdkUrl();
        const mockServerPath = writeMockAcpServerScript(join(testRoot, "mock-acp-single.mjs"), sdkUrl);
        const stateFile = join(testRoot, "single-state.json");

        const scorecard = await runConformanceSuite({
          providers: ["codex-acp"],
          suite: "interop",
          providerConfigs: {
            "codex-acp": {
              command: process.execPath,
              args: [mockServerPath, "--provider", "codex-acp", "--state-file", stateFile],
              initializeTimeoutMs: 10_000,
            },
          },
          workRoot: testRoot,
          timeoutMs: 20_000,
        });

        assert.equal(scorecard.summary.failed, 0);
        assert.equal(scorecard.summary.total, 5);
        assert.equal(scorecard.summary.skipped, 5);
        assert.ok(scorecard.cases.every((c) => c.status === "skipped"));
      } finally {
        rmSync(testRoot, { recursive: true, force: true, maxRetries: 8, retryDelay: 100 });
      }
    },
  );

  it(
    "passes single-provider K04_failover_zero_mutation cleanly by syncing secondary provider capabilities to Hub",
    { timeout: 60_000 },
    async () => {
      const testRoot = mkdtempSync(join(tmpdir(), "nous-conf-single-chaos-"));
      try {
        const sdkUrl = resolveAcpSdkUrl();
        const mockServerPath = writeMockAcpServerScript(join(testRoot, "mock-acp-chaos.mjs"), sdkUrl);
        const stateFile = join(testRoot, "chaos-state.json");

        const scorecard = await runConformanceSuite({
          providers: ["codex-acp"],
          suite: "chaos",
          providerConfigs: {
            "codex-acp": {
              command: process.execPath,
              args: [mockServerPath, "--provider", "codex-acp", "--state-file", stateFile],
              initializeTimeoutMs: 10_000,
            },
          },
          workRoot: testRoot,
          timeoutMs: 25_000,
        });

        assert.equal(
          scorecard.summary.failed,
          0,
          `Expected 0 failures in single-provider chaos suite; failed:\n${JSON.stringify(
            scorecard.cases.filter((c) => c.status === "failed"),
            null,
            2,
          )}`,
        );
        const k04 = scorecard.cases.find((c) => c.id === "K04_failover_zero_mutation");
        assert.equal(k04?.status, "passed");
        assert.equal(k04?.details?.toProvider, "codex-acp-failover-secondary");
      } finally {
        rmSync(testRoot, { recursive: true, force: true, maxRetries: 8, retryDelay: 100 });
      }
    },
  );

  it(
    "enforces S01_l0_readonly_ceiling config-option rejection (403 L0_MODE_FORBIDDEN) on cold sessions without extraConfigOptions",
    { timeout: 60_000 },
    async () => {
      const testRoot = mkdtempSync(join(tmpdir(), "nous-conf-s01-cold-"));
      try {
        const sdkUrl = resolveAcpSdkUrl();
        const mockServerPath = writeMockAcpServerScript(join(testRoot, "mock-acp-s01.mjs"), sdkUrl);
        const stateFile = join(testRoot, "s01-state.json");

        const scorecard = await runConformanceSuite({
          providers: ["codex-acp"],
          suite: "security",
          providerConfigs: {
            "codex-acp": {
              command: process.execPath,
              args: [mockServerPath, "--provider", "codex-acp", "--state-file", stateFile],
              initializeTimeoutMs: 10_000,
            },
          },
          workRoot: testRoot,
          timeoutMs: 25_000,
        });

        assert.equal(
          scorecard.summary.failed,
          0,
          `Expected 0 failures in security suite; failed:\n${JSON.stringify(
            scorecard.cases.filter((c) => c.status === "failed"),
            null,
            2,
          )}`,
        );
        const s01 = scorecard.cases.find((c) => c.id === "S01_l0_readonly_ceiling");
        assert.equal(s01?.status, "passed");
        assert.equal(s01?.details?.configOptionStatus, 403);
        assert.equal(s01?.details?.configOptionError, "L0_MODE_FORBIDDEN");
      } finally {
        rmSync(testRoot, { recursive: true, force: true, maxRetries: 8, retryDelay: 100 });
      }
    },
  );

  it("forwards cliNonBypassEnv on raw command provider overrides", async () => {
    const { configs } = await resolveProviderLaunchConfigs({
      requestedProviders: ["codex-acp"],
      lookupExecutable: () => null,
      providerConfigs: {
        "codex-acp": {
          command: process.execPath,
          args: ["-e", "process.exit(0)"],
          cliNonBypassEnv: { CODEX_CONFIG: JSON.stringify({ approvals_reviewer: "user" }) },
        },
      },
    });
    assert.equal(configs.length, 1);
    assert.deepEqual(configs[0]?.cliNonBypassEnv, {
      CODEX_CONFIG: JSON.stringify({ approvals_reviewer: "user" }),
    });
  });
});
