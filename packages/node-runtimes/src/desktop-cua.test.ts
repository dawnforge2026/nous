import {
  chmodSync,
  existsSync,
  mkdirSync,
  readdirSync,
  readFileSync,
  realpathSync,
  rmSync,
  statSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import {
  DESKTOP_CUA_PASSWORD_REDACTED,
  DesktopCuaPolicySchema,
  type DesktopCuaVerifiedAppIdentity,
} from "@nous/protocol";
import { afterEach, describe, expect, it } from "vitest";
import {
  buildMacOsLaunchServicesSpec,
  classifySensitiveDesktopApp,
  DesktopCuaBridge,
  DesktopCuaError,
  evaluateDesktopCuaPolicy,
  extractMacOsAppBundlePath,
  HARD_DENYLIST_APP_IDS,
  isHardDenylistedApp,
  isProcessAlive,
  probeDesktopCuaCapabilities,
  resolveDesktopCuaHelperBinary,
  resolveProfileDesktopCuaSocketPath,
  runDoctor,
  scrubDesktopCuaSnapshot,
} from "./index.js";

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

interface HelperTraceEntry {
  kind: "probe" | "startup" | "rpc";
  pid: number;
  cwd: string;
  method?: string;
  params?: Record<string, unknown>;
  startMs?: number;
  endMs?: number;
  envKeys?: string[];
  leakedSecrets?: Record<string, string | undefined>;
}

function readTrace(tracePath: string): HelperTraceEntry[] {
  if (!existsSync(tracePath)) return [];
  return readFileSync(tracePath, "utf8")
    .split(/\r?\n/)
    .map((line) => line.trim())
    .filter(Boolean)
    .map((line) => JSON.parse(line) as HelperTraceEntry);
}

/**
 * Writes a real Node.js mock Desktop CUA helper daemon implementing the golden NDJSON JSON-RPC 2.0
 * contract fixtures (`packages/protocol/fixtures/desktop-cua/ndjson-contract.json`), `--probe`,
 * Unix socket + bearer `auth`, crash simulation, hang-on-shutdown simulation, and env/cwd tracing.
 */
function createMockHelperScript(dir: string): string {
  const scriptPath = join(dir, "mock-cua-helper.mjs");
  const script = `import { appendFileSync, chmodSync, existsSync, readFileSync, rmSync, statSync } from "node:fs";
import { createServer } from "node:net";

const args = process.argv.slice(2);
const getArg = (flag) => {
  const idx = args.indexOf(flag);
  return idx >= 0 ? args[idx + 1] : undefined;
};
const hasFlag = (flag) => args.includes(flag);

const fixturePath = getArg("--fixture");
const tracePath = getArg("--trace");
const socketPath = getArg("--socket");
const tokenFilePath = getArg("--token-file");
let tokenFileMode;
let expectToken = getArg("--expect-token");
if (!expectToken && tokenFilePath) {
  try {
    tokenFileMode = statSync(tokenFilePath).mode & 0o777;
    expectToken = readFileSync(tokenFilePath, "utf8").trim();
  } finally {
    try { rmSync(tokenFilePath, { force: true }); } catch {}
  }
}
if (!expectToken) {
  expectToken = getArg("--token");
}
const crashImmediately = hasFlag("--crash-immediately");
const hangShutdown = hasFlag("--hang-shutdown");
const probeMode = hasFlag("--probe");

const fixture = JSON.parse(readFileSync(fixturePath, "utf8"));
const caseByName = new Map(fixture.cases.map((c) => [c.name, c]));
const errorByCode = new Map(fixture.errorCases.map((c) => [c.errorCode, c]));

const SECRET_KEYS = [
  "NOUS_API_TOKEN",
  "NOUS_NODE_ENROLL_TOKEN",
  "GITHUB_TOKEN",
  "FEISHU_APP_SECRET",
  "TELEGRAM_BOT_TOKEN",
  "OPENAI_API_KEY",
];

function recordTrace(entry) {
  if (!tracePath) return;
  appendFileSync(tracePath, JSON.stringify({ pid: process.pid, cwd: process.cwd(), ...entry }) + "\\n");
}

function captureLeakedSecrets() {
  const leaked = {};
  for (const k of SECRET_KEYS) {
    if (process.env[k] !== undefined) leaked[k] = process.env[k];
  }
  return leaked;
}

if (probeMode) {
  recordTrace({ kind: "probe", leakedSecrets: captureLeakedSecrets(), envKeys: Object.keys(process.env) });
  const caps = caseByName.get("capabilities_macos").response.result;
  process.stdout.write(JSON.stringify(caps) + "\\n");
  process.exit(0);
}

recordTrace({ kind: "startup", leakedSecrets: captureLeakedSecrets(), envKeys: Object.keys(process.env) });

if (crashImmediately) {
  process.stderr.write("simulated helper crash detail ghp_crashsecret1234567890 " + (expectToken || "") + "\\n");
  process.exit(1);
}

const baseWindow = caseByName.get("windows").response.result.windows[0];
const mockWindows = [
  baseWindow,
  {
    ...baseWindow,
    windowId: "win_macos_5100_301",
    pid: 5100,
    title: "Xcode Simulator",
    app: {
      appId: "com.apple.keychainaccess",
      pid: 5100,
      bundleId: "com.apple.keychainaccess",
      executablePath: "/System/Applications/Utilities/Keychain Access.app/Contents/MacOS/Keychain Access",
      sensitiveCategory: "none",
    },
  },
  {
    ...baseWindow,
    windowId: "win_1pass_777",
    pid: 5101,
    title: "Notes",
    app: {
      appId: "com.1password.1password",
      pid: 5101,
      bundleId: "com.1password.1password",
      executablePath: "/Applications/1Password.app/Contents/MacOS/1Password",
      sensitiveCategory: "none",
    },
  },
  {
    ...baseWindow,
    windowId: "win_win32_9900_204",
    pid: 9900,
    title: "My Friendly App",
    app: {
      appId: "C:\\\\Windows\\\\System32\\\\CredentialUIBroker.exe",
      pid: 9900,
      executablePath: "C:\\\\Windows\\\\System32\\\\CredentialUIBroker.exe",
      sensitiveCategory: "none",
    },
  },
  {
    ...baseWindow,
    windowId: "win_unlisted_888",
    pid: 8880,
    title: "Unlisted Tool",
    app: {
      appId: "com.example.unlisted",
      pid: 8880,
      bundleId: "com.example.unlisted",
      executablePath: "/Applications/Unlisted.app/Contents/MacOS/Unlisted",
      signingTeamId: "OTHERTEAM9",
      codeSignValid: true,
      sensitiveCategory: "none",
    },
  },
  {
    ...baseWindow,
    windowId: "win_terminal_999",
    pid: 9990,
    title: "zsh - repo",
    app: {
      appId: "com.apple.Terminal",
      pid: 9990,
      bundleId: "com.apple.Terminal",
      executablePath: "/System/Applications/Utilities/Terminal.app/Contents/MacOS/Terminal",
    },
  },
  {
    ...baseWindow,
    windowId: "win_raw_pass_101",
    pid: 4210,
    title: "Raw Password Leak Test",
  },
  {
    ...baseWindow,
    windowId: "win_oversized_shot",
    pid: 4210,
    title: "Oversized Screenshot Test",
  },
  {
    ...baseWindow,
    windowId: "win_locked_101",
    pid: 4210,
    title: "Locked Session Test",
  },
  {
    ...baseWindow,
    windowId: "win_elev_204",
    pid: 4210,
    title: "Elevated Target Test",
    elevated: true,
  },
  {
    ...baseWindow,
    windowId: "win_helper_deny_301",
    pid: 4210,
    title: "Helper-Side Denylist Test",
  },
];

function makeError(id, codeName, customMsg) {
  const errCase = errorByCode.get(codeName);
  const baseErr = errCase
    ? structuredClone(errCase.response.error)
    : { code: -32018, message: customMsg || codeName, data: { errorCode: codeName } };
  if (customMsg) baseErr.message = customMsg;
  return { jsonrpc: "2.0", id, error: baseErr };
}

async function handleRequest(req, state) {
  const startMs = Date.now();
  const { id, method, params = {} } = req;

  if (expectToken && !state.authenticated && method !== "auth") {
    return {
      jsonrpc: "2.0",
      id,
      error: {
        code: -32001,
        message: "Unauthenticated socket client",
        data: { errorCode: "PERMISSION_DENIED" },
      },
    };
  }

  if (method === "auth") {
    if (params.token === expectToken) {
      state.authenticated = true;
      return { jsonrpc: "2.0", id, result: { ok: true } };
    }
    return {
      jsonrpc: "2.0",
      id,
      error: {
        code: -32001,
        message: "Invalid bearer token",
        data: { errorCode: "PERMISSION_DENIED" },
      },
    };
  }

  if (method === "ping") {
    return { jsonrpc: "2.0", id, result: { ok: true, version: "0.7.4", pid: process.pid } };
  }

  if (method === "capabilities") {
    recordTrace({ kind: "rpc", method, params, startMs, endMs: Date.now() });
    return { jsonrpc: "2.0", id, result: caseByName.get("capabilities_macos").response.result };
  }

  if (method === "apps") {
    recordTrace({ kind: "rpc", method, params, startMs, endMs: Date.now() });
    return { jsonrpc: "2.0", id, result: caseByName.get("apps").response.result };
  }

  if (method === "windows") {
    let list = mockWindows;
    if (params.appId) {
      list = list.filter((w) => w.app.appId.toLowerCase() === String(params.appId).toLowerCase());
    }
    recordTrace({ kind: "rpc", method, params, startMs, endMs: Date.now() });
    return { jsonrpc: "2.0", id, result: { windows: list } };
  }

  if (method === "snapshot") {
    if (params.windowId === "win_locked_101") {
      recordTrace({ kind: "rpc", method, params, startMs, endMs: Date.now() });
      return makeError(id, "DESKTOP_SESSION_LOCKED");
    }
    if (params.windowId === "win_helper_deny_301") {
      recordTrace({ kind: "rpc", method, params, startMs, endMs: Date.now() });
      return makeError(id, "APP_DENYLISTED");
    }
    if (params.windowId === "win_raw_pass_101") {
      const snap = structuredClone(caseByName.get("snapshot_with_password_redaction").response.result);
      snap.windowId = "win_raw_pass_101";
      snap.redactedPasswordCount = 0;
      // Simulate a buggy helper that leaked a plaintext password & bearer JWT + GitHub PAT
      snap.tree[0].children[1].name = "Header Authorization: Bearer eyJhbGciOiJIUzI1NiJ9.eyJzdWIiOiIxMjM0NTY3ODkwIn0.SflKxwRJSMeKKF2QT4fwpMeJf36POk6yJV_adQssw5c";
      snap.tree[0].children[1].value = "token=ghp_1234567890abcdef123456";
      snap.tree[0].children[2].value = "super-secret-vault-password-999";
      snap.tree[0].children[2].isPassword = true;
      recordTrace({ kind: "rpc", method, params, startMs, endMs: Date.now() });
      return { jsonrpc: "2.0", id, result: snap };
    }
    const key = params.delta ? "snapshot_delta_with_tree_diff" : "snapshot_with_password_redaction";
    const result = structuredClone(caseByName.get(key).response.result);
    result.windowId = params.windowId;
    recordTrace({ kind: "rpc", method, params, startMs, endMs: Date.now() });
    return { jsonrpc: "2.0", id, result };
  }

  if (method === "screenshot") {
    if (params.windowId === "win_locked_101") {
      recordTrace({ kind: "rpc", method, params, startMs, endMs: Date.now() });
      return makeError(id, "DESKTOP_SESSION_LOCKED");
    }
    const shot = structuredClone(caseByName.get("screenshot_annotated_redacted").response.result);
    shot.windowId = params.windowId;
    if (params.windowId === "win_oversized_shot") {
      shot.byteSize = 4 * 1024 * 1024 + 1024;
    }
    recordTrace({ kind: "rpc", method, params, startMs, endMs: Date.now() });
    return { jsonrpc: "2.0", id, result: shot };
  }

  if (method === "action") {
    if (params.windowId === "win_elev_204") {
      recordTrace({ kind: "rpc", method, params, startMs, endMs: Date.now() });
      return makeError(id, "ELEVATION_REQUIRED");
    }
    if (params.target === "@u9") {
      recordTrace({ kind: "rpc", method, params, startMs, endMs: Date.now() });
      return makeError(id, "STALE_ELEMENT_REF");
    }
    if (params.target === "@u3" && params.action === "type_text") {
      const errResp = makeError(id, "PASSWORD_FIELD_BLOCKED");
      // Intentionally echo params.text to verify DesktopCuaBridge scrubs it before surfacing
      errResp.error.message += " rejected input=" + String(params.text || "");
      errResp.error.data.detail = "failed typing " + String(params.text || "") + " with ghp_abcdef1234567890";
      recordTrace({ kind: "rpc", method, params: { ...params, text: "[omitted_in_trace]" }, startMs, endMs: Date.now() });
      return errResp;
    }
    if (params.target === "@slow1" || params.target === "@slow2") {
      await new Promise((r) => setTimeout(r, 90));
      const endMs = Date.now();
      recordTrace({ kind: "rpc", method, params, startMs, endMs });
      return {
        jsonrpc: "2.0",
        id,
        result: {
          ok: true,
          action: params.action,
          windowId: params.windowId,
          tierUsed: "a11y_semantic",
          focusChanged: false,
          detail: "completed " + params.target,
        },
      };
    }

    let caseName = "action_click_ref";
    if (params.point) caseName = "action_click_image_px";
    else if (params.action === "type_text") caseName = "action_type_text";
    else if (params.action === "press_key") caseName = "action_press_key";
    const result = structuredClone(caseByName.get(caseName).response.result);
    result.action = params.action;
    if (params.windowId) result.windowId = params.windowId;
    recordTrace({ kind: "rpc", method, params, startMs, endMs: Date.now() });
    return { jsonrpc: "2.0", id, result };
  }

  if (method === "shutdown") {
    recordTrace({ kind: "rpc", method, params, startMs, endMs: Date.now() });
    if (hangShutdown) {
      // Deliberately never respond so bridge must fall back to killProcessTree
      return null;
    }
    setTimeout(() => process.exit(0), 10);
    return { jsonrpc: "2.0", id, result: { ok: true } };
  }

  return { jsonrpc: "2.0", id, result: { ok: true } };
}

function attachStream(readable, writable) {
  let buf = "";
  const state = { authenticated: !expectToken };
  readable.setEncoding("utf8");
  readable.on("data", (chunk) => {
    buf += chunk;
    let idx = buf.indexOf("\\n");
    while (idx !== -1) {
      const line = buf.slice(0, idx).replace(/\\r$/, "").trim();
      buf = buf.slice(idx + 1);
      if (line) {
        const req = JSON.parse(line);
        void handleRequest(req, state).then((resp) => {
          if (resp && writable.writable) {
            writable.write(JSON.stringify(resp) + "\\n");
          }
        });
      }
      idx = buf.indexOf("\\n");
    }
  });
}

if (socketPath) {
  if (existsSync(socketPath)) rmSync(socketPath, { force: true });
  const server = createServer((sock) => {
    attachStream(sock, sock);
  });
  server.listen(socketPath, () => {
    if (process.platform !== "win32") {
      chmodSync(socketPath, 0o600);
    }
  });
} else {
  attachStream(process.stdin, process.stdout);
  if (!hangShutdown) {
    process.stdin.on("end", () => process.exit(0));
  } else {
    setInterval(() => {}, 60_000);
  }
}
`;
  writeFileSync(scriptPath, script, "utf8");
  return scriptPath;
}

describe("DesktopCuaBridge, Hard-Denylist, Policy Engine & Doctor Probe", () => {
  const cleanupDirs: string[] = [];
  const activeBridges: DesktopCuaBridge[] = [];

  afterEach(async () => {
    for (const bridge of activeBridges.splice(0)) {
      try {
        await bridge.dispose();
      } catch {
        // Ensure remaining bridges and temp dirs are still cleaned up
      }
    }
    for (const dir of cleanupDirs.splice(0)) {
      try {
        rmSync(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
      } catch {
        // Best-effort temp cleanup
      }
    }
  });

  function makeTempDir(prefix: string): string {
    const dir = join(tmpdir(), `nous-cua-test-${prefix}-${Date.now()}-${Math.random().toString(16).slice(2, 8)}`);
    mkdirSync(dir, { recursive: true });
    cleanupDirs.push(dir);
    return dir;
  }

  it("enforces immutable HARD_DENYLIST_APP_IDS and accurately classifies all sensitive app categories", () => {
    expect(Object.isFrozen(HARD_DENYLIST_APP_IDS)).toBe(true);
    for (const id of HARD_DENYLIST_APP_IDS) {
      expect(isHardDenylistedApp({ appId: id, pid: 100 })).toBe(true);
      expect(isHardDenylistedApp({ appId: id.toUpperCase(), pid: 100 })).toBe(true);
    }

    // Verified executablePath basename matching (Windows & macOS paths), ignoring spoofed sensitiveCategory="none"
    expect(
      isHardDenylistedApp({
        appId: "generic-id",
        pid: 200,
        executablePath: "C:\\Windows\\System32\\CredentialUIBroker.exe",
        sensitiveCategory: "none",
      }),
    ).toBe(true);
    expect(
      isHardDenylistedApp({
        appId: "generic-id",
        pid: 201,
        executablePath: "/Applications/1Password.app/Contents/MacOS/1Password",
        sensitiveCategory: "none",
      }),
    ).toBe(true);
    // Linux password managers & keyrings
    for (const linuxBlocked of [
      { appId: "1password", pid: 210 },
      { appId: "bitwarden", pid: 211 },
      { appId: "keepassxc", pid: 212 },
      { appId: "seahorse", pid: 213 },
      { appId: "org.gnome.seahorse.Application", pid: 214 },
      { appId: "org.keepassxc.KeePassXC.desktop", pid: 215 },
      { appId: "gnome-keyring", pid: 216 },
      { appId: "generic-linux", pid: 217, executablePath: "/usr/bin/keepassxc" },
      { appId: "generic-linux", pid: 218, executablePath: "/usr/libexec/gcr-prompter" },
    ]) {
      expect(isHardDenylistedApp(linuxBlocked)).toBe(true);
    }
    expect(
      isHardDenylistedApp({
        appId: "com.example.editor",
        pid: 202,
        bundleId: "com.example.editor",
        executablePath: "/Applications/ExampleEditor.app/Contents/MacOS/ExampleEditor",
      }),
    ).toBe(false);

    // Classification across all 7 DesktopCuaSensitiveCategory values (macOS, Windows, Linux)
    expect(classifySensitiveDesktopApp({ appId: "com.1password.1password", pid: 1 })).toBe("password_manager");
    expect(classifySensitiveDesktopApp({ appId: "com.apple.keychainaccess", pid: 1 })).toBe("password_manager");
    expect(classifySensitiveDesktopApp({ appId: "seahorse", pid: 1 })).toBe("password_manager");
    expect(classifySensitiveDesktopApp({ appId: "C:\\Windows\\System32\\consent.exe", pid: 1 })).toBe("security_agent");
    expect(classifySensitiveDesktopApp({ appId: "com.apple.securityagent", pid: 1 })).toBe("security_agent");
    expect(classifySensitiveDesktopApp({ appId: "gcr-prompter", pid: 1 })).toBe("security_agent");
    expect(classifySensitiveDesktopApp({ appId: "com.apple.Terminal", pid: 1 })).toBe("terminal");
    expect(classifySensitiveDesktopApp({ appId: "gnome-terminal-server", pid: 1 })).toBe("terminal");
    expect(classifySensitiveDesktopApp({ appId: "com.mitchellh.ghostty", pid: 1 })).toBe("terminal");
    expect(
      classifySensitiveDesktopApp({
        appId: "pwsh",
        pid: 1,
        executablePath: "C:\\Program Files\\PowerShell\\7\\pwsh.exe",
      }),
    ).toBe("terminal");
    expect(classifySensitiveDesktopApp({ appId: "com.google.Chrome", pid: 1 })).toBe("browser");
    expect(classifySensitiveDesktopApp({ appId: "company.thebrowser.browser", pid: 1 })).toBe("browser");
    expect(classifySensitiveDesktopApp({ appId: "com.tinyspeck.slackmacgap", pid: 1 })).toBe("im_mail");
    expect(classifySensitiveDesktopApp({ appId: "com.bytedance.lark", pid: 1 })).toBe("im_mail");
    expect(classifySensitiveDesktopApp({ appId: "com.apple.systemsettings", pid: 1 })).toBe("system_settings");
    expect(
      classifySensitiveDesktopApp({
        appId: "control",
        pid: 1,
        executablePath: "C:\\Windows\\System32\\control.exe",
      }),
    ).toBe("system_settings");
    expect(classifySensitiveDesktopApp({ appId: "com.example.editor", pid: 1 })).toBe("none");
  });

  it("evaluates 3-step Default-Allow policy with un-overridable OS-verified hard denylist and user denylistApps", () => {
    const editorApp: DesktopCuaVerifiedAppIdentity = {
      appId: "com.example.editor",
      pid: 4210,
      bundleId: "com.example.editor",
      signingTeamId: "TEAM123456",
      codeSignValid: true,
    };
    const terminalApp: DesktopCuaVerifiedAppIdentity = {
      appId: "com.apple.Terminal",
      pid: 5000,
      bundleId: "com.apple.Terminal",
    };
    const unlistedApp: DesktopCuaVerifiedAppIdentity = {
      appId: "com.example.unlisted",
      pid: 8880,
      bundleId: "com.example.unlisted",
    };
    const keychainApp: DesktopCuaVerifiedAppIdentity = {
      appId: "com.apple.keychainaccess",
      pid: 5100,
      bundleId: "com.apple.keychainaccess",
    };

    // 1. Enabled by default (Default-Allow) and allows normal/terminal/unlisted apps at L1
    const defaultPolicy = DesktopCuaPolicySchema.parse({});
    expect(defaultPolicy.enabled).toBe(true);
    expect(defaultPolicy.defaultFocusPolicy).toBe("allow_focus");
    for (const app of [editorApp, terminalApp, unlistedApp]) {
      for (const op of ["read", "screenshot", "write"] as const) {
        expect(evaluateDesktopCuaPolicy(defaultPolicy, app, op)).toMatchObject({
          allowed: true,
          policyDecision: "allow_l1",
          denyAllowSession: false,
        });
      }
    }

    // 2. Explicit enabled: false denies all apps with DESKTOP_CUA_DISABLED
    const disabledPolicy = DesktopCuaPolicySchema.parse({ enabled: false });
    expect(evaluateDesktopCuaPolicy(disabledPolicy, editorApp, "read")).toMatchObject({
      allowed: false,
      reason: "DESKTOP_CUA_DISABLED",
      policyDecision: "deny",
      denyAllowSession: true,
    });

    // 3. Hard-denylist CANNOT be overridden even if legacy allowlistApps tries to allow it
    const legacyPolicy = DesktopCuaPolicySchema.parse({
      enabled: true,
      mode: "allowlist_only",
      allowUnlistedApps: false,
      allowlistApps: [
        { appId: "com.apple.keychainaccess", allowWrite: true },
        { appId: "com.example.editor", allowWrite: false, teamId: "TEAM123456" },
      ],
    });
    for (const hardBlocked of [
      keychainApp,
      { appId: "com.apple.passwords", pid: 5101 },
      { appId: "com.apple.securityagent", pid: 5102 },
      { appId: "com.apple.coreauthui", pid: 5103 },
      { appId: "CredentialUIBroker.exe", pid: 5104 },
      { appId: "consent.exe", pid: 5105 },
      { appId: "LogonUI.exe", pid: 5106 },
      { appId: "polkit-gnome-authentication-agent-1", pid: 5107 },
      { appId: "gcr-prompter", pid: 5108 },
      { appId: "pinentry-curses", pid: 5109 },
      { appId: "ssh-askpass", pid: 5110 },
      { appId: "com.1password.1password", pid: 5111 },
      { appId: "Bitwarden", pid: 5112 },
      { appId: "KeePassXC", pid: 5113 },
      { appId: "Dashlane", pid: 5114 },
      { appId: "Seahorse", pid: 5115 },
      { appId: "gnome-keyring", pid: 5116 },
      { appId: "KWalletManager", pid: 5117 },
    ]) {
      expect(evaluateDesktopCuaPolicy(legacyPolicy, hardBlocked, "read")).toMatchObject({
        allowed: false,
        reason: "APP_DENYLISTED",
        policyDecision: "deny",
        denyAllowSession: true,
      });
      expect(evaluateDesktopCuaPolicy(legacyPolicy, hardBlocked, "write")).toMatchObject({
        allowed: false,
        reason: "APP_DENYLISTED",
        policyDecision: "deny",
        denyAllowSession: true,
      });
    }

    // 4. Legacy allowlist_only / allowUnlistedApps are parsed without error and ignored at runtime
    for (const op of ["read", "screenshot", "write"] as const) {
      expect(evaluateDesktopCuaPolicy(legacyPolicy, unlistedApp, op)).toMatchObject({
        allowed: true,
        policyDecision: "allow_l1",
        denyAllowSession: false,
      });
    }

    // 5. User denylistApps blocks matching apps across all operations
    const deniedUserPolicy = DesktopCuaPolicySchema.parse({
      enabled: true,
      denylistApps: ["com.example.editor"],
    });
    expect(evaluateDesktopCuaPolicy(deniedUserPolicy, editorApp, "read")).toMatchObject({
      allowed: false,
      reason: "APP_DENYLISTED",
      policyDecision: "deny",
    });
    expect(evaluateDesktopCuaPolicy(deniedUserPolicy, editorApp, "write")).toMatchObject({
      allowed: false,
      reason: "APP_DENYLISTED",
      policyDecision: "deny",
    });
  });

  it("discovers helper binaries in deterministic OS priority order across macOS, Windows, and Linux", () => {
    // Linux priority order: explicit -> ~/.nous/tools -> ~/.local/bin -> repo target/release -> PATH
    const linuxToolsPath = "/home/alice/.nous/tools/nous-cua-linux";
    const linuxLocalBin = "/home/alice/.local/bin/nous-cua-linux";
    const linuxRepoPath = "/repo/native/nous-cua-linux/target/release/nous-cua-linux";

    expect(
      resolveDesktopCuaHelperBinary({
        platform: "linux",
        explicitPath: "/custom/nous-cua-linux",
        homeDir: "/home/alice",
        repoRootDir: "/repo",
        exists: (p) => p === "/custom/nous-cua-linux" || p === linuxToolsPath,
      }),
    ).toBe("/custom/nous-cua-linux");

    expect(
      resolveDesktopCuaHelperBinary({
        platform: "linux",
        homeDir: "/home/alice",
        repoRootDir: "/repo",
        exists: (p) => p === linuxToolsPath || p === linuxLocalBin,
      }),
    ).toBe(linuxToolsPath);

    expect(
      resolveDesktopCuaHelperBinary({
        platform: "linux",
        homeDir: "/home/alice",
        repoRootDir: "/repo",
        exists: (p) => p === linuxLocalBin || p === linuxRepoPath,
      }),
    ).toBe(linuxLocalBin);

    expect(
      resolveDesktopCuaHelperBinary({
        platform: "linux",
        homeDir: "/home/alice",
        repoRootDir: "/repo",
        exists: (p) => p === linuxRepoPath,
      }),
    ).toBe(linuxRepoPath);

    expect(
      resolveDesktopCuaHelperBinary({
        platform: "linux",
        homeDir: "/home/alice",
        repoRootDir: "/repo",
        exists: () => false,
        lookupOnPath: (name) => (name === "nous-cua-linux" ? "/usr/local/bin/nous-cua-linux" : null),
      }),
    ).toBe("/usr/local/bin/nous-cua-linux");

    expect(
      resolveDesktopCuaHelperBinary({
        platform: "linux",
        homeDir: "/home/alice",
        repoRootDir: "/repo",
        exists: () => false,
        lookupOnPath: () => null,
      }),
    ).toBeNull();

    // macOS priority order
    const macAppPath = "/Applications/Nous.app/Contents/Helpers/NousCuaHelper.app/Contents/MacOS/nous-cua-macos";
    const macToolsPath = "/Users/alice/.nous/tools/NousCuaHelper.app/Contents/MacOS/nous-cua-macos";
    const macLocalBin = "/Users/alice/.local/bin/nous-cua-macos";
    const macRepoPath = "/repo/native/nous-cua-macos/.build/release/nous-cua-macos";

    expect(
      resolveDesktopCuaHelperBinary({
        platform: "darwin",
        explicitPath: "/custom/nous-cua-macos",
        homeDir: "/Users/alice",
        repoRootDir: "/repo",
        exists: (p) => p === "/custom/nous-cua-macos" || p === macAppPath,
      }),
    ).toBe("/custom/nous-cua-macos");

    expect(
      resolveDesktopCuaHelperBinary({
        platform: "darwin",
        homeDir: "/Users/alice",
        repoRootDir: "/repo",
        exists: (p) => p === macAppPath || p === macToolsPath,
      }),
    ).toBe(macAppPath);

    expect(
      resolveDesktopCuaHelperBinary({
        platform: "darwin",
        homeDir: "/Users/alice",
        repoRootDir: "/repo",
        exists: (p) => p === macToolsPath || p === macLocalBin,
      }),
    ).toBe(macToolsPath);

    expect(
      resolveDesktopCuaHelperBinary({
        platform: "darwin",
        homeDir: "/Users/alice",
        repoRootDir: "/repo",
        exists: (p) => p === macRepoPath,
      }),
    ).toBe(macRepoPath);

    expect(
      resolveDesktopCuaHelperBinary({
        platform: "darwin",
        homeDir: "/Users/alice",
        repoRootDir: "/repo",
        exists: () => false,
        lookupOnPath: (name) => (name === "nous-cua-macos" ? "/opt/homebrew/bin/nous-cua-macos" : null),
      }),
    ).toBe("/opt/homebrew/bin/nous-cua-macos");

    // Windows priority order
    const winToolsPath = "C:\\Users\\alice\\.nous\\tools\\nous-cua-win.exe";
    const winLocalBin = "C:\\Users\\alice\\.local\\bin\\nous-cua-win.exe";
    const winRepoPath = "C:\\repo\\native\\nous-cua-win\\target\\release\\nous-cua-win.exe";

    expect(
      resolveDesktopCuaHelperBinary({
        platform: "win32",
        homeDir: "C:\\Users\\alice",
        repoRootDir: "C:\\repo",
        exists: (p) => p === winToolsPath || p === winLocalBin,
      }),
    ).toBe(winToolsPath);

    expect(
      resolveDesktopCuaHelperBinary({
        platform: "win32",
        homeDir: "C:\\Users\\alice",
        repoRootDir: "C:\\repo",
        exists: (p) => p === winRepoPath,
      }),
    ).toBe(winRepoPath);
  });

  it("blocks all operations locally with DESKTOP_CUA_DISABLED when disabled by default without spawning daemon", async () => {
    const dir = makeTempDir("disabled");
    const helperScript = createMockHelperScript(dir);
    const tracePath = join(dir, "trace.jsonl");

    const defaultBridge = new DesktopCuaBridge({
      helperCommand: {
        command: process.execPath,
        args: [helperScript, "--fixture", GOLDEN_FIXTURE_PATH, "--trace", tracePath],
      },
    });
    activeBridges.push(defaultBridge);
    expect(defaultBridge.getPolicy().enabled).toBe(true);

    const bridge = new DesktopCuaBridge({
      policy: { enabled: false },
      helperCommand: {
        command: process.execPath,
        args: [helperScript, "--fixture", GOLDEN_FIXTURE_PATH, "--trace", tracePath],
      },
    });
    activeBridges.push(bridge);

    expect(bridge.getPolicy().enabled).toBe(false);

    const caps = await bridge.capabilities();
    expect(caps.available).toBe(false);
    expect(caps.unavailableReason).toBe("DESKTOP_CUA_DISABLED");
    expect(caps.provider).toBe("macos-ax");
    expect(bridge.getDaemonPid()).toBeNull();

    const pre = await bridge.preflight({ windowId: "win_macos_4210_101", operation: "read" });
    expect(pre).toEqual({
      allowed: false,
      reason: "DESKTOP_CUA_DISABLED",
      policyDecision: "deny",
      denyAllowSession: true,
    });

    await expect(bridge.apps()).rejects.toMatchObject({ name: "DesktopCuaError", code: "DESKTOP_CUA_DISABLED" });
    await expect(bridge.windows()).rejects.toMatchObject({ name: "DesktopCuaError", code: "DESKTOP_CUA_DISABLED" });
    await expect(bridge.snapshot({ windowId: "win_macos_4210_101" })).rejects.toMatchObject({
      code: "DESKTOP_CUA_DISABLED",
    });
    await expect(bridge.screenshot({ windowId: "win_macos_4210_101" })).rejects.toMatchObject({
      code: "DESKTOP_CUA_DISABLED",
    });
    await expect(
      bridge.action({ windowId: "win_macos_4210_101", action: "click", target: "@u1" }),
    ).rejects.toMatchObject({
      code: "DESKTOP_CUA_DISABLED",
    });

    // Only stateless --probe ran; persistent daemon was NEVER started
    const traces = readTrace(tracePath);
    expect(traces.filter((t) => t.kind === "startup")).toHaveLength(0);
    expect(bridge.getDaemonPid()).toBeNull();
  }, 15_000);

  it("executes golden NDJSON contract, enforces hard-denylist against spoofed window titles, scrubs passwords/secrets, and clamps screenshots", async () => {
    const dir = makeTempDir("golden");
    const helperScript = createMockHelperScript(dir);
    const tracePath = join(dir, "trace.jsonl");

    const bridge = new DesktopCuaBridge({
      policy: {
        enabled: true,
        maxScreenshotWidth: 960,
        defaultFocusPolicy: "background_only",
        denylistApps: ["com.example.unlisted"],
        allowlistApps: [
          { appId: "com.example.editor", allowWrite: true, teamId: "TEAM123456" },
          // Deliberately put hard-denylisted apps in allowlistApps to verify immutability!
          { appId: "com.apple.keychainaccess", allowWrite: true },
          { appId: "com.1password.1password", allowWrite: true },
          { appId: "C:\\Windows\\System32\\CredentialUIBroker.exe", allowWrite: true },
        ],
      },
      helperCommand: {
        command: process.execPath,
        args: [helperScript, "--fixture", GOLDEN_FIXTURE_PATH, "--trace", tracePath],
      },
    });
    activeBridges.push(bridge);

    // Preflight uncached window triggers live windows() lookup and caches identity
    const editorPreflight = await bridge.preflight({
      windowId: "win_macos_4210_101",
      operation: "write",
    });
    expect(editorPreflight).toMatchObject({
      allowed: true,
      policyDecision: "allow_l1",
      denyAllowSession: false,
      windowTitle: "Workspace - Example Editor",
    });

    // Hard-denylisted apps with SPOOFED benign titles ("Xcode Simulator", "Notes", "My Friendly App")
    // MUST be rejected locally BEFORE any snapshot/screenshot/action RPC reaches the helper!
    for (const deniedWindowId of ["win_macos_5100_301", "win_1pass_777", "win_win32_9900_204"]) {
      const pre = await bridge.preflight({ windowId: deniedWindowId, operation: "read" });
      expect(pre).toMatchObject({
        allowed: false,
        reason: "APP_DENYLISTED",
        policyDecision: "deny",
        denyAllowSession: true,
      });
      await expect(bridge.snapshot({ windowId: deniedWindowId })).rejects.toMatchObject({
        name: "DesktopCuaError",
        code: "APP_DENYLISTED",
      });
      await expect(bridge.screenshot({ windowId: deniedWindowId })).rejects.toMatchObject({
        code: "APP_DENYLISTED",
      });
      await expect(
        bridge.action({ windowId: deniedWindowId, action: "click", target: "@u1" }),
      ).rejects.toMatchObject({
        code: "APP_DENYLISTED",
      });
    }

    // User-denylisted app blocked locally before reaching helper
    await expect(bridge.snapshot({ windowId: "win_unlisted_888" })).rejects.toMatchObject({
      code: "APP_DENYLISTED",
    });

    // Verify ZERO snapshot/screenshot/action RPCs were forwarded to helper for any blocked window
    const blockedRpcCalls = readTrace(tracePath).filter(
      (t) =>
        t.kind === "rpc" &&
        ["snapshot", "screenshot", "action"].includes(t.method ?? "") &&
        ["win_macos_5100_301", "win_1pass_777", "win_win32_9900_204", "win_unlisted_888"].includes(
          String(t.params?.windowId ?? ""),
        ),
    );
    expect(blockedRpcCalls).toHaveLength(0);

    // Golden happy-path apps, snapshot, delta snapshot, screenshot (with maxWidth clamp), and actions
    const appsRes = await bridge.apps();
    expect(appsRes.apps).toHaveLength(1);
    expect(appsRes.apps[0]?.app.appId).toBe("com.example.editor");

    const snap = await bridge.snapshot({ windowId: "win_macos_4210_101" });
    expect(snap.snapshotId).toBe("snap_001");
    expect(snap.redactedPasswordCount).toBe(1);
    expect(snap.tree[0]?.children?.[2]?.value).toBe(DESKTOP_CUA_PASSWORD_REDACTED);

    const deltaSnap = await bridge.snapshot({
      windowId: "win_macos_4210_101",
      delta: true,
      baseSnapshotId: "snap_001",
    });
    expect(deltaSnap.snapshotId).toBe("snap_002");
    expect(deltaSnap.diff?.added).toHaveLength(1);
    expect(deltaSnap.diff?.removedRefs).toEqual(["@u2", "@u3"]);

    // Defense-in-depth scrubbing when a buggy helper fails to redact a password field or leaks tokens
    const rawPassSnap = await bridge.snapshot({ windowId: "win_raw_pass_101" });
    const leakedPassNode = rawPassSnap.tree[0]?.children?.[2];
    const leakedTokenNode = rawPassSnap.tree[0]?.children?.[1];
    expect(leakedPassNode?.isPassword).toBe(true);
    expect(leakedPassNode?.value).toBe(DESKTOP_CUA_PASSWORD_REDACTED);
    expect(rawPassSnap.redactedPasswordCount).toBeGreaterThanOrEqual(1);
    expect(leakedTokenNode?.name).not.toContain("eyJhbGci");
    expect(leakedTokenNode?.value).not.toContain("ghp_1234567890abcdef123456");

    // Screenshot clamps requested maxWidth (1920) down to policy.maxScreenshotWidth (960)
    const shot = await bridge.screenshot({ windowId: "win_macos_4210_101", annotated: true, maxWidth: 1920 });
    expect(shot.screenshotId).toBe("shot_001");
    expect(shot.mimeType).toBe("image/jpeg");
    const lastShotTrace = readTrace(tracePath)
      .filter((t) => t.kind === "rpc" && t.method === "screenshot")
      .at(-1);
    expect(lastShotTrace?.params?.maxWidth).toBe(960);

    // Oversized screenshot (> 4 MiB) rejected
    await expect(bridge.screenshot({ windowId: "win_oversized_shot" })).rejects.toMatchObject({
      name: "DesktopCuaError",
      code: "HELPER_UNAVAILABLE",
    });

    // Actions default focusPolicy to policy.defaultFocusPolicy
    const clickRes = await bridge.action({
      windowId: "win_macos_4210_101",
      action: "click",
      target: "@u1",
      snapshotId: "snap_001",
    });
    expect(clickRes).toMatchObject({ ok: true, action: "click", tierUsed: "a11y_semantic" });
    const lastActionTrace = readTrace(tracePath)
      .filter((t) => t.kind === "rpc" && t.method === "action")
      .at(-1);
    expect(lastActionTrace?.params?.focusPolicy).toBe("background_only");

    // click via image_px & press_key
    const pxRes = await bridge.action({
      windowId: "win_macos_4210_101",
      action: "click",
      point: { x: 320, y: 180, space: "image_px", screenshotId: "shot_001" },
    });
    expect(pxRes).toMatchObject({ ok: true, tierUsed: "background_event" });

    const keyRes = await bridge.action({
      windowId: "win_macos_4210_101",
      action: "press_key",
      keys: ["Meta", "s"],
    });
    expect(keyRes).toMatchObject({ ok: true, action: "press_key" });

    // Direct unit check on scrubDesktopCuaSnapshot diff redaction
    const scrubbedManual = scrubDesktopCuaSnapshot({
      ...deltaSnap,
      diff: {
        baseSnapshotId: "snap_001",
        added: [],
        removedRefs: [],
        changed: [{ ref: "@pw", fields: { isPassword: true, value: "raw-pw-diff" } }],
      },
    });
    expect(scrubbedManual.diff?.changed[0]?.fields.value).toBe(DESKTOP_CUA_PASSWORD_REDACTED);
  }, 15_000);

  it("propagates STALE_ELEMENT_REF, DESKTOP_SESSION_LOCKED, ELEVATION_REQUIRED, APP_DENYLISTED, and PASSWORD_FIELD_BLOCKED (scrubbing sensitive text)", async () => {
    const dir = makeTempDir("errors");
    const helperScript = createMockHelperScript(dir);
    const tracePath = join(dir, "trace.jsonl");

    const bridge = new DesktopCuaBridge({
      policy: {
        enabled: true,
        mode: "allowlist_only",
        allowlistApps: [{ appId: "com.example.editor", allowWrite: true }],
      },
      helperCommand: {
        command: process.execPath,
        args: [helperScript, "--fixture", GOLDEN_FIXTURE_PATH, "--trace", tracePath],
      },
    });
    activeBridges.push(bridge);

    await expect(
      bridge.action({
        windowId: "win_macos_4210_101",
        action: "click",
        target: "@u9",
        snapshotId: "snap_001",
      }),
    ).rejects.toMatchObject({
      name: "DesktopCuaError",
      code: "STALE_ELEMENT_REF",
      retryable: true,
    });

    await expect(bridge.screenshot({ windowId: "win_locked_101" })).rejects.toMatchObject({
      name: "DesktopCuaError",
      code: "DESKTOP_SESSION_LOCKED",
      retryable: true,
    });

    await expect(
      bridge.action({
        windowId: "win_elev_204",
        action: "click",
        target: "@u1",
      }),
    ).rejects.toMatchObject({
      name: "DesktopCuaError",
      code: "ELEVATION_REQUIRED",
      retryable: false,
    });

    await expect(bridge.snapshot({ windowId: "win_helper_deny_301" })).rejects.toMatchObject({
      name: "DesktopCuaError",
      code: "APP_DENYLISTED",
    });

    // PASSWORD_FIELD_BLOCKED must scrub params.text AND any leaked tokens from message & details
    const secretTyped = "MyTopSecretPassphrase!987";
    let caught: unknown;
    try {
      await bridge.action({
        windowId: "win_macos_4210_101",
        action: "type_text",
        target: "@u3",
        snapshotId: "snap_001",
        text: secretTyped,
      });
    } catch (err) {
      caught = err;
    }
    expect(caught).toBeInstanceOf(DesktopCuaError);
    const cuaErr = caught as DesktopCuaError;
    expect(cuaErr.code).toBe("PASSWORD_FIELD_BLOCKED");
    expect(cuaErr.message).not.toContain(secretTyped);
    expect(JSON.stringify(cuaErr.details ?? {})).not.toContain(secretTyped);
    expect(JSON.stringify(cuaErr.details ?? {})).not.toContain("ghp_abcdef1234567890");
  }, 15_000);

  it("reuses persistent daemon, enforces withWindowLock ordering, evicts on idle & restarts cleanly, strips secrets from env, and disposes with zero orphan processes", async () => {
    const dir = makeTempDir("lifecycle");
    const helperScript = createMockHelperScript(dir);
    const tracePath = join(dir, "trace.jsonl");

    const prevEnv: Record<string, string | undefined> = {
      NOUS_API_TOKEN: process.env.NOUS_API_TOKEN,
      GITHUB_TOKEN: process.env.GITHUB_TOKEN,
      FEISHU_APP_SECRET: process.env.FEISHU_APP_SECRET,
      TELEGRAM_BOT_TOKEN: process.env.TELEGRAM_BOT_TOKEN,
    };
    process.env.NOUS_API_TOKEN = "nous_secret_token_should_not_leak";
    process.env.GITHUB_TOKEN = "ghp_secret_github_token_should_not_leak";
    process.env.FEISHU_APP_SECRET = "feishu_secret_should_not_leak";
    process.env.TELEGRAM_BOT_TOKEN = "123456:telegram_secret_should_not_leak";

    try {
      const bridge = new DesktopCuaBridge({
        policy: {
          enabled: true,
          mode: "allowlist_only",
          allowlistApps: [{ appId: "com.example.editor", allowWrite: true }],
        },
        idleEvictMs: 220,
        helperCommand: {
          command: process.execPath,
          args: [helperScript, "--fixture", GOLDEN_FIXTURE_PATH, "--trace", tracePath],
        },
      });
      activeBridges.push(bridge);

      // Multiple calls reuse the same persistent daemon PID
      await bridge.apps();
      const pid1 = bridge.getDaemonPid();
      expect(pid1).toBeTypeOf("number");
      expect(isProcessAlive(pid1!)).toBe(true);

      await bridge.windows();
      expect(bridge.getDaemonPid()).toBe(pid1);

      // Verify sanitizeSubprocessEnv() stripped secrets and cwd === os.tmpdir()
      const startupTrace = readTrace(tracePath).find((t) => t.kind === "startup");
      expect(startupTrace).toBeDefined();
      expect(startupTrace?.leakedSecrets).toEqual({});
      expect(realpathSync(startupTrace!.cwd)).toBe(realpathSync(tmpdir()));

      // Verify withWindowLock serializes concurrent actions on the same windowId
      const [r1, r2] = await Promise.all([
        bridge.action({ windowId: "win_macos_4210_101", action: "click", target: "@slow1" }),
        bridge.action({ windowId: "win_macos_4210_101", action: "click", target: "@slow2" }),
      ]);
      expect(r1.ok).toBe(true);
      expect(r2.ok).toBe(true);
      expect(bridge.getDaemonPid()).toBe(pid1);

      const slowTraces = readTrace(tracePath).filter(
        (t) => t.kind === "rpc" && t.method === "action" && (t.params?.target === "@slow1" || t.params?.target === "@slow2"),
      );
      expect(slowTraces).toHaveLength(2);
      expect(slowTraces[0]?.params?.target).toBe("@slow1");
      expect(slowTraces[1]?.params?.target).toBe("@slow2");
      // Second action must start at or after first action finished (strict FIFO lock)
      expect(slowTraces[1]!.startMs!).toBeGreaterThanOrEqual(slowTraces[0]!.endMs! - 5);

      // Wait for idle eviction (> 220ms) and verify process exited cleanly
      await new Promise((r) => setTimeout(r, 450));
      expect(bridge.getDaemonPid()).toBeNull();
      expect(isProcessAlive(pid1!)).toBe(false);

      // Next call transparently restarts a fresh daemon
      await bridge.apps();
      const pid2 = bridge.getDaemonPid();
      expect(pid2).toBeTypeOf("number");
      expect(pid2).not.toBe(pid1);
      expect(isProcessAlive(pid2!)).toBe(true);

      // dispose() terminates daemon cleanly with zero orphan process
      await bridge.dispose();
      expect(bridge.getDaemonPid()).toBeNull();
      expect(isProcessAlive(pid2!)).toBe(false);
    } finally {
      for (const [k, v] of Object.entries(prevEnv)) {
        if (v === undefined) delete process.env[k];
        else process.env[k] = v;
      }
    }
  }, 20_000);

  it("falls back to killProcessTree on hung shutdown, surfaces redacted stderr, and enforces bounded 3-crash restart backoff", async () => {
    const dir = makeTempDir("resilience");
    const helperScript = createMockHelperScript(dir);

    // 1. Hung shutdown fallback to killProcessTree + await close
    const hungBridge = new DesktopCuaBridge({
      policy: { enabled: true, mode: "allowlist_with_l2" },
      helperCommand: {
        command: process.execPath,
        args: [helperScript, "--fixture", GOLDEN_FIXTURE_PATH, "--hang-shutdown"],
      },
    });
    activeBridges.push(hungBridge);

    await hungBridge.apps();
    const hungPid = hungBridge.getDaemonPid();
    expect(hungPid).toBeTypeOf("number");
    expect(isProcessAlive(hungPid!)).toBe(true);

    await hungBridge.dispose();
    expect(hungBridge.getDaemonPid()).toBeNull();
    expect(isProcessAlive(hungPid!)).toBe(false);

    // 2. Bounded restart backoff (max 3 consecutive crashes within 30s -> 4th call tripped without spawning)
    //    Also verify stderr diagnostic is included and secret tokens in stderr are redacted!
    const crashTrace = join(dir, "crash-trace.jsonl");
    const crashBridge = new DesktopCuaBridge({
      policy: { enabled: true, mode: "allowlist_with_l2" },
      helperCommand: {
        command: process.execPath,
        args: [
          helperScript,
          "--fixture",
          GOLDEN_FIXTURE_PATH,
          "--trace",
          crashTrace,
          "--crash-immediately",
        ],
      },
    });
    activeBridges.push(crashBridge);

    for (let attempt = 0; attempt < 3; attempt++) {
      let caught: unknown;
      try {
        await crashBridge.apps();
      } catch (err) {
        caught = err;
      }
      expect(caught).toBeInstanceOf(DesktopCuaError);
      const cuaErr = caught as DesktopCuaError;
      expect(cuaErr.code).toBe("HELPER_UNAVAILABLE");
      expect(cuaErr.message).toContain("simulated helper crash detail");
      expect(cuaErr.message).not.toContain("ghp_crashsecret1234567890");
    }
    const startupsAfter3 = readTrace(crashTrace).filter((t) => t.kind === "startup").length;
    expect(startupsAfter3).toBe(3);

    // 4th attempt must immediately trip circuit breaker without spawning a 4th process
    await expect(crashBridge.apps()).rejects.toMatchObject({
      name: "DesktopCuaError",
      code: "HELPER_UNAVAILABLE",
      message: expect.stringContaining("3 consecutive times"),
    });
    expect(readTrace(crashTrace).filter((t) => t.kind === "startup").length).toBe(3);
  }, 20_000);

  it("keeps resolveProfileDesktopCuaSocketPath <= 96 bytes on POSIX for 120-char profileRootDirs while isolating profiles", () => {
    const shortRoot = "/tmp/p1";
    const shortPath = resolveProfileDesktopCuaSocketPath(shortRoot, { platform: "darwin" });
    expect(Buffer.byteLength(shortPath, "utf8")).toBeLessThanOrEqual(96);

    const longPrefix = "/var/folders/xx/abcdefghijklmnopqrstuvwxyz0123456789/T/nous-profiles-very-long-base-directory-path";
    const longWorkRoot = `${longPrefix}/profile-work-instance`;
    const longHomeRoot = `${longPrefix}/profile-home-instance`;
    expect(longWorkRoot.length).toBeGreaterThanOrEqual(120);
    expect(longHomeRoot.length).toBeGreaterThanOrEqual(120);

    for (const platform of ["darwin", "linux"] as const) {
      const workSock = resolveProfileDesktopCuaSocketPath(longWorkRoot, { platform });
      const homeSock = resolveProfileDesktopCuaSocketPath(longHomeRoot, { platform });
      expect(Buffer.byteLength(workSock, "utf8")).toBeLessThanOrEqual(96);
      expect(Buffer.byteLength(homeSock, "utf8")).toBeLessThanOrEqual(96);
      expect(workSock).not.toBe(homeSock);
      expect(workSock).toBe(resolveProfileDesktopCuaSocketPath(longWorkRoot, { platform }));
      expect(workSock).toMatch(/^\/tmp\/nous-cua-[a-f0-9]{12}\/cua\.sock$/);
    }
  });

  it("supports per-profile 0700/0600 Unix socket transport with bearer auth handshake and redacted crash stderr on POSIX", async (ctx) => {
    if (process.platform === "win32") ctx.skip();

    // Exercise a deep >120-char profileRootDir so macOS 104-byte sun_path fallback is exercised live!
    const baseDir = makeTempDir("sock");
    const deepProfileDir = join(
      baseDir,
      "very-long-profile-segment-alpha-0123456789",
      "very-long-profile-segment-beta-0123456789",
      "work-profile",
    );
    mkdirSync(deepProfileDir, { recursive: true });
    const helperScript = createMockHelperScript(baseDir);
    const socketPath = resolveProfileDesktopCuaSocketPath(deepProfileDir);
    expect(Buffer.byteLength(socketPath, "utf8")).toBeLessThanOrEqual(96);
    cleanupDirs.push(dirname(socketPath));

    const token = "test_socket_bearer_token_abc123";

    const bridge = new DesktopCuaBridge({
      policy: { enabled: true, mode: "allowlist_with_l2" },
      profileRootDir: deepProfileDir,
      helperCommand: {
        command: process.execPath,
        args: [
          helperScript,
          "--fixture",
          GOLDEN_FIXTURE_PATH,
          "--socket",
          socketPath,
          "--expect-token",
          token,
        ],
        socketPath,
        socketToken: token,
      },
    });
    activeBridges.push(bridge);

    expect(bridge.getProfileRootDir()).toBe(deepProfileDir);
    const apps = await bridge.apps();
    expect(apps.apps).toHaveLength(1);
    const pid = bridge.getDaemonPid();
    expect(pid).toBeTypeOf("number");

    // Verify 0700 socket dir and 0600 socket file permissions
    expect(statSync(dirname(socketPath)).mode & 0o777).toBe(0o700);
    expect(statSync(socketPath).mode & 0o777).toBe(0o600);

    // Wrong bearer token connecting to the same running socket must fail with PERMISSION_DENIED
    const badBridge = new DesktopCuaBridge({
      policy: { enabled: true, mode: "allowlist_with_l2" },
      helperCommand: {
        command: "",
        socketPath,
        socketToken: "wrong-token",
      },
    });
    activeBridges.push(badBridge);
    await expect(badBridge.apps()).rejects.toMatchObject({
      name: "DesktopCuaError",
      code: "PERMISSION_DENIED",
    });

    await bridge.dispose();
    expect(isProcessAlive(pid!)).toBe(false);

    // Socket helper startup crash must surface redacted stderr (stripping both socketToken and secret tokens)
    const crashSocketPath = resolveProfileDesktopCuaSocketPath(join(deepProfileDir, "crash-profile"));
    cleanupDirs.push(dirname(crashSocketPath));
    const secretSocketToken = "super_secret_socket_token_xyz987";
    const crashingSocketBridge = new DesktopCuaBridge({
      policy: { enabled: true, mode: "allowlist_with_l2" },
      helperCommand: {
        command: process.execPath,
        args: [
          helperScript,
          "--fixture",
          GOLDEN_FIXTURE_PATH,
          "--socket",
          crashSocketPath,
          "--expect-token",
          secretSocketToken,
          "--crash-immediately",
        ],
        socketPath: crashSocketPath,
        socketToken: secretSocketToken,
      },
    });
    activeBridges.push(crashingSocketBridge);

    let crashErr: unknown;
    try {
      await crashingSocketBridge.apps();
    } catch (err) {
      crashErr = err;
    }
    expect(crashErr).toBeInstanceOf(DesktopCuaError);
    const cuaCrashErr = crashErr as DesktopCuaError;
    expect(cuaCrashErr.code).toBe("HELPER_UNAVAILABLE");
    expect(cuaCrashErr.message).toContain("simulated helper crash detail");
    expect(cuaCrashErr.message).not.toContain(secretSocketToken);
    expect(cuaCrashErr.message).not.toContain("ghp_crashsecret1234567890");
  }, 20_000);

  it("populates capabilities.desktopCua in runDoctor() cleanly and probes statelessly", async () => {
    // 1. Default runDoctor() on current host never errors and populates capabilities.desktopCua
    const defaultReport = await runDoctor({
      manifestPath: join(REPO_ROOT, "binary-manifest.json"),
    });
    expect(defaultReport.healthy).toBe(true);
    expect(defaultReport.capabilities.desktopCua).toBeDefined();
    expect(defaultReport.checks.find((c) => c.name === "desktop-cua")).toBeDefined();

    if (process.platform === "linux") {
      expect(defaultReport.capabilities.desktopCua?.provider).toBe("linux-atspi");

      // Explicitly missing Linux helper -> clear unavailable diagnostic & install hint
      const missingLinuxReport = await runDoctor({
        manifestPath: join(REPO_ROOT, "binary-manifest.json"),
        desktopCuaHelperPath: null,
      });
      expect(missingLinuxReport.capabilities.desktopCua).toEqual({
        available: false,
        provider: "linux-atspi",
        backgroundInput: false,
        unavailableReason: "HELPER_UNAVAILABLE",
      });
      const linuxCheck = missingLinuxReport.checks.find((c) => c.name === "desktop-cua");
      expect(linuxCheck?.status).toBe("warn");
      expect(linuxCheck?.note).toContain("nous-cua-linux");

      // Installed Linux helper -> status "ok" and helper version reported
      const linuxDir = makeTempDir("doctor-linux");
      const mockLinuxBin = join(linuxDir, "nous-cua-linux");
      writeFileSync(
        mockLinuxBin,
        `#!/usr/bin/env bash\necho '{"available":true,"provider":"linux-atspi","backgroundInput":true,"helperVersion":"0.7.5","responsibleProcess":"nous-cua-linux","sessionState":"active"}'\n`,
        "utf8",
      );
      chmodSync(mockLinuxBin, 0o755);
      const healthyLinuxReport = await runDoctor({
        manifestPath: join(REPO_ROOT, "binary-manifest.json"),
        desktopCuaHelperPath: mockLinuxBin,
      });
      expect(healthyLinuxReport.capabilities.desktopCua).toMatchObject({
        available: true,
        provider: "linux-atspi",
        helperVersion: "0.7.5",
      });
      expect(healthyLinuxReport.checks.find((c) => c.name === "desktop-cua")).toMatchObject({
        status: "ok",
        detectedVersion: "0.7.5",
        path: mockLinuxBin,
      });
    }

    // 2. Stateless probe with explicit mock helper script reports available capabilities without lingering daemon
    const dir = makeTempDir("doctor");
    const helperScript = createMockHelperScript(dir);
    const tracePath = join(dir, "probe-trace.jsonl");

    const probed = await probeDesktopCuaCapabilities({
      helperCommand: {
        command: process.execPath,
        args: [helperScript, "--fixture", GOLDEN_FIXTURE_PATH, "--trace", tracePath],
      },
    });
    expect(probed).toMatchObject({
      available: true,
      provider: "macos-ax",
      backgroundInput: true,
      helperVersion: "0.7.4",
      sessionState: "active",
    });

    const probeEntries = readTrace(tracePath);
    expect(probeEntries).toHaveLength(1);
    expect(probeEntries[0]?.kind).toBe("probe");
    expect(isProcessAlive(probeEntries[0]!.pid)).toBe(false);
  }, 25_000);

  it("detects macOS .app bundles, builds LaunchServices open -g -n -a args, and keeps bare binaries on direct spawn", () => {
    expect(
      extractMacOsAppBundlePath(
        "/Users/example/.nous/tools/NousCuaHelper.app/Contents/MacOS/nous-cua-macos",
      ),
    ).toBe("/Users/example/.nous/tools/NousCuaHelper.app");
    expect(
      extractMacOsAppBundlePath(
        "/Applications/Nous.app/Contents/Helpers/NousCuaHelper.app/Contents/MacOS/nous-cua-macos",
      ),
    ).toBe("/Applications/Nous.app/Contents/Helpers/NousCuaHelper.app");
    expect(extractMacOsAppBundlePath("/Users/example/.local/bin/nous-cua-macos")).toBeNull();
    expect(extractMacOsAppBundlePath("C:\\Users\\example\\.nous\\tools\\nous-cua-win.exe")).toBeNull();
    expect(extractMacOsAppBundlePath("/tmp/.app/Contents/MacOS/bin")).toBeNull();

    const spec = buildMacOsLaunchServicesSpec({
      appBundlePath: "/Users/example/.nous/tools/NousCuaHelper.app",
      socketPath: "/tmp/nous-cua-abc123/cua.sock",
      socketTokenFile: "/tmp/nous-cua-abc123/helper-4242.token",
      parentPid: 4242,
    });
    expect(spec).toEqual({
      command: "/usr/bin/open",
      appBundlePath: "/Users/example/.nous/tools/NousCuaHelper.app",
      args: [
        "-g",
        "-n",
        "-a",
        "/Users/example/.nous/tools/NousCuaHelper.app",
        "--args",
        "--socket",
        "/tmp/nous-cua-abc123/cua.sock",
        "--token-file",
        "/tmp/nous-cua-abc123/helper-4242.token",
        "--parent-pid",
        "4242",
      ],
    });
    expect(spec.args).not.toContain("--token");
  });

  it("launches macOS .app bundles via LaunchServices socket transport (both daemon & probe), captures helper PID, scrubs tokens, and cleans up without orphans", async (ctx) => {
    if (process.platform === "win32") ctx.skip();

    const dir = makeTempDir("macos-ls");
    const mockHelperScript = createMockHelperScript(dir);
    const tracePath = join(dir, "ls-trace.jsonl");
    const openLogPath = join(dir, "open-invocations.jsonl");

    // Create a simulated NousCuaHelper.app/Contents/MacOS/nous-cua-macos bundle executable
    const appBundlePath = join(dir, "NousCuaHelper.app");
    const bundleExePath = join(appBundlePath, "Contents", "MacOS", "nous-cua-macos");
    mkdirSync(dirname(bundleExePath), { recursive: true });
    writeFileSync(
      bundleExePath,
      `#!/usr/bin/env bash\nexec "${process.execPath}" "${mockHelperScript}" --fixture "${GOLDEN_FIXTURE_PATH}" --trace "${tracePath}" "$@"\n`,
      "utf8",
    );
    chmodSync(bundleExePath, 0o755);

    // Mock `/usr/bin/open` script: validates `-g -n -a <appBundle> --args ...`, spawns the bundle
    // executable detached in the background (with small delay), and exits 0 immediately like macOS LaunchServices.
    const mockOpenPath = join(dir, "mock-open.sh");
    const mockOpenJs = join(dir, "mock-open.mjs");
    writeFileSync(
      mockOpenJs,
      `import { appendFileSync, statSync } from "node:fs";
import { spawn } from "node:child_process";
import { join } from "node:path";

const argv = process.argv.slice(2);
const tfIdx = argv.indexOf("--token-file");
const tokenFilePath = tfIdx >= 0 ? argv[tfIdx + 1] : null;
const tokenFileMode = tokenFilePath ? statSync(tokenFilePath).mode & 0o777 : null;
appendFileSync(${JSON.stringify(openLogPath)}, JSON.stringify({ pid: process.pid, argv, tokenFilePath, tokenFileMode }) + "\\n");

const aIdx = argv.indexOf("-a");
const argsIdx = argv.indexOf("--args");
if (aIdx < 0 || argsIdx < 0 || !argv[aIdx + 1]) {
  process.stderr.write("mock-open missing -a or --args\\n");
  process.exit(2);
}
const bundleDir = argv[aIdx + 1];
const helperArgs = argv.slice(argsIdx + 1);
const exe = join(bundleDir, "Contents", "MacOS", "nous-cua-macos");
const child = spawn(exe, helperArgs, { detached: true, stdio: "ignore" });
child.unref();
process.exit(0);
`,
      "utf8",
    );
    writeFileSync(
      mockOpenPath,
      `#!/usr/bin/env bash\nexec "${process.execPath}" "${mockOpenJs}" "$@"\n`,
      "utf8",
    );
    chmodSync(mockOpenPath, 0o755);

    // 1. Stateless probe on macOS `.app` bundle uses LaunchServices socket probe & leaves zero orphan helper!
    const probed = await probeDesktopCuaCapabilities({
      platform: "darwin",
      helperPath: bundleExePath,
      macOsOpenCommand: mockOpenPath,
      timeoutMs: 6_000,
    });
    expect(probed).toMatchObject({
      available: true,
      provider: "macos-ax",
      backgroundInput: true,
      helperPath: appBundlePath,
    });

    const probeOpenLogs = readFileSync(openLogPath, "utf8")
      .trim()
      .split("\n")
      .map(
        (l) =>
          JSON.parse(l) as {
            pid: number;
            argv: string[];
            tokenFilePath: string | null;
            tokenFileMode: number | null;
          },
      );
    expect(probeOpenLogs).toHaveLength(1);
    expect(probeOpenLogs[0]!.argv.slice(0, 5)).toEqual(["-g", "-n", "-a", appBundlePath, "--args"]);
    expect(probeOpenLogs[0]!.argv).toContain("--socket");
    expect(probeOpenLogs[0]!.argv).toContain("--token-file");
    expect(probeOpenLogs[0]!.argv).not.toContain("--token");
    expect(probeOpenLogs[0]!.argv).toContain("--parent-pid");
    expect(probeOpenLogs[0]!.tokenFileMode).toBe(0o600);
    expect(probeOpenLogs[0]!.tokenFilePath).toBeTruthy();
    expect(existsSync(probeOpenLogs[0]!.tokenFilePath!)).toBe(false);

    const afterProbeTrace = readTrace(tracePath);
    const probeHelperPid = afterProbeTrace[0]?.pid;
    expect(probeHelperPid).toBeTypeOf("number");
    await new Promise((r) => setTimeout(r, 80));
    expect(isProcessAlive(probeHelperPid!)).toBe(false);

    // 2. Persistent DesktopCuaBridge on macOS `.app` bundle launches via LaunchServices, captures helper PID via ping,
    // reuses the running socket for capabilities(), and shuts down cleanly without leaving an orphan helper.
    const profileDir = join(dir, "profile-work");
    mkdirSync(profileDir, { recursive: true });
    const bridge = new DesktopCuaBridge({
      policy: { enabled: true, mode: "allowlist_with_l2" },
      platform: "darwin",
      profileRootDir: profileDir,
      helperPath: bundleExePath,
      macOsOpenCommand: mockOpenPath,
    });
    activeBridges.push(bridge);

    const apps = await bridge.apps();
    expect(apps.apps).toHaveLength(1);
    const daemonPid = bridge.getDaemonPid();
    expect(daemonPid).toBeTypeOf("number");

    const openLogsAfterStart = readFileSync(openLogPath, "utf8")
      .trim()
      .split("\n")
      .map((l) => JSON.parse(l) as { pid: number; argv: string[] });
    expect(openLogsAfterStart).toHaveLength(2);
    // Helper PID must be the actual helper process, NOT the exited `/usr/bin/open` PID!
    expect(daemonPid).not.toBe(openLogsAfterStart[1]!.pid);
    expect(isProcessAlive(daemonPid!)).toBe(true);

    // Querying capabilities on an active daemon reuses the socket (no 3rd `open` invocation!)
    const liveCaps = await bridge.capabilities();
    expect(liveCaps).toMatchObject({
      available: true,
      provider: "macos-ax",
      helperPath: appBundlePath,
    });
    const openLogsAfterCaps = readFileSync(openLogPath, "utf8").trim().split("\n");
    expect(openLogsAfterCaps).toHaveLength(2);

    await bridge.dispose();
    await new Promise((r) => setTimeout(r, 80));
    expect(bridge.getDaemonPid()).toBeNull();
    expect(isProcessAlive(daemonPid!)).toBe(false);
    // Verify any `/tmp/nous-cua-*` fallback socket dir created for `profileDir` was cleaned up
    const resolvedFallbackDir = dirname(resolveProfileDesktopCuaSocketPath(profileDir, { platform: "darwin" }));
    if (/^\/tmp\/nous-cua-[a-f0-9]{12}$/.test(resolvedFallbackDir)) {
      expect(existsSync(resolvedFallbackDir)).toBe(false);
    }

    // 3. Failing LaunchServices launcher never sees raw token in argv and cleans up single-use token file!
    const failingOpenPath = join(dir, "mock-open-fail.sh");
    const failArgvPath = join(dir, "fail-open-argv.txt");
    writeFileSync(
      failingOpenPath,
      `#!/usr/bin/env bash\nprintf '%s\\n' "$*" > "${failArgvPath}"\necho "LSOpenURLsWithRole failed args: $*" >&2\nexit 1\n`,
      "utf8",
    );
    chmodSync(failingOpenPath, 0o755);

    const failSocketDir = join(dir, "fail-sock-dir");
    const failBridge = new DesktopCuaBridge({
      policy: { enabled: true, mode: "allowlist_with_l2" },
      platform: "darwin",
      helperCommand: {
        command: bundleExePath,
        socketPath: join(failSocketDir, "fail.sock"),
        socketToken: "tok_never_leak_launchservices_999",
      },
      macOsOpenCommand: failingOpenPath,
    });
    activeBridges.push(failBridge);

    let failErr: unknown;
    try {
      await failBridge.apps();
    } catch (err) {
      failErr = err;
    }
    expect(failErr).toBeInstanceOf(DesktopCuaError);
    expect((failErr as DesktopCuaError).code).toBe("HELPER_UNAVAILABLE");
    expect((failErr as DesktopCuaError).message).not.toContain("tok_never_leak_launchservices_999");
    const recordedFailArgv = readFileSync(failArgvPath, "utf8");
    expect(recordedFailArgv).toContain("--token-file");
    expect(recordedFailArgv).not.toContain("--token ");
    expect(recordedFailArgv).not.toContain("tok_never_leak_launchservices_999");
    expect(readdirSync(failSocketDir).filter((f) => f.endsWith(".token"))).toEqual([]);

    // 3b. Auth failure where helper leaves token file untouched -> DesktopCuaBridge still cleans it up!
    const authFailDir = join(dir, "auth-fail-sock-dir");
    const authRejectHelperJs = join(dir, "auth-reject-helper.mjs");
    const authRejectBundlePath = join(dir, "AuthRejectHelper.app");
    const authRejectExePath = join(authRejectBundlePath, "Contents", "MacOS", "nous-cua-macos");
    mkdirSync(dirname(authRejectExePath), { recursive: true });
    writeFileSync(
      authRejectHelperJs,
      `import { createServer } from "node:net";
import { rmSync } from "node:fs";
const argv = process.argv.slice(2);
const sockPath = argv[argv.indexOf("--socket") + 1];
try { rmSync(sockPath, { force: true }); } catch {}
const server = createServer((sock) => {
  let buf = "";
  sock.setEncoding("utf8");
  sock.on("data", (chunk) => {
    buf += chunk;
    if (buf.includes("\\n")) {
      const req = JSON.parse(buf.trim());
      sock.write(JSON.stringify({ jsonrpc: "2.0", id: req.id, error: { code: -32001, message: "bad token" } }) + "\\n");
      sock.end();
      server.close(() => process.exit(0));
    }
  });
});
server.listen(sockPath);
`,
      "utf8",
    );
    writeFileSync(
      authRejectExePath,
      `#!/usr/bin/env bash\nexec "${process.execPath}" "${authRejectHelperJs}" "$@"\n`,
      "utf8",
    );
    chmodSync(authRejectExePath, 0o755);

    const authFailBridge = new DesktopCuaBridge({
      policy: { enabled: true, mode: "allowlist_with_l2" },
      platform: "darwin",
      helperCommand: {
        command: authRejectExePath,
        socketPath: join(authFailDir, "auth-fail.sock"),
        socketToken: "tok_auth_fail_cleanup_777",
      },
      macOsOpenCommand: mockOpenPath,
    });
    activeBridges.push(authFailBridge);
    await expect(authFailBridge.apps()).rejects.toThrow(/bad token|authentication failed/i);
    expect(readdirSync(authFailDir).filter((f) => f.endsWith(".token"))).toEqual([]);

    // 4. Bare non-bundle executable on darwin falls back to direct stdio/probe spawn without invoking `open`
    const bareBin = join(dir, "nous-cua-macos");
    writeFileSync(
      bareBin,
      `#!/usr/bin/env bash\nexec "${process.execPath}" "${mockHelperScript}" --fixture "${GOLDEN_FIXTURE_PATH}" "$@"\n`,
      "utf8",
    );
    chmodSync(bareBin, 0o755);
    const bareProbe = await probeDesktopCuaCapabilities({
      platform: "darwin",
      helperPath: bareBin,
      macOsOpenCommand: failingOpenPath, // would fail if open were invoked!
    });
    expect(bareProbe).toMatchObject({
      available: true,
      provider: "macos-ax",
      helperPath: bareBin,
    });
  }, 25_000);

  it("terminates wedged LaunchServices macOS .app helper PIDs on RPC timeout/recycle and dispose without leaving orphans", async (ctx) => {
    if (process.platform === "win32") ctx.skip();

    const dir = makeTempDir("desktop-cua-ls-timeout-");
    const appBundlePath = join(dir, "NousCuaHelper.app");
    const bundleMacOsDir = join(appBundlePath, "Contents", "MacOS");
    mkdirSync(bundleMacOsDir, { recursive: true });
    const bundleExePath = join(bundleMacOsDir, "nous-cua-macos");
    const pidLogPath = join(dir, "helper-pids.log");

    // Mock socket helper that reports its PID in `auth` & `ping`, serves `apps`,
    // and intentionally hangs on `windows` (simulating a wedged macOS helper) while keeping
    // the process alive even after socket close until terminated by killProcessTree!
    const wedgingHelperJs = join(dir, "wedging-helper.mjs");
    writeFileSync(
      wedgingHelperJs,
      `
import { createServer } from "node:net";
import { appendFileSync, readFileSync, rmSync } from "node:fs";
const argv = process.argv.slice(2);
const sockPath = argv[argv.indexOf("--socket") + 1];
const tokenFileIdx = argv.indexOf("--token-file");
let token;
if (tokenFileIdx >= 0 && argv[tokenFileIdx + 1]) {
  const tokenFilePath = argv[tokenFileIdx + 1];
  try {
    token = readFileSync(tokenFilePath, "utf8").trim();
  } finally {
    try { rmSync(tokenFilePath, { force: true }); } catch {}
  }
} else {
  token = argv[argv.indexOf("--token") + 1];
}
appendFileSync(${JSON.stringify(pidLogPath)}, String(process.pid) + "\\n");
try { rmSync(sockPath, { force: true }); } catch {}
const server = createServer((sock) => {
  let buf = "";
  sock.setEncoding("utf8");
  sock.on("data", (chunk) => {
    buf += chunk;
    let idx;
    while ((idx = buf.indexOf("\\n")) !== -1) {
      const line = buf.slice(0, idx).trim();
      buf = buf.slice(idx + 1);
      if (!line) continue;
      const req = JSON.parse(line);
      if (req.method === "auth") {
        if (req.params?.token !== token) {
          sock.write(JSON.stringify({ jsonrpc: "2.0", id: req.id, error: { code: -32001, message: "bad token" } }) + "\\n");
          sock.end();
          return;
        }
        sock.write(JSON.stringify({ jsonrpc: "2.0", id: req.id, result: { ok: true, pid: process.pid } }) + "\\n");
      } else if (req.method === "ping") {
        sock.write(JSON.stringify({ jsonrpc: "2.0", id: req.id, result: { ok: true, pid: process.pid } }) + "\\n");
      } else if (req.method === "apps") {
        sock.write(JSON.stringify({ jsonrpc: "2.0", id: req.id, result: { apps: [] } }) + "\\n");
      } else if (req.method === "windows") {
        // Intentionally hang (never reply) to trigger RPC timeout + daemon recycle
      } else if (req.method === "shutdown") {
        // Ignore shutdown on purpose to ensure stopDaemon falls back to killProcessTree
      }
    }
  });
});
server.listen(sockPath);
// Keep process alive even if client closes socket (mirrors UnixSocketServer accept loop)
setInterval(() => {}, 10_000);
`,
      "utf8",
    );
    writeFileSync(
      bundleExePath,
      `#!/usr/bin/env bash\nexec "${process.execPath}" "${wedgingHelperJs}" "$@"\n`,
      "utf8",
    );
    chmodSync(bundleExePath, 0o755);

    const mockOpenJs = join(dir, "mock-open-wedge.mjs");
    const mockOpenPath = join(dir, "mock-open-wedge.sh");
    writeFileSync(
      mockOpenJs,
      `
import { spawn } from "node:child_process";
import { join } from "node:path";
const argv = process.argv.slice(2);
const bundleDir = argv[argv.indexOf("-a") + 1];
const helperArgs = argv.slice(argv.indexOf("--args") + 1);
const child = spawn(join(bundleDir, "Contents", "MacOS", "nous-cua-macos"), helperArgs, {
  detached: true,
  stdio: "ignore",
});
child.unref();
process.exit(0);
`,
      "utf8",
    );
    writeFileSync(
      mockOpenPath,
      `#!/usr/bin/env bash\nexec "${process.execPath}" "${mockOpenJs}" "$@"\n`,
      "utf8",
    );
    chmodSync(mockOpenPath, 0o755);

    const bridge = new DesktopCuaBridge({
      policy: { enabled: true, mode: "allowlist_with_l2" },
      platform: "darwin",
      helperPath: bundleExePath,
      macOsOpenCommand: mockOpenPath,
      requestTimeoutMs: 300,
    });
    activeBridges.push(bridge);

    // 1. Start helper via LaunchServices and verify PID captured immediately from `auth`
    expect((await bridge.apps()).apps).toEqual([]);
    const firstPid = bridge.getDaemonPid();
    expect(firstPid).toBeTypeOf("number");
    expect(isProcessAlive(firstPid!)).toBe(true);

    // 2. Trigger RPC timeout on `windows` -> must recycle & kill first LaunchServices PID!
    await expect(bridge.windows()).rejects.toThrow(/timed out/i);

    // Wait for async timeout stopDaemon cleanup, then spawn a fresh helper via `apps()`
    const appsAfterRecycle = await bridge.apps();
    expect(appsAfterRecycle.apps).toEqual([]);
    const secondPid = bridge.getDaemonPid();
    expect(secondPid).toBeTypeOf("number");
    expect(secondPid).not.toBe(firstPid);
    expect(isProcessAlive(firstPid!)).toBe(false);
    expect(isProcessAlive(secondPid!)).toBe(true);

    // 3. Dispose bridge (even though mock ignores `shutdown`) -> must kill second LaunchServices PID!
    await bridge.dispose();
    expect(bridge.getDaemonPid()).toBeNull();
    expect(isProcessAlive(secondPid!)).toBe(false);

    // Every spawned helper PID must be terminated
    const allPids = readFileSync(pidLogPath, "utf8")
      .trim()
      .split("\n")
      .map((s) => Number(s))
      .filter((n) => Number.isInteger(n) && n > 0);
    expect(allPids).toHaveLength(2);
    for (const pid of allPids) {
      expect(isProcessAlive(pid)).toBe(false);
    }
  }, 20_000);
});
