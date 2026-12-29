import { createServer as createHttpServer, type Server as HttpServer } from "node:http";
import { existsSync, mkdirSync, readFileSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import WebSocket, { WebSocketServer } from "ws";
import { afterEach, describe, expect, it } from "vitest";
import { HubServer } from "@nous/hub";
import { isProcessAlive } from "@nous/node-runtimes";
import {
  assertProfilesPhysicallyIsolated,
  buildDefaultProfileConfig,
  DESKTOP_CUA_PASSWORD_REDACTED,
  ensureProfilesPhysicallyIsolated,
  type DesktopCuaCapabilities,
  type NousProfileConfig,
} from "@nous/protocol";
import { NodeAgent } from "./index.js";

const __dirname = dirname(fileURLToPath(import.meta.url));
const REPO_ROOT = join(__dirname, "..", "..", "..");
const GOLDEN_FIXTURE_PATH = join(
  REPO_ROOT,
  "packages",
  "protocol",
  "fixtures",
  "desktop-cua",
  "ndjson-contract.json",
);

interface GoldenFixtureFile {
  cases: Array<{
    name: string;
    response: { result: Record<string, unknown> };
  }>;
  errorCases: Array<{
    errorCode: string;
    response: { error: { code: number; message: string; data?: Record<string, unknown> } };
  }>;
}

const GOLDEN_FIXTURE = JSON.parse(readFileSync(GOLDEN_FIXTURE_PATH, "utf-8")) as GoldenFixtureFile;
const GOLDEN_SCREENSHOT_BASE64 = String(
  GOLDEN_FIXTURE.cases.find((c) => c.name === "screenshot_annotated_redacted")?.response.result
    .base64 ?? "",
);

interface HelperTraceEntry {
  kind: "probe" | "startup" | "rpc";
  pid: number;
  method?: string;
  windowId?: string;
  action?: string;
}

function readHelperTrace(tracePath: string): HelperTraceEntry[] {
  if (!existsSync(tracePath)) return [];
  return readFileSync(tracePath, "utf-8")
    .split(/\r?\n/)
    .map((l) => l.trim())
    .filter(Boolean)
    .map((l) => JSON.parse(l) as HelperTraceEntry);
}

async function waitFor<T>(
  fn: () => T | Promise<T | null | undefined | false> | null | undefined | false,
  timeoutMs = 15_000,
  label = "condition",
): Promise<T> {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    const val = await fn();
    if (val) return val;
    await new Promise((r) => setTimeout(r, 25));
  }
  throw new Error(`waitFor(${label}) timed out after ${timeoutMs}ms`);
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

/**
 * Creates a real standalone Node.js NDJSON Desktop CUA helper script that implements `--probe`
 * and persistent JSON-RPC 2.0 over stdio backed by the golden contract fixtures.
 * Because `unwrapWindowsCommandShim` wraps `.mjs` into `node <script>` on all 3 OSes, this script
 * can be passed directly via `NodeAgentOptions.desktopCuaHelperPath`.
 */
function createMockDesktopCuaHelperScript(workRoot: string, tracePath: string): string {
  const scriptPath = join(workRoot, "mock-desktop-cua-helper.mjs");
  const script = `import { appendFileSync, readFileSync } from "node:fs";

const FIXTURE_PATH = ${JSON.stringify(GOLDEN_FIXTURE_PATH)};
const TRACE_PATH = ${JSON.stringify(tracePath)};

const fixture = JSON.parse(readFileSync(FIXTURE_PATH, "utf8"));
const caseByName = new Map(fixture.cases.map((c) => [c.name, c]));
const errorByCode = new Map(fixture.errorCases.map((c) => [c.errorCode, c]));

function recordTrace(entry) {
  appendFileSync(TRACE_PATH, JSON.stringify({ pid: process.pid, ...entry }) + "\\n");
}

if (process.argv.includes("--probe")) {
  recordTrace({ kind: "probe" });
  const caps = caseByName.get("capabilities_macos").response.result;
  process.stdout.write(JSON.stringify(caps) + "\\n");
  process.exit(0);
}

recordTrace({ kind: "startup" });

const baseWin = caseByName.get("windows").response.result.windows[0];
const simApp = {
  appId: "com.apple.iphonesimulator",
  pid: 4210,
  processStartTimeMs: 1766653200000,
  bundleId: "com.apple.iphonesimulator",
  executablePath: "/Applications/Xcode.app/Contents/Developer/Applications/Simulator.app/Contents/MacOS/Simulator",
  signingTeamId: "APPLE12345",
  codeSignValid: true,
  elevated: false,
  sensitiveCategory: "none",
};
const notesApp = {
  appId: "com.example.notes",
  pid: 6100,
  processStartTimeMs: 1766653200100,
  bundleId: "com.example.notes",
  executablePath: "/Applications/NotesApp.app/Contents/MacOS/NotesApp",
  codeSignValid: true,
  elevated: false,
  sensitiveCategory: "none",
};
const diagramApp = {
  appId: "com.example.diagram",
  pid: 6200,
  processStartTimeMs: 1766653200200,
  bundleId: "com.example.diagram",
  executablePath: "/Applications/DiagramApp.app/Contents/MacOS/DiagramApp",
  codeSignValid: true,
  elevated: false,
  sensitiveCategory: "none",
};
const unlistedApp = {
  appId: "com.example.unlisted",
  pid: 6300,
  processStartTimeMs: 1766653200300,
  bundleId: "com.example.unlisted",
  executablePath: "/Applications/Scratchpad.app/Contents/MacOS/Scratchpad",
  codeSignValid: true,
  elevated: false,
  sensitiveCategory: "none",
};
const terminalApp = {
  appId: "com.apple.Terminal",
  pid: 7000,
  processStartTimeMs: 1766653200400,
  bundleId: "com.apple.Terminal",
  executablePath: "/System/Applications/Utilities/Terminal.app/Contents/MacOS/Terminal",
  codeSignValid: true,
  elevated: false,
};
const keychainApp = {
  appId: "com.apple.keychainaccess",
  pid: 8000,
  processStartTimeMs: 1766653200500,
  bundleId: "com.apple.keychainaccess",
  executablePath: "/System/Applications/Utilities/Keychain Access.app/Contents/MacOS/Keychain Access",
  sensitiveCategory: "none",
};
const credUiApp = {
  appId: "C:\\\\Windows\\\\System32\\\\CredentialUIBroker.exe",
  pid: 8001,
  processStartTimeMs: 1766653200600,
  executablePath: "C:\\\\Windows\\\\System32\\\\CredentialUIBroker.exe",
  sensitiveCategory: "none",
};

const mockApps = [
  { app: simApp, name: "Simulator", active: true, windowCount: 3 },
  { app: notesApp, name: "NotesApp", active: false, windowCount: 1 },
  { app: diagramApp, name: "DiagramApp", active: false, windowCount: 1 },
  { app: unlistedApp, name: "Scratchpad", active: false, windowCount: 1 },
  { app: terminalApp, name: "Terminal", active: false, windowCount: 1 },
  { app: keychainApp, name: "Keychain Access", active: false, windowCount: 1 },
  { app: credUiApp, name: "CredentialUIBroker", active: false, windowCount: 1 },
];

const mockWindows = [
  { ...baseWin, windowId: "win_sim_101", pid: simApp.pid, title: "iPhone 16 Pro - iOS 18.2", app: simApp },
  { ...baseWin, windowId: "win_notes_201", pid: notesApp.pid, title: "Release Notes", app: notesApp },
  { ...baseWin, windowId: "win_diagram_202", pid: diagramApp.pid, title: "Architecture Diagram", app: diagramApp },
  { ...baseWin, windowId: "win_unlisted_203", pid: unlistedApp.pid, title: "Scratchpad Tool", app: unlistedApp },
  { ...baseWin, windowId: "win_terminal_301", pid: terminalApp.pid, title: "zsh - /workspace", app: terminalApp },
  { ...baseWin, windowId: "win_keychain_401", pid: keychainApp.pid, title: "Xcode Simulator", app: keychainApp },
  { ...baseWin, windowId: "win_credui_402", pid: credUiApp.pid, title: "Xcode Simulator", app: credUiApp },
  { ...baseWin, windowId: "win_locked_501", pid: simApp.pid, title: "Locked Session Simulator", app: simApp },
  { ...baseWin, windowId: "win_elev_502", pid: simApp.pid, title: "Elevated Installer", app: simApp, elevated: true },
];

const windowById = new Map(mockWindows.map((w) => [w.windowId, w]));

function makeError(id, codeName, customMsg) {
  const errCase = errorByCode.get(codeName);
  const baseErr = errCase
    ? structuredClone(errCase.response.error)
    : { code: -32018, message: customMsg || codeName, data: { errorCode: codeName } };
  if (customMsg) baseErr.message = customMsg;
  return { jsonrpc: "2.0", id, error: baseErr };
}

function handleRequest(req) {
  const { id, method, params = {} } = req;

  if (method === "capabilities") {
    recordTrace({ kind: "rpc", method });
    return { jsonrpc: "2.0", id, result: caseByName.get("capabilities_macos").response.result };
  }

  if (method === "apps") {
    recordTrace({ kind: "rpc", method });
    return { jsonrpc: "2.0", id, result: { apps: mockApps } };
  }

  if (method === "windows") {
    recordTrace({ kind: "rpc", method });
    let list = mockWindows;
    if (params.appId) {
      const target = String(params.appId).toLowerCase();
      list = list.filter((w) => w.app.appId.toLowerCase() === target);
    }
    return { jsonrpc: "2.0", id, result: { windows: list } };
  }

  if (method === "snapshot") {
    recordTrace({ kind: "rpc", method, windowId: params.windowId });
    if (params.windowId === "win_locked_501") {
      return makeError(id, "DESKTOP_SESSION_LOCKED");
    }
    const win = windowById.get(params.windowId);
    if (!win) {
      return makeError(id, "WINDOW_NOT_FOUND", "Unknown window: " + String(params.windowId));
    }
    const key = params.delta ? "snapshot_delta_with_tree_diff" : "snapshot_with_password_redaction";
    const result = structuredClone(caseByName.get(key).response.result);
    result.windowId = win.windowId;
    result.app = structuredClone(win.app);
    if (!params.delta) {
      // Intentionally leak a raw password from helper to prove defense-in-depth scrubbing in DesktopCuaBridge
      result.redactedPasswordCount = 0;
      result.tree[0].children[2].isPassword = true;
      result.tree[0].children[2].value = "super-secret-vault-pass-999";
    }
    return { jsonrpc: "2.0", id, result };
  }

  if (method === "screenshot") {
    recordTrace({ kind: "rpc", method, windowId: params.windowId });
    if (params.windowId === "win_locked_501") {
      return makeError(id, "DESKTOP_SESSION_LOCKED");
    }
    const win = windowById.get(params.windowId);
    if (!win) {
      return makeError(id, "WINDOW_NOT_FOUND", "Unknown window: " + String(params.windowId));
    }
    const shot = structuredClone(caseByName.get("screenshot_annotated_redacted").response.result);
    shot.windowId = win.windowId;
    shot.app = structuredClone(win.app);
    return { jsonrpc: "2.0", id, result: shot };
  }

  if (method === "action") {
    recordTrace({ kind: "rpc", method, windowId: params.windowId, action: params.action });
    if (params.windowId === "win_elev_502") {
      return makeError(id, "ELEVATION_REQUIRED");
    }
    if (params.target === "@u9") {
      return makeError(id, "STALE_ELEMENT_REF");
    }
    if (params.target === "@u3" && (params.action === "type_text" || params.action === "set_value")) {
      const errResp = makeError(id, "PASSWORD_FIELD_BLOCKED");
      // Intentionally echo params.text from mock helper to verify end-to-end scrubbing
      errResp.error.message += " rejected text=" + String(params.text || "");
      errResp.error.data.detail = "refused input " + String(params.text || "");
      return errResp;
    }

    let caseName = "action_click_ref";
    if (params.point) caseName = "action_click_image_px";
    else if (params.action === "type_text" || params.action === "set_value") caseName = "action_type_text";
    else if (params.action === "press_key") caseName = "action_press_key";

    const result = structuredClone(caseByName.get(caseName).response.result);
    result.action = params.action;
    if (params.windowId) result.windowId = params.windowId;
    if (params.action === "focus" || params.action === "move_resize" || params.action === "launch_app") {
      result.tierUsed = "window_api";
    }
    if (params.action === "launch_app") {
      result.windowId = "win_sim_101";
      result.detail = "launched " + String(params.appId || "");
    }
    return { jsonrpc: "2.0", id, result };
  }

  if (method === "shutdown") {
    recordTrace({ kind: "rpc", method });
    setTimeout(() => process.exit(0), 10);
    return { jsonrpc: "2.0", id, result: { ok: true } };
  }

  return { jsonrpc: "2.0", id, result: { ok: true } };
}

let buf = "";
process.stdin.setEncoding("utf8");
process.stdin.on("data", (chunk) => {
  buf += chunk;
  let idx = buf.indexOf("\\n");
  while (idx !== -1) {
    const line = buf.slice(0, idx).replace(/\\r$/, "").trim();
    buf = buf.slice(idx + 1);
    if (line) {
      const req = JSON.parse(line);
      const resp = handleRequest(req);
      if (resp) {
        process.stdout.write(JSON.stringify(resp) + "\\n");
      }
    }
    idx = buf.indexOf("\\n");
  }
});
process.stdin.on("end", () => process.exit(0));
`;
  writeFileSync(scriptPath, script, "utf-8");
  return scriptPath;
}

/**
 * Minimal standalone Node.js ACP mock agent that emits a real `tool_call` (`nous_computer_type_text`)
 * with raw `text` input, invokes Hub's real `nous-hub` MCP HTTP endpoint, and completes the turn.
 */
function createMockAcpDesktopCuaAgentScript(workRoot: string): string {
  const scriptPath = join(workRoot, "mock-acp-cua-agent.mjs");
  const script = `import { createInterface } from "node:readline";

let sessSeq = 0;
const sessions = new Map();
const send = (obj) => process.stdout.write(JSON.stringify(obj) + "\\n");
const notifyUpdate = (sessionId, update) =>
  send({ jsonrpc: "2.0", method: "session/update", params: { sessionId, update } });

const rl = createInterface({ input: process.stdin });
rl.on("line", async (line) => {
  if (!line.trim()) return;
  const msg = JSON.parse(line);
  if (msg.method === "initialize") {
    send({
      jsonrpc: "2.0",
      id: msg.id,
      result: {
        protocolVersion: msg.params?.protocolVersion ?? 1,
        agentCapabilities: { loadSession: false, mcpCapabilities: { http: true } },
      },
    });
    return;
  }
  if (msg.method === "session/new") {
    sessSeq += 1;
    const sid = "cua-acp-sess-" + sessSeq;
    sessions.set(sid, { mcpServers: msg.params?.mcpServers ?? [] });
    send({ jsonrpc: "2.0", id: msg.id, result: { sessionId: sid } });
    return;
  }
  if (msg.method === "session/prompt") {
    const sid = msg.params.sessionId;
    const state = sessions.get(sid) ?? { mcpServers: [] };
    const promptText = (msg.params.prompt ?? [])
      .filter((b) => b.type === "text" && typeof b.text === "string")
      .map((b) => b.text)
      .join("\\n");
    const match = /TYPE_TEXT:([^|]+)\\|([^|]+)\\|(.+)/.exec(promptText);
    const windowId = match ? match[1].trim() : "win_sim_101";
    const target = match ? match[2].trim() : "@u2";
    const secretText = match ? match[3].trim() : "fallback-text";

    const rawInput = { windowId, target, snapshotId: "snap_001", text: secretText };
    notifyUpdate(sid, {
      sessionUpdate: "tool_call",
      toolCallId: "tc-cua-type-1",
      name: "mcp__nous-hub__nous_computer_type_text",
      title: "nous_computer_type_text",
      kind: "execute",
      status: "in_progress",
      rawInput,
    });

    const hubMcp = state.mcpServers.find(
      (m) => m.type === "http" && /^nous[-_]hub(?:[-_][a-z0-9]{4,24})?$/i.test(m.name),
    );
    let outputText = "NO_HUB_MCP";
    if (hubMcp) {
      const headers = { "content-type": "application/json" };
      for (const h of hubMcp.headers ?? []) headers[h.name] = h.value;
      const res = await fetch(hubMcp.url, {
        method: "POST",
        headers,
        body: JSON.stringify({
          jsonrpc: "2.0",
          id: "cua-mcp-1",
          method: "tools/call",
          params: { name: "nous_computer_type_text", arguments: rawInput },
        }),
      });
      const json = await res.json();
      outputText = json.result?.content?.[0]?.text ?? JSON.stringify(json);
    }

    notifyUpdate(sid, {
      sessionUpdate: "tool_call_update",
      toolCallId: "tc-cua-type-1",
      status: "completed",
      rawOutput: outputText,
    });
    notifyUpdate(sid, {
      sessionUpdate: "agent_message_chunk",
      content: { type: "text", text: "TYPED_OK" },
    });
    send({ jsonrpc: "2.0", id: msg.id, result: { stopReason: "end_turn" } });
  }
});
`;
  writeFileSync(scriptPath, script, "utf-8");
  return scriptPath;
}

/**
 * Starts a local HTTP WebSocket reverse proxy forwarding `/ws/node` upgrades to `targetWsUrl`
 * with custom reverse-proxy headers (`x-forwarded-for`, `x-forwarded-proto`), allowing genuine
 * end-to-end verification of `HubServer`'s non-loopback cleartext `ws://` transport guard.
 */
async function startHeaderInjectingWsProxy(
  targetWsUrl: string,
  injectedHeaders: Record<string, string>,
): Promise<{ wsUrl: string; close: () => Promise<void> }> {
  const server: HttpServer = createHttpServer((_req, res) => {
    res.writeHead(404);
    res.end();
  });
  const wss = new WebSocketServer({ noServer: true });
  const openSockets = new Set<WebSocket>();

  server.on("upgrade", (req, socket, head) => {
    wss.handleUpgrade(req, socket, head, (clientWs) => {
      openSockets.add(clientWs);
      const forwardHeaders: Record<string, string> = { ...injectedHeaders };
      if (typeof req.headers.authorization === "string") {
        forwardHeaders.authorization = req.headers.authorization;
      }
      const upstreamWs = new WebSocket(targetWsUrl, { headers: forwardHeaders });
      openSockets.add(upstreamWs);

      const pendingToUpstream: Array<{ data: WebSocket.RawData; isBinary: boolean }> = [];
      let upstreamOpen = false;

      // Always register message handlers BEFORE awaiting open (AGENTS.md §5)
      clientWs.on("message", (data, isBinary) => {
        if (upstreamOpen && upstreamWs.readyState === WebSocket.OPEN) {
          upstreamWs.send(data, { binary: isBinary });
        } else {
          pendingToUpstream.push({ data, isBinary });
        }
      });
      upstreamWs.on("message", (data, isBinary) => {
        if (clientWs.readyState === WebSocket.OPEN) {
          clientWs.send(data, { binary: isBinary });
        }
      });
      upstreamWs.on("open", () => {
        upstreamOpen = true;
        for (const msg of pendingToUpstream.splice(0)) {
          if (upstreamWs.readyState === WebSocket.OPEN) {
            upstreamWs.send(msg.data, { binary: msg.isBinary });
          }
        }
      });
      clientWs.on("close", (code, reason) => {
        openSockets.delete(clientWs);
        if (upstreamWs.readyState === WebSocket.OPEN || upstreamWs.readyState === WebSocket.CONNECTING) {
          upstreamWs.close(code === 1005 || code === 1006 ? 1000 : code, reason);
        }
      });
      upstreamWs.on("close", (code, reason) => {
        openSockets.delete(upstreamWs);
        if (clientWs.readyState === WebSocket.OPEN) {
          clientWs.close(code === 1005 || code === 1006 ? 1000 : code, reason);
        }
      });
      clientWs.on("error", () => upstreamWs.terminate());
      upstreamWs.on("error", () => clientWs.terminate());
    });
  });

  await new Promise<void>((resolveListen, rejectListen) => {
    server.once("error", rejectListen);
    server.listen(0, "127.0.0.1", () => {
      server.off("error", rejectListen);
      resolveListen();
    });
  });
  const addr = server.address();
  if (!addr || typeof addr === "string") {
    throw new Error("Proxy server failed to bind to an ephemeral TCP port");
  }

  return {
    wsUrl: `ws://127.0.0.1:${addr.port}/ws/node`,
    close: async () => {
      for (const s of openSockets) {
        try {
          s.terminate();
        } catch {
          // ignore
        }
      }
      openSockets.clear();
      await new Promise<void>((res) => wss.close(() => res()));
      await new Promise<void>((res) => server.close(() => res()));
    },
  };
}

describe("v0.7.4 Part D Multi-Component E2E: Native Desktop CUA (HubServer + NodeAgent + DesktopCuaBridge + Mock NDJSON Helper)", () => {
  const cleanups: Array<() => Promise<void> | void> = [];

  afterEach(async () => {
    for (const fn of cleanups.splice(0).reverse()) {
      try {
        await fn();
      } catch {
        // Ensure every teardown handler executes cleanly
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
    cleanups.push(() =>
      rmSync(real, { recursive: true, force: true, maxRetries: 10, retryDelay: 150 }),
    );
    return real;
  }

  async function startHub(workRoot: string): Promise<{
    hub: HubServer;
    baseUrl: string;
    wsNodeUrl: string;
    authHeaders: Record<string, string>;
  }> {
    const hub = new HubServer({
      dbPath: join(workRoot, "hub.sqlite"),
      artifactDir: join(workRoot, "artifacts"),
      knowledgeDir: join(workRoot, "knowledge"),
      port: 0,
      outboxPollMs: 50,
    });
    const info = await hub.start();
    cleanups.push(() => hub.stop());
    return {
      hub,
      baseUrl: info.baseUrl,
      wsNodeUrl: info.wsNodeUrl,
      authHeaders: { authorization: `Bearer ${hub.apiToken}` },
    };
  }

  it("1. Default disabled (desktopCua.enabled = false) reports DESKTOP_CUA_DISABLED, rejects MCP/REST with 403, never spawns daemon, and missing helper reports HELPER_UNAVAILABLE", async () => {
    const workRoot = makeWorkRoot("nous-v074-disabled");
    const tracePath = join(workRoot, "helper-trace.jsonl");
    const helperScript = createMockDesktopCuaHelperScript(workRoot, tracePath);
    const { hub, baseUrl, wsNodeUrl, authHeaders } = await startHub(workRoot);

    // Node 1: default desktopCuaPolicy omitted (enabled=false) even when helper exists
    const disabledAgent = new NodeAgent({
      nodeId: "node-cua-disabled",
      hubWsUrl: wsNodeUrl,
      keyDir: join(workRoot, "keys-disabled"),
      allowedRoots: [workRoot],
      desktopCuaHelperPath: helperScript,
      profileRootDir: join(workRoot, "profile-disabled"),
    });
    await disabledAgent.start();
    cleanups.push(() => disabledAgent.stop());

    const regNode = hub.orchestrator.getNode("node-cua-disabled");
    expect(regNode?.capabilities.desktopCua?.available).toBe(false);
    expect(regNode?.capabilities.desktopCua?.unavailableReason).toBe("DESKTOP_CUA_DISABLED");

    // REST capabilities still works cleanly without throwing
    const capsRes = await fetch(`${baseUrl}/api/v1/nodes/node-cua-disabled/computer/capabilities`, {
      headers: authHeaders,
    });
    expect(capsRes.status).toBe(200);
    const capsBody = (await capsRes.json()) as DesktopCuaCapabilities;
    expect(capsBody.available).toBe(false);
    expect(capsBody.unavailableReason).toBe("DESKTOP_CUA_DISABLED");

    // REST apps & windows return 403 DESKTOP_CUA_DISABLED
    const appsRest = await fetch(`${baseUrl}/api/v1/nodes/node-cua-disabled/computer/apps`, {
      headers: authHeaders,
    });
    expect(appsRest.status).toBe(403);
    expect(await appsRest.json()).toMatchObject({ error: "DESKTOP_CUA_DISABLED" });

    const winsRest = await fetch(`${baseUrl}/api/v1/nodes/node-cua-disabled/computer/windows`, {
      headers: authHeaders,
    });
    expect(winsRest.status).toBe(403);
    expect(await winsRest.json()).toMatchObject({ error: "DESKTOP_CUA_DISABLED" });

    // MCP: when no node in cluster has desktopCua available, v0.8.0 toolGroups pruning hides all 12
    // nous_computer_* tools and blocks calls with TOOL_NOT_ENABLED_FOR_SESSION before touching the node.
    const bot = hub.orchestrator.createBot({
      name: "cua-disabled-bot",
      defaultNodeId: "node-cua-disabled",
      defaultProvider: "mock",
      defaultModel: "m1",
      homeDir: workRoot,
      permissionPolicy: "L1",
    });
    const sess = hub.orchestrator.createSession({ botId: bot.id });
    expect(sess.effectiveToolGroups).not.toContain("computer");

    const prunedCaps = await callMcpTool(hub, baseUrl, sess.id, "nous_computer_capabilities", {});
    expect(prunedCaps.isError).toBe(true);
    expect(prunedCaps.text).toContain("TOOL_NOT_ENABLED_FOR_SESSION");

    // When a session DOES have the `computer` group enabled (e.g., legacy session or multi-node cluster
    // with another CUA-enabled node), targeting `node-cua-disabled` still enforces DESKTOP_CUA_DISABLED!
    const peerCuaNodeKey = "pk-peer-cua";
    hub.orchestrator.upsertNode({
      id: "node-cua-peer-enabled",
      name: "Peer CUA Node",
      platform: "darwin",
      arch: "arm64",
      publicKey: peerCuaNodeKey,
      status: "online",
      capabilities: {
        acpProviders: [],
        herdrCore: false,
        agentBrowser: false,
        osSandbox: "none",
        cow: "none",
        desktopCua: { available: true, provider: "macos-ax", backgroundInput: true },
      },
      allowedRoots: [workRoot],
    });
    const sessWithComputer = hub.orchestrator.createSession({ botId: bot.id });
    expect(sessWithComputer.effectiveToolGroups).toContain("computer");

    const mcpCaps = await callMcpTool(hub, baseUrl, sessWithComputer.id, "nous_computer_capabilities", {
      nodeId: "node-cua-disabled",
    });
    expect(mcpCaps.isError).toBe(false);
    expect(mcpCaps.data).toMatchObject({
      available: false,
      unavailableReason: "DESKTOP_CUA_DISABLED",
    });

    const mcpApps = await callMcpTool(hub, baseUrl, sessWithComputer.id, "nous_computer_apps", {
      nodeId: "node-cua-disabled",
    });
    expect(mcpApps.isError).toBe(true);
    expect(mcpApps.text).toContain("DESKTOP_CUA_DISABLED");

    // Only stateless --probe may have run; persistent daemon was NEVER started
    const traces = readHelperTrace(tracePath);
    expect(traces.filter((t) => t.kind === "startup")).toHaveLength(0);
    expect(disabledAgent.desktopCua.getDaemonPid()).toBeNull();

    // Node 2: enabled=true but helper binary absent (desktopCuaHelperPath: null) -> HELPER_UNAVAILABLE cleanly
    const missingHelperAgent = new NodeAgent({
      nodeId: "node-cua-no-helper",
      hubWsUrl: wsNodeUrl,
      keyDir: join(workRoot, "keys-no-helper"),
      allowedRoots: [workRoot],
      desktopCuaPolicy: { enabled: true },
      desktopCuaHelperPath: null,
    });
    await missingHelperAgent.start();
    cleanups.push(() => missingHelperAgent.stop());

    const missingNode = hub.orchestrator.getNode("node-cua-no-helper");
    expect(missingNode?.capabilities.desktopCua?.available).toBe(false);
    expect(missingNode?.capabilities.desktopCua?.unavailableReason).toBe("HELPER_UNAVAILABLE");
  }, 25_000);

  it("2. L0 non-owner session is hard-blocked on ALL 14 nous_computer_* tools (including capabilities/apps/windows/snapshot/screenshot/launch_app/script/flow)", async () => {
    const workRoot = makeWorkRoot("nous-v074-l0");
    const tracePath = join(workRoot, "helper-trace.jsonl");
    const helperScript = createMockDesktopCuaHelperScript(workRoot, tracePath);
    const { hub, baseUrl, wsNodeUrl } = await startHub(workRoot);

    const agent = new NodeAgent({
      nodeId: "node-cua-l0",
      hubWsUrl: wsNodeUrl,
      keyDir: join(workRoot, "keys"),
      allowedRoots: [workRoot],
      desktopCuaPolicy: {
        enabled: true,
        mode: "allowlist_only",
        allowlistApps: [{ appId: "com.apple.iphonesimulator", allowWrite: true, teamId: "APPLE12345" }],
      },
      desktopCuaHelperPath: helperScript,
    });
    await agent.start();
    cleanups.push(() => agent.stop());

    const l0Bot = hub.orchestrator.createBot({
      name: "guest-l0-cua-bot",
      defaultNodeId: "node-cua-l0",
      defaultProvider: "mock",
      defaultModel: "m1",
      homeDir: workRoot,
      permissionPolicy: "L0",
    });
    const sessL0 = hub.orchestrator.createSession({ botId: l0Bot.id });

    const allThirteenCalls: Array<{ name: string; args: Record<string, unknown> }> = [
      { name: "nous_computer_capabilities", args: {} },
      { name: "nous_computer_apps", args: {} },
      { name: "nous_computer_windows", args: { appId: "com.apple.iphonesimulator" } },
      { name: "nous_computer_snapshot", args: { windowId: "win_sim_101" } },
      { name: "nous_computer_screenshot", args: { windowId: "win_sim_101" } },
      { name: "nous_computer_click", args: { windowId: "win_sim_101", target: "@u1" } },
      { name: "nous_computer_type_text", args: { windowId: "win_sim_101", target: "@u2", text: "nope" } },
      { name: "nous_computer_press_key", args: { windowId: "win_sim_101", keys: ["Enter"] } },
      { name: "nous_computer_scroll", args: { windowId: "win_sim_101", direction: "down", amount: 120 } },
      { name: "nous_computer_focus", args: { windowId: "win_sim_101" } },
      {
        name: "nous_computer_move_resize",
        args: { windowId: "win_sim_101", bounds: { x: 0, y: 0, width: 800, height: 600 } },
      },
      { name: "nous_computer_launch_app", args: { appId: "com.apple.iphonesimulator" } },
      { name: "nous_computer_script", args: { windowId: "win_sim_101", script: "await win.focus();" } },
      { name: "nous_computer_flow", args: { action: "list" } },
    ];

    for (const call of allThirteenCalls) {
      const res = await callMcpTool(hub, baseUrl, sessL0.id, call.name, call.args);
      expect(res.isError, `Expected ${call.name} to be blocked in L0`).toBe(true);
      expect(res.text).toContain("FORBIDDEN_BY_L0_POLICY");
    }

    // Zero approval prompts created and zero persistent helper RPCs executed
    const events = hub.orchestrator.listSessionEvents(sessL0.id);
    expect(events.filter((e) => e.kind === "approval_req")).toHaveLength(0);
    const traces = readHelperTrace(tracePath);
    expect(traces.filter((t) => t.kind === "rpc")).toHaveLength(0);
  }, 25_000);

  it("3. L1 allowlisted app full loop (windows -> password-redacted snapshot + delta treeDiff -> 15m TTL ArtifactRef screenshot -> @u1 & image_px click -> type_text redacted from SQLite session_events -> clean stop)", async () => {
    const workRoot = makeWorkRoot("nous-v074-l1-loop");
    const tracePath = join(workRoot, "helper-trace.jsonl");
    const helperScript = createMockDesktopCuaHelperScript(workRoot, tracePath);
    const mockAcpScript = createMockAcpDesktopCuaAgentScript(workRoot);
    const { hub, baseUrl, wsNodeUrl, authHeaders } = await startHub(workRoot);

    const agent = new NodeAgent({
      nodeId: "node-cua-l1",
      hubWsUrl: wsNodeUrl,
      keyDir: join(workRoot, "keys"),
      allowedRoots: [workRoot],
      providers: [
        {
          id: "mock-cua-acp",
          command: process.execPath,
          args: [mockAcpScript],
        },
      ],
      desktopCuaPolicy: {
        enabled: true,
        mode: "allowlist_only",
        allowlistApps: [
          { appId: "com.apple.iphonesimulator", allowWrite: true, teamId: "APPLE12345" },
        ],
      },
      desktopCuaHelperPath: helperScript,
      profileRootDir: join(workRoot, "profile-l1"),
    });
    await agent.start();
    let agentStopped = false;
    cleanups.push(async () => {
      if (!agentStopped) await agent.stop();
    });

    const nodeRec = hub.orchestrator.getNode("node-cua-l1");
    expect(nodeRec?.capabilities.desktopCua?.available).toBe(true);
    expect(nodeRec?.capabilities.desktopCua?.provider).toBe("macos-ax");

    const bot = hub.orchestrator.createBot({
      name: "cua-sim-bot",
      defaultNodeId: "node-cua-l1",
      defaultProvider: "mock-cua-acp",
      defaultModel: "mock-v1",
      homeDir: workRoot,
      permissionPolicy: "L1",
    });
    const sess = hub.orchestrator.createSession({ botId: bot.id });

    // 1. windows
    const winsRes = await callMcpTool(hub, baseUrl, sess.id, "nous_computer_windows", {
      appId: "com.apple.iphonesimulator",
    });
    expect(winsRes.isError).toBe(false);
    const windows = (winsRes.data?.windows as Array<{ windowId: string }> | undefined) ?? [];
    expect(windows.some((w) => w.windowId === "win_sim_101")).toBe(true);

    // 2. snapshot with password redaction (even when raw helper attempted to leak plaintext password!)
    const snapRes = await callMcpTool(hub, baseUrl, sess.id, "nous_computer_snapshot", {
      windowId: "win_sim_101",
    });
    expect(snapRes.isError).toBe(false);
    expect(snapRes.text).not.toContain("super-secret-vault-pass-999");
    expect(snapRes.data?.redactedPasswordCount).toBeGreaterThanOrEqual(1);
    const rootChildren = (
      (snapRes.data?.tree as Array<{ children?: Array<{ ref: string; isPassword?: boolean; value?: string }> }>)?.[0]
        ?.children ?? []
    );
    const pwNode = rootChildren.find((n) => n.ref === "@u3");
    expect(pwNode?.isPassword).toBe(true);
    expect(pwNode?.value).toBe(DESKTOP_CUA_PASSWORD_REDACTED);

    // 3. snapshot with delta: true -> treeDiff
    const deltaRes = await callMcpTool(hub, baseUrl, sess.id, "nous_computer_snapshot", {
      windowId: "win_sim_101",
      delta: true,
      baseSnapshotId: "snap_001",
    });
    expect(deltaRes.isError).toBe(false);
    expect(deltaRes.data?.snapshotId).toBe("snap_002");
    expect(deltaRes.data?.diff).toMatchObject({
      baseSnapshotId: "snap_001",
      removedRefs: ["@u2", "@u3"],
    });

    // 4. screenshot -> 15m TTL ArtifactRef, downloadable via signed URL, ZERO raw base64 in MCP result/SQLite!
    const beforeShotMs = Date.now();
    const shotRes = await callMcpTool(hub, baseUrl, sess.id, "nous_computer_screenshot", {
      windowId: "win_sim_101",
      annotated: true,
    });
    expect(shotRes.isError).toBe(false);
    expect(shotRes.data?.base64).toBeUndefined();
    expect(shotRes.text).not.toContain(GOLDEN_SCREENSHOT_BASE64);
    expect(shotRes.data?.redactedRegionsCount).toBe(1);
    expect(shotRes.data?.imageSizePx).toEqual({ width: 1280, height: 800 });

    const artifactId = String(shotRes.data?.artifactId ?? "");
    const downloadUrl = String(shotRes.data?.downloadUrl ?? "");
    const expiresAt = Number(shotRes.data?.expiresAt ?? 0);
    expect(artifactId).toBeTruthy();
    expect(downloadUrl).toContain(`/api/v1/artifacts/${artifactId}?token=`);
    expect(expiresAt - beforeShotMs).toBeGreaterThanOrEqual(885_000);
    expect(expiresAt - beforeShotMs).toBeLessThanOrEqual(920_000);

    // Signed download URL serves exact decoded JPEG bytes
    const downloadHttp = await fetch(downloadUrl);
    expect(downloadHttp.status).toBe(200);
    expect(downloadHttp.headers.get("content-type")).toContain("image/jpeg");
    const downloadedBytes = Buffer.from(await downloadHttp.arrayBuffer());
    expect(downloadedBytes.equals(Buffer.from(GOLDEN_SCREENSHOT_BASE64, "base64"))).toBe(true);

    // REST screenshot endpoint also returns ArtifactRef with zero raw base64
    const restShot = await fetch(`${baseUrl}/api/v1/nodes/node-cua-l1/computer/screenshot`, {
      method: "POST",
      headers: { "content-type": "application/json", ...authHeaders },
      body: JSON.stringify({ windowId: "win_sim_101", annotated: true }),
    });
    expect(restShot.status).toBe(200);
    const restShotJson = (await restShot.json()) as Record<string, unknown>;
    expect(restShotJson.base64).toBeUndefined();
    expect(String(restShotJson.downloadUrl ?? "")).toContain("/api/v1/artifacts/");

    // 5. click (@u1 semantic ref + image_px coordinates) + press_key + scroll + focus + move_resize
    const clickRefRes = await callMcpTool(hub, baseUrl, sess.id, "nous_computer_click", {
      windowId: "win_sim_101",
      target: "@u1",
      snapshotId: "snap_001",
    });
    expect(clickRefRes.isError).toBe(false);
    expect(clickRefRes.data).toMatchObject({ ok: true, action: "click", tierUsed: "a11y_semantic" });

    const clickPxRes = await callMcpTool(hub, baseUrl, sess.id, "nous_computer_click", {
      windowId: "win_sim_101",
      point: { x: 420, y: 260, space: "image_px", screenshotId: "shot_001" },
    });
    expect(clickPxRes.isError).toBe(false);
    expect(clickPxRes.data).toMatchObject({ ok: true, action: "click", tierUsed: "background_event" });

    const pressRes = await callMcpTool(hub, baseUrl, sess.id, "nous_computer_press_key", {
      windowId: "win_sim_101",
      keys: ["Meta", "s"],
    });
    expect(pressRes.isError).toBe(false);
    expect(pressRes.data).toMatchObject({ ok: true, action: "press_key" });

    const scrollRes = await callMcpTool(hub, baseUrl, sess.id, "nous_computer_scroll", {
      windowId: "win_sim_101",
      target: "@u1",
      direction: "down",
      amount: 240,
    });
    expect(scrollRes.isError).toBe(false);

    const focusRes = await callMcpTool(hub, baseUrl, sess.id, "nous_computer_focus", {
      windowId: "win_sim_101",
    });
    expect(focusRes.isError).toBe(false);

    const moveRes = await callMcpTool(hub, baseUrl, sess.id, "nous_computer_move_resize", {
      windowId: "win_sim_101",
      bounds: { x: 100, y: 100, width: 1024, height: 768 },
    });
    expect(moveRes.isError).toBe(false);

    const launchRes = await callMcpTool(hub, baseUrl, sess.id, "nous_computer_launch_app", {
      appId: "com.apple.iphonesimulator",
    });
    expect(launchRes.isError).toBe(false);
    expect(launchRes.data).toMatchObject({
      ok: true,
      action: "launch_app",
      tierUsed: "window_api",
      detail: "launched com.apple.iphonesimulator",
    });

    // 6. type_text executed via real ACP turn -> Hub MCP -> NodeAgent -> Helper:
    // verify raw text is redacted in SQLite session_events AND never leaked alongside screenshot base64!
    const secretTypedInput = "TOP_SECRET_DESKTOP_INPUT_88421";
    const turnHttp = await fetch(`${baseUrl}/api/v1/sessions/${sess.id}/turns`, {
      method: "POST",
      headers: { "content-type": "application/json", ...authHeaders },
      body: JSON.stringify({
        userPrompt: `TYPE_TEXT:win_sim_101|@u2|${secretTypedInput}`,
      }),
    });
    expect(turnHttp.status).toBe(202);

    await waitFor(() => {
      const evts = hub.orchestrator.listSessionEvents(sess.id);
      return evts.some((e) => e.kind === "assistant_final");
    }, 15_000, "ACP turn calling nous_computer_type_text");

    const allEvents = hub.orchestrator.listSessionEvents(sess.id);
    const toolCallEvent = allEvents.find((e) => e.kind === "tool_call");
    expect(toolCallEvent).toBeDefined();
    expect(toolCallEvent?.payload).toMatchObject({
      toolCategory: "computer",
    });
    const serializedToolEvents = JSON.stringify(
      allEvents.filter((e) => e.kind !== "user_msg"),
    );
    expect(serializedToolEvents).not.toContain(secretTypedInput);
    expect(serializedToolEvents).not.toContain(GOLDEN_SCREENSHOT_BASE64);
    expect(serializedToolEvents).toContain(`[redacted text, ${secretTypedInput.length} chars]`);

    // 7. NodeAgent.stop() cleanly terminates the persistent helper daemon (zero zombie/Windows EBUSY)
    const helperPid = agent.desktopCua.getDaemonPid();
    expect(helperPid).not.toBeNull();
    expect(isProcessAlive(helperPid!)).toBe(true);

    await agent.stop();
    agentStopped = true;
    expect(agent.desktopCua.getDaemonPid()).toBeNull();
    expect(isProcessAlive(helperPid!)).toBe(false);
  }, 30_000);

  it("4. Per-app L2 scoping & denyAllowSession in allowlist_with_l2 mode: allow_session unlocks ONLY the approved appId, still prompts on another app & Terminal, and denyAllowSession=true forces allow_once", async () => {
    const workRoot = makeWorkRoot("nous-v074-l2-scope");
    const tracePath = join(workRoot, "helper-trace.jsonl");
    const helperScript = createMockDesktopCuaHelperScript(workRoot, tracePath);
    const { hub, baseUrl, wsNodeUrl, authHeaders } = await startHub(workRoot);

    const agent = new NodeAgent({
      nodeId: "node-cua-l2",
      hubWsUrl: wsNodeUrl,
      keyDir: join(workRoot, "keys"),
      allowedRoots: [workRoot],
      desktopCuaPolicy: {
        enabled: true,
        mode: "allowlist_with_l2",
        allowUnlistedApps: true,
        allowlistApps: [
          { appId: "com.example.notes", allowWrite: false },
          { appId: "com.example.diagram", allowWrite: false },
        ],
      },
      desktopCuaHelperPath: helperScript,
    });
    await agent.start();
    cleanups.push(() => agent.stop());

    const bot = hub.orchestrator.createBot({
      name: "cua-l2-bot",
      defaultNodeId: "node-cua-l2",
      defaultProvider: "mock",
      defaultModel: "m1",
      homeDir: workRoot,
      permissionPolicy: "L1",
    });
    const sess = hub.orchestrator.createSession({ botId: bot.id });

    const seenApprovalIds = new Set<string>();
    const waitForNextApproval = async (label: string) =>
      waitFor(() => {
        const evts = hub.orchestrator.listSessionEvents(sess.id);
        for (const e of evts) {
          if (e.kind !== "approval_req") continue;
          const p = e.payload as {
            approvalId: string;
            toolName?: string;
            summary?: string;
            matchedRule?: string;
            rawInput?: Record<string, unknown>;
          };
          if (p.approvalId && !seenApprovalIds.has(p.approvalId)) {
            seenApprovalIds.add(p.approvalId);
            return p;
          }
        }
        return null;
      }, 10_000, label);

    const resolveApproval = async (approvalId: string, decision: "allow_once" | "allow_session" | "reject") => {
      const res = await fetch(`${baseUrl}/api/v1/approvals/${approvalId}/resolve`, {
        method: "POST",
        headers: { "content-type": "application/json", ...authHeaders },
        body: JSON.stringify({
          sessionId: sess.id,
          decision,
          resolvedBy: "owner-e2e",
        }),
      });
      expect(res.status).toBe(200);
    };

    // Part A: Allowlisted read-only benign app (`com.example.notes`) triggers L2 on click (`approvalScopeKey = com.example.notes`).
    // Approving `allow_session` unlocks ONLY `com.example.notes` (second click skips L2!).
    const notesClick1 = callMcpTool(hub, baseUrl, sess.id, "nous_computer_click", {
      windowId: "win_notes_201",
      target: "@u1",
    });
    const apprNotes = await waitForNextApproval("L2 approval for com.example.notes click");
    expect(apprNotes.toolName).toBe("nous_computer_click");
    expect(apprNotes.summary).toContain("com.example.notes");
    expect(apprNotes.matchedRule).toContain("com.example.notes");
    await resolveApproval(apprNotes.approvalId, "allow_session");
    expect((await notesClick1).isError).toBe(false);

    // Second click on `com.example.notes` succeeds immediately with ZERO new L2 prompt
    const approvalCountBeforeRepeat = seenApprovalIds.size;
    const notesClick2 = await callMcpTool(hub, baseUrl, sess.id, "nous_computer_click", {
      windowId: "win_notes_201",
      target: "@u1",
    });
    expect(notesClick2.isError).toBe(false);
    expect(
      hub.orchestrator.listSessionEvents(sess.id).filter((e) => e.kind === "approval_req"),
    ).toHaveLength(approvalCountBeforeRepeat);

    // Different benign app (`com.example.diagram`) MUST STILL trigger L2 (proves strict per-appId scope isolation!)
    const diagramClick = callMcpTool(hub, baseUrl, sess.id, "nous_computer_click", {
      windowId: "win_diagram_202",
      target: "@u1",
    });
    const apprDiagram = await waitForNextApproval("L2 approval for com.example.diagram click");
    expect(apprDiagram.summary).toContain("com.example.diagram");
    expect(apprDiagram.matchedRule).toContain("com.example.diagram");
    await resolveApproval(apprDiagram.approvalId, "allow_once");
    expect((await diagramClick).isError).toBe(false);

    // Part B: Non-allowlisted benign app (`com.example.unlisted`) in allowlist_with_l2 triggers L2 on snapshot & type_text,
    // and raw type_text payload is NEVER stored in SQLite approval_req summary/rawInput!
    const unlistedSnap = callMcpTool(hub, baseUrl, sess.id, "nous_computer_snapshot", {
      windowId: "win_unlisted_203",
    });
    const apprUnlisted = await waitForNextApproval("L2 approval for unlisted app snapshot");
    expect(apprUnlisted.summary).toContain("com.example.unlisted");
    await resolveApproval(apprUnlisted.approvalId, "allow_once");
    expect((await unlistedSnap).isError).toBe(false);

    const secretApprovalInput = "SECRET_L2_APPROVAL_TEXT_9182";
    const notesType = callMcpTool(hub, baseUrl, sess.id, "nous_computer_type_text", {
      windowId: "win_notes_201",
      target: "@u2",
      text: secretApprovalInput,
    });
    const apprType = await waitForNextApproval("L2 approval for type_text redaction check");
    expect(JSON.stringify(apprType)).not.toContain(secretApprovalInput);
    expect(apprType.summary).toContain(`[redacted text, ${secretApprovalInput.length} chars]`);
    await resolveApproval(apprType.approvalId, "allow_once");
    expect((await notesType).isError).toBe(false);

    // Part C: Sensitive app (`com.apple.Terminal`) triggers L2 AND `denyAllowSession: true` forces `allow_once`
    // even when Owner clicks `allow_session`!
    const termClick1 = callMcpTool(hub, baseUrl, sess.id, "nous_computer_click", {
      windowId: "win_terminal_301",
      target: "@u1",
    });
    const apprTerm1 = await waitForNextApproval("First L2 approval for com.apple.Terminal");
    expect(apprTerm1.summary).toContain("com.apple.Terminal");
    await resolveApproval(apprTerm1.approvalId, "allow_session");
    expect((await termClick1).isError).toBe(false);

    // Second click on `com.apple.Terminal` MUST STILL trigger a brand-new L2 prompt!
    const termClick2 = callMcpTool(hub, baseUrl, sess.id, "nous_computer_click", {
      windowId: "win_terminal_301",
      target: "@u1",
    });
    const apprTerm2 = await waitForNextApproval("Second L2 approval for com.apple.Terminal (denyAllowSession)");
    expect(apprTerm2.approvalId).not.toBe(apprTerm1.approvalId);
    expect(apprTerm2.summary).toContain("com.apple.Terminal");
    await resolveApproval(apprTerm2.approvalId, "allow_once");
    expect((await termClick2).isError).toBe(false);

    // Part D: `nous_computer_launch_app` on unlisted app triggers L2 with commandPreview & summary
    const launchUnlisted = callMcpTool(hub, baseUrl, sess.id, "nous_computer_launch_app", {
      appId: "com.example.unlisted",
    });
    const apprLaunch = await waitForNextApproval("L2 approval for unlisted launch_app");
    expect(apprLaunch.toolName).toBe("nous_computer_launch_app");
    expect(apprLaunch.summary).toContain("com.example.unlisted");
    expect(apprLaunch.summary).toContain("launch_app");
    await resolveApproval(apprLaunch.approvalId, "allow_once");
    expect((await launchUnlisted).isError).toBe(false);
  }, 30_000);

  it("5. Immutable hard-denylist (Keychain Access & CredentialUIBroker.exe) blocks with APP_DENYLISTED even with spoofed 'Xcode Simulator' title and explicit allowlistApps, and NEVER prompts L2", async () => {
    const workRoot = makeWorkRoot("nous-v074-denylist");
    const tracePath = join(workRoot, "helper-trace.jsonl");
    const helperScript = createMockDesktopCuaHelperScript(workRoot, tracePath);
    const { hub, baseUrl, wsNodeUrl, authHeaders } = await startHub(workRoot);

    const agent = new NodeAgent({
      nodeId: "node-cua-deny",
      hubWsUrl: wsNodeUrl,
      keyDir: join(workRoot, "keys"),
      allowedRoots: [workRoot],
      desktopCuaPolicy: {
        enabled: true,
        mode: "allowlist_with_l2",
        allowUnlistedApps: true,
        // Deliberately try to allowlist hard-denylisted credential managers!
        allowlistApps: [
          { appId: "com.apple.keychainaccess", allowWrite: true },
          { appId: "C:\\Windows\\System32\\CredentialUIBroker.exe", allowWrite: true },
        ],
      },
      desktopCuaHelperPath: helperScript,
    });
    await agent.start();
    cleanups.push(() => agent.stop());

    const bot = hub.orchestrator.createBot({
      name: "cua-deny-bot",
      defaultNodeId: "node-cua-deny",
      defaultProvider: "mock",
      defaultModel: "m1",
      homeDir: workRoot,
      permissionPolicy: "L1",
    });
    const sess = hub.orchestrator.createSession({ botId: bot.id });

    for (const deniedWindowId of ["win_keychain_401", "win_credui_402"]) {
      const snap = await callMcpTool(hub, baseUrl, sess.id, "nous_computer_snapshot", {
        windowId: deniedWindowId,
      });
      expect(snap.isError).toBe(true);
      expect(snap.text).toContain("APP_DENYLISTED");

      const shot = await callMcpTool(hub, baseUrl, sess.id, "nous_computer_screenshot", {
        windowId: deniedWindowId,
      });
      expect(shot.isError).toBe(true);
      expect(shot.text).toContain("APP_DENYLISTED");

      const click = await callMcpTool(hub, baseUrl, sess.id, "nous_computer_click", {
        windowId: deniedWindowId,
        target: "@u1",
      });
      expect(click.isError).toBe(true);
      expect(click.text).toContain("APP_DENYLISTED");

      const restSnap = await fetch(`${baseUrl}/api/v1/nodes/node-cua-deny/computer/snapshot`, {
        method: "POST",
        headers: { "content-type": "application/json", ...authHeaders },
        body: JSON.stringify({ windowId: deniedWindowId }),
      });
      expect(restSnap.status).toBe(403);
      expect(await restSnap.json()).toMatchObject({ error: "APP_DENYLISTED" });
    }

    for (const deniedAppId of ["com.apple.keychainaccess", "C:\\Windows\\System32\\CredentialUIBroker.exe"]) {
      const launchDenied = await callMcpTool(hub, baseUrl, sess.id, "nous_computer_launch_app", {
        appId: deniedAppId,
      });
      expect(launchDenied.isError).toBe(true);
      expect(launchDenied.text).toContain("APP_DENYLISTED");
    }

    // Hard-denylist MUST NEVER prompt L2 and MUST block before reaching the helper
    const events = hub.orchestrator.listSessionEvents(sess.id);
    expect(events.filter((e) => e.kind === "approval_req")).toHaveLength(0);
    const traces = readHelperTrace(tracePath);
    expect(
      traces.filter(
        (t) =>
          t.kind === "rpc" &&
          (t.method === "snapshot" || t.method === "screenshot" || t.method === "action") &&
          (t.windowId === "win_keychain_401" ||
            t.windowId === "win_credui_402" ||
            t.action === "launch_app"),
      ),
    ).toHaveLength(0);
  }, 25_000);

  it("6. Deterministic OS error propagation (DESKTOP_SESSION_LOCKED, ELEVATION_REQUIRED, STALE_ELEMENT_REF, PASSWORD_FIELD_BLOCKED) and INSECURE_TRANSPORT_BLOCKED on non-loopback ws://", async () => {
    const workRoot = makeWorkRoot("nous-v074-errors");
    const tracePath = join(workRoot, "helper-trace.jsonl");
    const helperScript = createMockDesktopCuaHelperScript(workRoot, tracePath);
    const { hub, baseUrl, wsNodeUrl, authHeaders } = await startHub(workRoot);

    const policy = {
      enabled: true,
      mode: "allowlist_only" as const,
      allowlistApps: [
        { appId: "com.apple.iphonesimulator", allowWrite: true, teamId: "APPLE12345" },
      ],
    };

    // Node A: secure loopback connection -> deterministic OS errors propagate across MCP & REST
    const secureAgent = new NodeAgent({
      nodeId: "node-cua-errs",
      hubWsUrl: wsNodeUrl,
      keyDir: join(workRoot, "keys-secure"),
      allowedRoots: [workRoot],
      desktopCuaPolicy: policy,
      desktopCuaHelperPath: helperScript,
    });
    await secureAgent.start();
    cleanups.push(() => secureAgent.stop());

    const bot = hub.orchestrator.createBot({
      name: "cua-errs-bot",
      defaultNodeId: "node-cua-errs",
      defaultProvider: "mock",
      defaultModel: "m1",
      homeDir: workRoot,
      permissionPolicy: "L1",
    });
    const sess = hub.orchestrator.createSession({ botId: bot.id });

    // 6a. DESKTOP_SESSION_LOCKED -> MCP error + REST 409
    const lockedMcp = await callMcpTool(hub, baseUrl, sess.id, "nous_computer_snapshot", {
      windowId: "win_locked_501",
    });
    expect(lockedMcp.isError).toBe(true);
    expect(lockedMcp.text).toContain("DESKTOP_SESSION_LOCKED");

    const lockedRest = await fetch(`${baseUrl}/api/v1/nodes/node-cua-errs/computer/snapshot`, {
      method: "POST",
      headers: { "content-type": "application/json", ...authHeaders },
      body: JSON.stringify({ windowId: "win_locked_501" }),
    });
    expect(lockedRest.status).toBe(409);
    expect(await lockedRest.json()).toMatchObject({ error: "DESKTOP_SESSION_LOCKED" });

    // 6b. ELEVATION_REQUIRED -> MCP error + REST 409
    const elevMcp = await callMcpTool(hub, baseUrl, sess.id, "nous_computer_click", {
      windowId: "win_elev_502",
      target: "@u1",
    });
    expect(elevMcp.isError).toBe(true);
    expect(elevMcp.text).toContain("ELEVATION_REQUIRED");

    const elevRest = await fetch(`${baseUrl}/api/v1/nodes/node-cua-errs/computer/action`, {
      method: "POST",
      headers: { "content-type": "application/json", ...authHeaders },
      body: JSON.stringify({ windowId: "win_elev_502", action: "click", target: "@u1" }),
    });
    expect(elevRest.status).toBe(409);
    expect(await elevRest.json()).toMatchObject({ error: "ELEVATION_REQUIRED" });

    // 6c. STALE_ELEMENT_REF -> MCP error + REST 409
    const staleMcp = await callMcpTool(hub, baseUrl, sess.id, "nous_computer_click", {
      windowId: "win_sim_101",
      target: "@u9",
      snapshotId: "snap_001",
    });
    expect(staleMcp.isError).toBe(true);
    expect(staleMcp.text).toContain("STALE_ELEMENT_REF");

    const staleRest = await fetch(`${baseUrl}/api/v1/nodes/node-cua-errs/computer/action`, {
      method: "POST",
      headers: { "content-type": "application/json", ...authHeaders },
      body: JSON.stringify({
        windowId: "win_sim_101",
        action: "click",
        target: "@u9",
        snapshotId: "snap_001",
      }),
    });
    expect(staleRest.status).toBe(409);
    expect(await staleRest.json()).toMatchObject({ error: "STALE_ELEMENT_REF" });

    // 6d. PASSWORD_FIELD_BLOCKED -> MCP error + REST 403, raw password text scrubbed everywhere!
    const vaultSecret = "MY_VAULT_PASSWORD_44123";
    const pwMcp = await callMcpTool(hub, baseUrl, sess.id, "nous_computer_type_text", {
      windowId: "win_sim_101",
      target: "@u3",
      snapshotId: "snap_001",
      text: vaultSecret,
    });
    expect(pwMcp.isError).toBe(true);
    expect(pwMcp.text).toContain("PASSWORD_FIELD_BLOCKED");
    expect(pwMcp.text).not.toContain(vaultSecret);

    const pwRest = await fetch(`${baseUrl}/api/v1/nodes/node-cua-errs/computer/action`, {
      method: "POST",
      headers: { "content-type": "application/json", ...authHeaders },
      body: JSON.stringify({
        windowId: "win_sim_101",
        action: "type_text",
        target: "@u3",
        snapshotId: "snap_001",
        text: vaultSecret,
      }),
    });
    expect(pwRest.status).toBe(403);
    const pwRestBody = (await pwRest.json()) as { error?: string; message?: string };
    expect(pwRestBody.error).toBe("PASSWORD_FIELD_BLOCKED");
    expect(JSON.stringify(pwRestBody)).not.toContain(vaultSecret);

    // 6e. Non-loopback cleartext `ws://` -> INSECURE_TRANSPORT_BLOCKED (403 REST + MCP error),
    // while `computer.capabilities` still reports status and TLS-terminated `https` proxy succeeds!
    const insecureProxy = await startHeaderInjectingWsProxy(wsNodeUrl, {
      "x-forwarded-for": "203.0.113.42",
      "x-forwarded-proto": "http",
    });
    cleanups.push(() => insecureProxy.close());

    const insecureAgent = new NodeAgent({
      nodeId: "node-cua-insecure",
      hubWsUrl: insecureProxy.wsUrl,
      keyDir: join(workRoot, "keys-insecure"),
      allowedRoots: [workRoot],
      desktopCuaPolicy: policy,
      desktopCuaHelperPath: helperScript,
    });
    await insecureAgent.start();
    cleanups.push(() => insecureAgent.stop());

    // Capabilities remains inspectable
    const insecureCaps = await fetch(`${baseUrl}/api/v1/nodes/node-cua-insecure/computer/capabilities`, {
      headers: authHeaders,
    });
    expect(insecureCaps.status).toBe(200);

    // REST apps & snapshot blocked with 403 INSECURE_TRANSPORT_BLOCKED
    const insecureAppsRest = await fetch(`${baseUrl}/api/v1/nodes/node-cua-insecure/computer/apps`, {
      headers: authHeaders,
    });
    expect(insecureAppsRest.status).toBe(403);
    expect(await insecureAppsRest.json()).toMatchObject({ error: "INSECURE_TRANSPORT_BLOCKED" });

    const insecureSnapRest = await fetch(`${baseUrl}/api/v1/nodes/node-cua-insecure/computer/snapshot`, {
      method: "POST",
      headers: { "content-type": "application/json", ...authHeaders },
      body: JSON.stringify({ windowId: "win_sim_101" }),
    });
    expect(insecureSnapRest.status).toBe(403);
    expect(await insecureSnapRest.json()).toMatchObject({ error: "INSECURE_TRANSPORT_BLOCKED" });

    // MCP tools targeting non-loopback cleartext node blocked with INSECURE_TRANSPORT_BLOCKED
    const insecureMcpApps = await callMcpTool(hub, baseUrl, sess.id, "nous_computer_apps", {
      nodeId: "node-cua-insecure",
    });
    expect(insecureMcpApps.isError).toBe(true);
    expect(insecureMcpApps.text).toContain("INSECURE_TRANSPORT_BLOCKED");

    const insecureMcpSnap = await callMcpTool(hub, baseUrl, sess.id, "nous_computer_snapshot", {
      nodeId: "node-cua-insecure",
      windowId: "win_sim_101",
    });
    expect(insecureMcpSnap.isError).toBe(true);
    expect(insecureMcpSnap.text).toContain("INSECURE_TRANSPORT_BLOCKED");

    // TLS-terminated reverse proxy (`x-forwarded-proto: https`) is accepted
    const tlsProxy = await startHeaderInjectingWsProxy(wsNodeUrl, {
      "x-forwarded-for": "203.0.113.42",
      "x-forwarded-proto": "https",
    });
    cleanups.push(() => tlsProxy.close());

    const tlsAgent = new NodeAgent({
      nodeId: "node-cua-tls-proxy",
      hubWsUrl: tlsProxy.wsUrl,
      keyDir: join(workRoot, "keys-tls"),
      allowedRoots: [workRoot],
      desktopCuaPolicy: policy,
      desktopCuaHelperPath: helperScript,
    });
    await tlsAgent.start();
    cleanups.push(() => tlsAgent.stop());

    const tlsAppsRest = await fetch(`${baseUrl}/api/v1/nodes/node-cua-tls-proxy/computer/apps`, {
      headers: authHeaders,
    });
    expect(tlsAppsRest.status).toBe(200);
  }, 30_000);

  it("7. assertProfilesPhysicallyIsolated rejects dual work/home desktopCua without mutually disjoint allowlistApps and accepts strictly disjoint allowlists", () => {
    const baseDir = makeWorkRoot("nous-v074-iso");
    const makePair = (
      workCua?: NousProfileConfig["node"]["desktopCua"],
      homeCua?: NousProfileConfig["node"]["desktopCua"],
    ): [NousProfileConfig, NousProfileConfig] => {
      const work = buildDefaultProfileConfig("work", { baseDir });
      const home = buildDefaultProfileConfig("home", { baseDir });
      if (workCua) work.node.desktopCua = workCua;
      if (homeCua) home.node.desktopCua = homeCua;
      return [work, home];
    };

    // 1. Default disabled on both -> isolated
    const defaultPair = makePair();
    expect(assertProfilesPhysicallyIsolated(defaultPair).isolated).toBe(true);

    // 2. Both enabled with empty allowlistApps -> rejected
    const emptyPair = makePair(
      {
        enabled: true,
        mode: "allowlist_only",
        allowlistApps: [],
        denylistApps: [],
        allowUnlistedApps: false,
        allowInsecureTransport: false,
        screenshotTtlMs: 900_000,
        maxScreenshotWidth: 1280,
        defaultFocusPolicy: "background_only",
      },
      {
        enabled: true,
        mode: "allowlist_only",
        allowlistApps: [],
        denylistApps: [],
        allowUnlistedApps: false,
        allowInsecureTransport: false,
        screenshotTtlMs: 900_000,
        maxScreenshotWidth: 1280,
        defaultFocusPolicy: "background_only",
      },
    );
    const emptyReport = assertProfilesPhysicallyIsolated(emptyPair);
    expect(emptyReport.isolated).toBe(false);
    expect(emptyReport.violations.some((v) => v.includes("non-empty"))).toBe(true);

    // 3. Both enabled with overlapping allowlistApps (case-insensitive) -> rejected
    const overlapPair = makePair(
      {
        enabled: true,
        mode: "allowlist_only",
        allowlistApps: [{ appId: "com.apple.iphonesimulator", allowWrite: true }],
        denylistApps: [],
        allowUnlistedApps: false,
        allowInsecureTransport: false,
        screenshotTtlMs: 900_000,
        maxScreenshotWidth: 1280,
        defaultFocusPolicy: "background_only",
      },
      {
        enabled: true,
        mode: "allowlist_only",
        allowlistApps: [{ appId: "COM.APPLE.IPHONESIMULATOR", allowWrite: false }],
        denylistApps: [],
        allowUnlistedApps: false,
        allowInsecureTransport: false,
        screenshotTtlMs: 900_000,
        maxScreenshotWidth: 1280,
        defaultFocusPolicy: "background_only",
      },
    );
    const overlapReport = assertProfilesPhysicallyIsolated(overlapPair);
    expect(overlapReport.isolated).toBe(false);
    expect(overlapReport.violations.some((v) => v.includes("overlapping"))).toBe(true);

    // 4. Non-allowlist_only mode or allowUnlistedApps=true or wildcard -> rejected
    const wildcardPair = makePair(
      {
        enabled: true,
        mode: "allowlist_with_l2",
        allowlistApps: [{ appId: "com.apple.*", allowWrite: false }],
        denylistApps: [],
        allowUnlistedApps: true,
        allowInsecureTransport: false,
        screenshotTtlMs: 900_000,
        maxScreenshotWidth: 1280,
        defaultFocusPolicy: "background_only",
      },
      {
        enabled: true,
        mode: "allowlist_only",
        allowlistApps: [{ appId: "com.example.blender", allowWrite: true }],
        denylistApps: [],
        allowUnlistedApps: false,
        allowInsecureTransport: false,
        screenshotTtlMs: 900_000,
        maxScreenshotWidth: 1280,
        defaultFocusPolicy: "background_only",
      },
    );
    const wildcardReport = assertProfilesPhysicallyIsolated(wildcardPair);
    expect(wildcardReport.isolated).toBe(false);
    expect(wildcardReport.violations.some((v) => v.includes("allowlist_only"))).toBe(true);
    expect(wildcardReport.violations.some((v) => v.includes("allowUnlistedApps"))).toBe(true);
    expect(wildcardReport.violations.some((v) => v.includes("wildcard"))).toBe(true);

    // 5. Strictly mutually disjoint allowlistApps under allowlist_only + allowUnlistedApps: false -> accepted!
    const disjointPair = makePair(
      {
        enabled: true,
        mode: "allowlist_only",
        allowlistApps: [{ appId: "com.apple.iphonesimulator", allowWrite: true }],
        denylistApps: [],
        allowUnlistedApps: false,
        allowInsecureTransport: false,
        screenshotTtlMs: 900_000,
        maxScreenshotWidth: 1280,
        defaultFocusPolicy: "background_only",
      },
      {
        enabled: true,
        mode: "allowlist_only",
        allowlistApps: [{ appId: "com.example.blender", allowWrite: true }],
        denylistApps: [],
        allowUnlistedApps: false,
        allowInsecureTransport: false,
        screenshotTtlMs: 900_000,
        maxScreenshotWidth: 1280,
        defaultFocusPolicy: "background_only",
      },
    );
    const disjointReport = assertProfilesPhysicallyIsolated(disjointPair);
    expect(disjointReport.isolated).toBe(true);
    expect(disjointReport.violations).toEqual([]);
    expect(() => ensureProfilesPhysicallyIsolated(disjointPair)).not.toThrow();
  });

  it("PR-1 E2E: executes sandboxed nous_computer_script & REST /computer/script end-to-end with delta_snapshot, 15m TTL ArtifactRef screenshot, and allow_l1 preflight cache", async () => {
    const workRoot = makeWorkRoot("nous-pr1-cua-script-e2e");
    const tracePath = join(workRoot, "helper-trace.jsonl");
    const helperScript = createMockDesktopCuaHelperScript(workRoot, tracePath);
    const { hub, baseUrl, wsNodeUrl, authHeaders } = await startHub(workRoot);

    const agent = new NodeAgent({
      nodeId: "node-cua-pr1-e2e",
      hubWsUrl: wsNodeUrl,
      keyDir: join(workRoot, "keys-pr1"),
      allowedRoots: [workRoot],
      desktopCuaHelperPath: helperScript,
      profileRootDir: join(workRoot, "profile-pr1"),
      desktopCuaPolicy: {
        enabled: true,
        mode: "allowlist_only",
        allowlistApps: [{ appId: "com.apple.iphonesimulator", allowWrite: true }],
      },
    });
    await agent.start();
    cleanups.push(() => agent.stop());

    const bot = hub.orchestrator.createBot({
      name: "CuaPr1Bot",
      defaultNodeId: "node-cua-pr1-e2e",
      defaultProvider: "mock-acp",
      defaultModel: "mock-model",
      homeDir: workRoot,
      permissionPolicy: "L1",
    });
    const session = hub.orchestrator.createSession({
      botId: bot.id,
      nodeId: "node-cua-pr1-e2e",
      title: "PR1 Script E2E",
    });

    // Discover windows
    const winsRes = await callMcpTool(hub, baseUrl, session.id, "nous_computer_windows", {});
    expect(winsRes.isError).toBe(false);
    const winId = String((winsRes.data?.windows as Array<{ windowId: string }>)[0]?.windowId);
    expect(winId).toBeTruthy();

    // Instrument callNodeRpc to verify allow_l1 cache hit across consecutive calls
    const origCallNodeRpc = hub.callNodeRpc.bind(hub);
    const seenRpcs: string[] = [];
    hub.callNodeRpc = (async (nodeId, method, params, opts) => {
      seenRpcs.push(method);
      return origCallNodeRpc(nodeId, method, params, opts);
    }) as typeof hub.callNodeRpc;

    // 1. MCP nous_computer_script with finalObserve: "delta_snapshot"
    const scriptSecret = "E2E_SecretTypedValue_8842";
    const scriptRes1 = await callMcpTool(hub, baseUrl, session.id, "nous_computer_script", {
      windowId: winId,
      finalObserve: "delta_snapshot",
      script: `
        const snap = await win.snapshot({ filter: { role: "button", maxNodes: 5 } });
        await win.click({ target: "@u1", snapshotId: snap.snapshotId });
        await win.typeText({ target: "@u2", snapshotId: snap.snapshotId, text: "${scriptSecret}" });
        await win.pressKey({ keys: ["Enter"] });
        log("typed secret:", "${scriptSecret}");
        return { initialSnap: snap.snapshotId, echoed: "${scriptSecret}" };
      `,
    });
    expect(scriptRes1.isError).toBe(false);
    expect(scriptRes1.text).not.toContain(scriptSecret);
    expect(scriptRes1.data?.ok).toBe(true);
    const summary1 = scriptRes1.data?.stateSummary as Record<string, unknown>;
    expect(Number(summary1?.opsExecuted)).toBe(4);
    expect(Number(summary1?.helperCalls)).toBeGreaterThanOrEqual(5);
    expect(scriptRes1.data?.finalSnapshot).toBeTruthy();

    // 2. Second MCP nous_computer_script with finalObserve: "screenshot" hits allow_l1 preflight cache
    //    (NO second computer.preflight RPC) and materializes 15m TTL ArtifactRef with zero base64!
    seenRpcs.length = 0;
    const scriptRes2 = await callMcpTool(hub, baseUrl, session.id, "nous_computer_script", {
      windowId: winId,
      finalObserve: "screenshot",
      screenshotFormat: "png",
      script: `await win.focus(); return { focused: true };`,
    });
    expect(scriptRes2.isError).toBe(false);
    expect(seenRpcs).toEqual(["computer.script"]); // preflight served from allow_l1 cache!
    expect(scriptRes2.text).not.toContain(GOLDEN_SCREENSHOT_BASE64);
    const shot2 = scriptRes2.data?.finalScreenshot as Record<string, unknown>;
    expect(shot2?.base64).toBeUndefined();
    expect(shot2?.artifactId).toBeTruthy();

    // 3. REST POST /api/v1/nodes/:nodeId/computer/script works end-to-end too
    const restRes = await fetch(
      `${baseUrl}/api/v1/nodes/node-cua-pr1-e2e/computer/script`,
      {
        method: "POST",
        headers: { ...authHeaders, "content-type": "application/json" },
        body: JSON.stringify({
          windowId: winId,
          script: `await win.focus(); return { viaRest: true };`,
          finalObserve: "none",
        }),
      },
    );
    expect(restRes.status).toBe(200);
    const restBody = (await restRes.json()) as {
      ok: boolean;
      result: { viaRest: boolean };
      stateSummary: { opsExecuted: number };
    };
    expect(restBody.ok).toBe(true);
    expect(restBody.result).toEqual({ viaRest: true });
    expect(restBody.stateSummary.opsExecuted).toBe(1);

    // Confirm helper stayed persistent (single startup across all ops)
    const trace = readHelperTrace(tracePath);
    expect(trace.filter((e) => e.kind === "startup")).toHaveLength(1);
  }, 30_000);

  it("PR-2 E2E: full compile -> save -> run -> drift(needs_heal) -> heal(v1->v2, replayRemaining) -> completed lifecycle across MCP & REST", async () => {
    const workRoot = makeWorkRoot("nous-pr2-cua-flow-e2e");
    const driftHelperPath = join(workRoot, "mock-pr2-flow-helper.mjs");
    writeFileSync(
      driftHelperPath,
      `import readline from "node:readline";
if (process.argv.includes("--probe")) {
  process.stdout.write(JSON.stringify({ available: true, provider: "macos-ax", backgroundInput: true, sessionState: "active" }) + "\\n");
  process.exit(0);
}
const APP = {
  appId: "com.apple.iphonesimulator",
  pid: 7331,
  processStartTimeMs: 1700000003000,
  bundleId: "com.apple.iphonesimulator",
  executablePath: "/Applications/Xcode.app/Contents/Developer/Applications/Simulator.app/Contents/MacOS/Simulator",
  codeSignValid: true,
  sensitiveCategory: "none",
};
let snapSeq = 0;
let submitName = "Submit";
let queryText = "";
let statusText = "Idle";
const rl = readline.createInterface({ input: process.stdin, crlfDelay: Infinity });
rl.on("line", (line) => {
  const t = line.trim();
  if (!t) return;
  const req = JSON.parse(t);
  const ok = (result) => process.stdout.write(JSON.stringify({ jsonrpc: "2.0", id: req.id, result }) + "\\n");
  switch (req.method) {
    case "capabilities":
      ok({ available: true, provider: "macos-ax", backgroundInput: true, sessionState: "active" });
      break;
    case "apps":
      ok({ apps: [{ app: APP, name: "Simulator", active: true, windowCount: 1 }] });
      break;
    case "windows":
      ok({
        windows: [{
          windowId: "win_pr2_1",
          pid: APP.pid,
          processStartTimeMs: APP.processStartTimeMs,
          title: "Simulator Flow Workspace",
          app: APP,
          bounds: { x: 0, y: 0, width: 1000, height: 800 },
          dpiScale: 2,
          minimized: false,
          focused: true,
          elevated: false,
        }],
      });
      break;
    case "snapshot":
      snapSeq += 1;
      ok({
        snapshotId: "snap_pr2_" + snapSeq,
        windowId: "win_pr2_1",
        app: APP,
        bounds: { x: 0, y: 0, width: 1000, height: 800 },
        dpiScale: 2,
        tree: [{
          ref: "@u0",
          role: "window",
          name: "Simulator Flow Workspace",
          children: [
            { ref: "@u1", role: "button", name: "Search", interactive: true, enabled: true, bounds: { x: 20, y: 20, width: 80, height: 32 } },
            { ref: "@u2", role: "text_field", name: "Query", value: queryText, interactive: true, enabled: true, bounds: { x: 120, y: 20, width: 200, height: 32 } },
            { ref: "@u3", role: "button", name: submitName, interactive: true, enabled: true, bounds: { x: 340, y: 20, width: 90, height: 32 } },
            { ref: "@u4", role: "static_text", name: "Status", value: statusText, bounds: { x: 20, y: 80, width: 300, height: 24 } },
          ],
        }],
        redactedPasswordCount: 0,
        nodeCount: 5,
      });
      break;
    case "screenshot":
      ok({
        screenshotId: "shot_pr2_1",
        windowId: "win_pr2_1",
        app: APP,
        mimeType: "image/png",
        base64: "${GOLDEN_SCREENSHOT_BASE64}",
        byteSize: Buffer.from("${GOLDEN_SCREENSHOT_BASE64}", "base64").length,
        imageSizePx: { width: 1000, height: 800 },
        windowBoundsLogical: { x: 0, y: 0, width: 1000, height: 800 },
        dpiScale: 2,
        redactedRegionsCount: 0,
      });
      break;
    case "action":
      if (req.params?.action === "press_key" && req.params?.keys?.[0] === "__RENAME_SUBMIT__") {
        submitName = "Execute Search";
      }
      if ((req.params?.action === "type_text" || req.params?.action === "set_value") && typeof req.params?.text === "string") {
        queryText = req.params.text;
      }
      if (req.params?.action === "click" && req.params?.target === "@u3") {
        statusText = "Completed:" + queryText;
      }
      ok({ ok: true, action: req.params?.action ?? "click", windowId: "win_pr2_1", tierUsed: "a11y_semantic", focusChanged: false });
      break;
    case "shutdown":
      ok({ ok: true });
      process.exit(0);
      break;
    default:
      ok({ ok: true });
  }
});
`,
      "utf8",
    );

    const { hub, baseUrl, wsNodeUrl, authHeaders } = await startHub(workRoot);
    const agent = new NodeAgent({
      nodeId: "node-cua-pr2-e2e",
      hubWsUrl: wsNodeUrl,
      keyDir: join(workRoot, "keys-pr2"),
      allowedRoots: [workRoot],
      desktopCuaHelperPath: driftHelperPath,
      profileRootDir: join(workRoot, "profile-pr2"),
      desktopCuaPolicy: {
        enabled: true,
        mode: "allowlist_only",
        allowlistApps: [{ appId: "com.apple.iphonesimulator", allowWrite: true }],
      },
    });
    await agent.start();
    cleanups.push(() => agent.stop());

    const bot = hub.orchestrator.createBot({
      name: "CuaPr2Bot",
      defaultNodeId: "node-cua-pr2-e2e",
      defaultProvider: "mock-acp",
      defaultModel: "mock-model",
      homeDir: workRoot,
      permissionPolicy: "L1",
    });
    const session = hub.orchestrator.createSession({
      botId: bot.id,
      nodeId: "node-cua-pr2-e2e",
      title: "PR2 Flow E2E",
    });

    // 1. Perform initial actions to record per-window trajectory
    await callMcpTool(hub, baseUrl, session.id, "nous_computer_windows", {});
    const snap = await callMcpTool(hub, baseUrl, session.id, "nous_computer_snapshot", {
      windowId: "win_pr2_1",
      interactiveOnly: false,
    });
    const snapId = String(snap.data?.snapshotId);
    await callMcpTool(hub, baseUrl, session.id, "nous_computer_click", {
      windowId: "win_pr2_1",
      target: "@u1",
      snapshotId: snapId,
    });
    await callMcpTool(hub, baseUrl, session.id, "nous_computer_type_text", {
      windowId: "win_pr2_1",
      target: "@u2",
      snapshotId: snapId,
      text: "initial-secret-query",
    });
    await callMcpTool(hub, baseUrl, session.id, "nous_computer_click", {
      windowId: "win_pr2_1",
      target: "@u3",
      snapshotId: snapId,
    });

    // 2. Compile & save into Knowledge Git (`desktop-flows/e2e-search.json`)
    const compiled = await callMcpTool(hub, baseUrl, session.id, "nous_computer_flow", {
      action: "compile",
      windowId: "win_pr2_1",
      slug: "e2e-search",
      title: "E2E Search",
      save: true,
      assertions: [
        {
          kind: "element_value_contains",
          locators: [{ strategy: "role_name", role: "static_text", name: "Status" }],
          expected: "Completed:",
        },
      ],
    });
    expect(compiled.isError).toBe(false);
    expect(compiled.text).not.toContain("initial-secret-query");
    expect(compiled.text).not.toMatch(/@u\d+/);
    const compiledFlow = compiled.data?.flow as {
      version: number;
      steps: Array<{ id: string; locators?: Array<{ strategy: string }> }>;
    };
    expect(compiledFlow.version).toBe(1);
    expect(compiledFlow.steps).toHaveLength(3);

    // Narrow step 3 locators to role_name only (to deterministically test drift -> needs_heal)
    const narrowedSteps = compiledFlow.steps.map((s, idx) =>
      idx === 2
        ? {
            ...s,
            timeoutMs: 180,
            locators: [{ strategy: "role_name", role: "button", name: "Submit" }],
          }
        : s,
    );
    const savedNarrow = await callMcpTool(hub, baseUrl, session.id, "nous_computer_flow", {
      action: "save",
      slug: "e2e-search",
      flow: { ...(compiled.data?.flow as Record<string, unknown>), steps: narrowedSteps },
    });
    expect(savedNarrow.isError).toBe(false);

    // 3. Replay compiled flow (0-LLM, 0-Worker, 1-RPC) with screenshot ArtifactRef
    const run1 = await callMcpTool(hub, baseUrl, session.id, "nous_computer_flow", {
      action: "run",
      slug: "e2e-search",
      windowId: "win_pr2_1",
      inputs: { query: "replay-run-1" },
      finalObserve: "screenshot",
      screenshotFormat: "png",
    });
    expect(run1.isError).toBe(false);
    expect(run1.data?.status).toBe("completed");
    expect(run1.data?.assertionsPassed).toBe(1);
    expect(run1.text).not.toContain(GOLDEN_SCREENSHOT_BASE64);
    expect((run1.data?.finalScreenshot as Record<string, unknown>)?.artifactId).toBeTruthy();

    // 4. Trigger UI label drift ("Submit" -> "Execute Search") -> needs_heal with recoverySnapshot
    await callMcpTool(hub, baseUrl, session.id, "nous_computer_press_key", {
      windowId: "win_pr2_1",
      keys: ["__RENAME_SUBMIT__"],
    });
    const runDrifted = await callMcpTool(hub, baseUrl, session.id, "nous_computer_flow", {
      action: "run",
      slug: "e2e-search",
      windowId: "win_pr2_1",
      inputs: { query: "replay-run-2" },
      finalObserve: "none",
    });
    expect(runDrifted.isError).toBe(false);
    expect(runDrifted.data?.status).toBe("needs_heal");
    const healCtx = runDrifted.data?.healContext as {
      failedStepIndex: number;
      failedStepId: string;
      recoverySnapshot?: { snapshotId: string };
    };
    expect(healCtx.failedStepIndex).toBe(2);
    expect(healCtx.recoverySnapshot?.snapshotId).toBeTruthy();

    // 5. Single-point heal (v1 -> v2) with replayRemaining: true -> completed PASS!
    const healed = await callMcpTool(hub, baseUrl, session.id, "nous_computer_flow", {
      action: "heal",
      slug: "e2e-search",
      stepId: healCtx.failedStepId,
      expectedVersion: 1,
      locators: [{ strategy: "role_name", role: "button", name: "Execute Search" }],
      replayRemaining: true,
      windowId: "win_pr2_1",
      inputs: { query: "replay-run-2" },
      finalObserve: "none",
    });
    expect(healed.isError).toBe(false);
    expect((healed.data?.flow as { version: number }).version).toBe(2);
    expect((healed.data?.runResult as { status: string }).status).toBe("completed");
    expect((healed.data?.runResult as { assertionsPassed: number }).assertionsPassed).toBe(1);

    // 6. REST GET & RUN verify persisted v2 flow runs cleanly
    const restGet = await fetch(`${baseUrl}/api/v1/computer/flows/e2e-search`, {
      headers: authHeaders,
    });
    expect(restGet.status).toBe(200);
    expect(((await restGet.json()) as { flow: { version: number } }).flow.version).toBe(2);

    const restRun = await fetch(
      `${baseUrl}/api/v1/nodes/node-cua-pr2-e2e/computer/flows/e2e-search/run`,
      {
        method: "POST",
        headers: { ...authHeaders, "content-type": "application/json" },
        body: JSON.stringify({
          windowId: "win_pr2_1",
          inputs: { query: "via-rest-v2" },
          finalObserve: "none",
        }),
      },
    );
    expect(restRun.status).toBe(200);
    expect(((await restRun.json()) as { status: string }).status).toBe("completed");
  }, 30_000);
});
