import { MessageChannel, Worker, type MessagePort as WorkerMessagePort } from "node:worker_threads";
import { sleepAbortable } from "./desktop-cua-script-runner.js";
import { MobileCuaError } from "./mobile-cua-error.js";

export const DEFAULT_MOBILE_CUA_SCRIPT_MAX_OPS = 40;
export const MAX_MOBILE_CUA_SCRIPT_MAX_OPS = 80;
export const DEFAULT_MOBILE_CUA_SCRIPT_TIMEOUT_MS = 25_000;
export const MAX_MOBILE_CUA_SCRIPT_TIMEOUT_MS = 60_000;
export const MAX_MOBILE_CUA_SCRIPT_SLEEP_MS = 5_000;
export const MAX_MOBILE_CUA_SCRIPT_LOG_ENTRIES = 64;
export const MAX_MOBILE_CUA_SCRIPT_LOG_BYTES = 16 * 1024;
export const MAX_MOBILE_CUA_SCRIPT_RESULT_BYTES = 64 * 1024;
export const DEFAULT_MOBILE_CUA_REPL_IDLE_TTL_MS = 3 * 60 * 1_000;
export const DEFAULT_MOBILE_CUA_REPL_MAX_WORKERS = 8;

export const ALLOWED_MOBILE_CUA_SCRIPT_OPS = [
  "snapshot",
  "lastSnapshot",
  "find",
  "exists",
  "waitFor",
  "waitForGone",
  "waitForApp",
  "waitForIdle",
  "tap",
  "doubleTap",
  "longPress",
  "tapMatch",
  "swipe",
  "scrollUntil",
  "typeText",
  "pressKey",
  "back",
  "home",
  "launchApp",
  "stopApp",
  "openUrl",
  "foregroundApp",
  "assert",
  "assertVisible",
  "assertGone",
  "assertForegroundApp",
  "screenshot",
  "sleep",
] as const;

export type MobileCuaScriptOpName = (typeof ALLOWED_MOBILE_CUA_SCRIPT_OPS)[number];

const ALLOWED_OP_SET = new Set<string>(ALLOWED_MOBILE_CUA_SCRIPT_OPS);
const DANGEROUS_OBJECT_KEYS = new Set<string>(["__proto__", "constructor", "prototype"]);
const RESERVED_REPL_BINDING_NAMES = new Set<string>([
  "dev",
  "log",
  "console",
  "state",
  "globalThis",
  "WebAssembly",
  "__proto__",
  "constructor",
  "prototype",
]);

/**
 * Structured non-security script execution error carrying captured logs, op counts, and failed op
 * so `MobileCuaBridge.script()` can return a `cua_repl`-grade partial-failure payload while direct
 * callers of `runSandboxedMobileCuaScript` still receive a normal rejected Error.
 */
export class MobileCuaScriptExecutionError extends Error {
  public readonly errorMessage: string;
  public readonly logs: string[];
  public readonly opsExecuted: number;
  public readonly durationMs: number;
  public readonly failedOp?: string;

  constructor(opts: {
    message: string;
    errorMessage: string;
    logs: string[];
    opsExecuted: number;
    durationMs: number;
    failedOp?: string;
  }) {
    super(opts.message);
    this.name = "MobileCuaScriptExecutionError";
    this.errorMessage = opts.errorMessage;
    this.logs = opts.logs;
    this.opsExecuted = opts.opsExecuted;
    this.durationMs = opts.durationMs;
    if (opts.failedOp !== undefined) {
      this.failedOp = opts.failedOp;
    }
  }
}

export interface MobileCuaScriptRunnerHost {
  /** Execute one allowlisted single-device op with an abort signal and remaining time budget. */
  executeOp(
    op: Exclude<MobileCuaScriptOpName, "sleep">,
    args: unknown[],
    opts: { signal: AbortSignal; remainingMs: number },
  ): Promise<unknown>;
  /** Redact secrets and any raw typed inputs from logs, serialized return values, and errors. */
  redactText(text: string): string;
  /**
   * Optional classifier for fatal security/policy/device errors (e.g. `APP_DENYLISTED`,
   * `DEVICE_DENYLISTED`, `PASSWORD_FIELD_BLOCKED`, `REAL_DEVICE_NOT_ALLOWED`, `DEVICE_OFFLINE`)
   * that MUST immediately terminate the script rather than allowing user code to swallow them.
   */
  isFatalSecurityError?(err: unknown): boolean;
}

export interface MobileCuaScriptRunOptions {
  script: string;
  maxOps?: number;
  timeoutMs?: number;
  signal?: AbortSignal;
}

export interface MobileCuaScriptRunResult {
  hasResult: boolean;
  result?: unknown;
  logs: string[];
  opsExecuted: number;
  durationMs: number;
}

/**
 * Rewrites simple top-level (brace/paren/bracket depth 0) `const`/`let`/`var` single-identifier
 * declarations and top-level function declarations to `globalThis.<name> = ...` so variables
 * persist across turns inside an opt-in persistent `replSessionId` VM without triggering
 * `Identifier has already been declared` errors or touching block/loop-scoped declarations.
 */
export function rewriteTopLevelBindingsForRepl(script: string): string {
  const len = script.length;
  let out = "";
  let i = 0;
  let braceDepth = 0;
  let parenDepth = 0;
  let bracketDepth = 0;
  let atStmtStart = true;
  let inRewrittenFnDecl = false;
  let seenFnBodyOpenBrace = false;

  const isIdentStart = (ch: string): boolean => /[A-Za-z_$]/.test(ch);
  const isIdentPart = (ch: string): boolean => /[A-Za-z0-9_$]/.test(ch);

  const scanStatementHasTopLevelComma = (startIdx: number): boolean => {
    let j = startIdx;
    let b = 0;
    let p = 0;
    let br = 0;
    while (j < len) {
      const c = script[j]!;
      if (c === "'" || c === '"' || c === "`") {
        const q = c;
        j += 1;
        while (j < len) {
          if (script[j] === "\\") {
            j += 2;
            continue;
          }
          if (script[j] === q) {
            j += 1;
            break;
          }
          j += 1;
        }
        continue;
      }
      if (c === "/" && script[j + 1] === "/") {
        while (j < len && script[j] !== "\n") j += 1;
        continue;
      }
      if (c === "/" && script[j + 1] === "*") {
        j += 2;
        while (j < len - 1 && !(script[j] === "*" && script[j + 1] === "/")) j += 1;
        j += 2;
        continue;
      }
      if (c === "{") b += 1;
      else if (c === "}") {
        if (b === 0) break;
        b -= 1;
      } else if (c === "(") p += 1;
      else if (c === ")") {
        if (p === 0) break;
        p -= 1;
      } else if (c === "[") br += 1;
      else if (c === "]") {
        if (br === 0) break;
        br -= 1;
      } else if (b === 0 && p === 0 && br === 0) {
        if (c === ";" || c === "\n") break;
        if (c === ",") return true;
      }
      j += 1;
    }
    return false;
  };

  while (i < len) {
    const ch = script[i]!;

    // Single or double quoted string literal
    if (ch === "'" || ch === '"') {
      const quote = ch;
      out += ch;
      i += 1;
      while (i < len) {
        const c = script[i]!;
        out += c;
        i += 1;
        if (c === "\\" && i < len) {
          out += script[i]!;
          i += 1;
          continue;
        }
        if (c === quote) break;
      }
      atStmtStart = false;
      continue;
    }

    // Template literal (tracks `${...}` nesting so inner backticks/braces stay balanced)
    if (ch === "`") {
      out += ch;
      i += 1;
      let exprDepth = 0;
      while (i < len) {
        const c = script[i]!;
        out += c;
        i += 1;
        if (c === "\\" && i < len) {
          out += script[i]!;
          i += 1;
          continue;
        }
        if (exprDepth === 0 && c === "$" && script[i] === "{") {
          out += "{";
          i += 1;
          exprDepth = 1;
          continue;
        }
        if (exprDepth > 0) {
          if (c === "{") exprDepth += 1;
          else if (c === "}") exprDepth -= 1;
          continue;
        }
        if (c === "`") break;
      }
      atStmtStart = false;
      continue;
    }

    // Line comment
    if (ch === "/" && script[i + 1] === "/") {
      while (i < len && script[i] !== "\n") {
        out += script[i]!;
        i += 1;
      }
      continue;
    }

    // Block comment
    if (ch === "/" && script[i + 1] === "*") {
      out += "/*";
      i += 2;
      while (i < len) {
        if (script[i] === "*" && script[i + 1] === "/") {
          out += "*/";
          i += 2;
          break;
        }
        out += script[i]!;
        i += 1;
      }
      continue;
    }

    if (braceDepth === 0 && parenDepth === 0 && bracketDepth === 0 && atStmtStart) {
      const rest = script.slice(i);
      const declMatch = /^(const|let|var)\s+([A-Za-z_$][A-Za-z0-9_$]*)\s*(=|;|\r?\n|$)/.exec(rest);
      if (declMatch) {
        const ident = declMatch[2]!;
        const sep = declMatch[3]!;
        if (!RESERVED_REPL_BINDING_NAMES.has(ident)) {
          if (sep === "=") {
            const afterEqIdx = i + declMatch[0].length;
            if (!scanStatementHasTopLevelComma(afterEqIdx)) {
              out += `globalThis.${ident} =`;
              i = afterEqIdx;
              atStmtStart = false;
              continue;
            }
          } else {
            out += `globalThis.${ident} = undefined${sep}`;
            i += declMatch[0].length;
            atStmtStart = sep === ";" || sep.includes("\n");
            continue;
          }
        }
      }

      const fnMatch = /^(async\s+)?function\s+([A-Za-z_$][A-Za-z0-9_$]*)\s*\(/.exec(rest);
      if (fnMatch) {
        const asyncPart = fnMatch[1] ?? "";
        const fnName = fnMatch[2]!;
        if (!RESERVED_REPL_BINDING_NAMES.has(fnName)) {
          out += `globalThis.${fnName} = ${asyncPart}function ${fnName}(`;
          i += fnMatch[0].length;
          parenDepth += 1;
          inRewrittenFnDecl = true;
          seenFnBodyOpenBrace = false;
          atStmtStart = false;
          continue;
        }
      }
    }

    out += ch;
    if (ch === "{") {
      if (inRewrittenFnDecl && !seenFnBodyOpenBrace && parenDepth === 0 && braceDepth === 0) {
        seenFnBodyOpenBrace = true;
      }
      braceDepth += 1;
      atStmtStart = false;
    } else if (ch === "}") {
      braceDepth = Math.max(0, braceDepth - 1);
      if (inRewrittenFnDecl && seenFnBodyOpenBrace && parenDepth === 0 && braceDepth === 0) {
        inRewrittenFnDecl = false;
        seenFnBodyOpenBrace = false;
        // Terminate rewritten function expression so same-line statements and next-line `(`/`[` parse cleanly
        let peek = i + 1;
        while (peek < len && (script[peek] === " " || script[peek] === "\t")) peek += 1;
        if (script[peek] !== ";") {
          out += ";";
        }
      }
      atStmtStart = braceDepth === 0 && parenDepth === 0 && bracketDepth === 0;
    } else if (ch === "(") {
      parenDepth += 1;
      atStmtStart = false;
    } else if (ch === ")") {
      parenDepth = Math.max(0, parenDepth - 1);
      atStmtStart = false;
    } else if (ch === "[") {
      bracketDepth += 1;
      atStmtStart = false;
    } else if (ch === "]") {
      bracketDepth = Math.max(0, bracketDepth - 1);
      atStmtStart = false;
    } else if (ch === ";" || ch === "\n") {
      if (braceDepth === 0 && parenDepth === 0 && bracketDepth === 0) {
        atStmtStart = true;
      }
    } else if (ch === " " || ch === "\t" || ch === "\r") {
      // preserve atStmtStart across whitespace
    } else if (isIdentStart(ch) || isIdentPart(ch) || ch !== "\r") {
      atStmtStart = false;
    }
    i += 1;
  }

  return out;
}

/**
 * Inner-realm bootstrap executed inside `vm.Context({ codeGeneration: { strings: false, wasm: false } })`.
 * Every API object, function, Promise, Error, Array, and plain Object visible to user code is created
 * strictly inside this VM realm. Only primitive JSON strings cross between the VM and the Worker host,
 * eliminating outer-realm `.constructor.constructor` sandbox escapes.
 */
const INNER_VM_BOOTSTRAP = String.raw`
"use strict";
(function __nousMobileCuaSandboxBootstrap(sendOpJson, sendLogJson, sendDoneJson) {
  let nextReqId = 1;
  let activeRunId = 0;
  const pending = new Map();

  function formatArg(arg) {
    if (typeof arg === "string") return arg;
    if (arg === null) return "null";
    if (arg === undefined) return "undefined";
    if (typeof arg === "number" || typeof arg === "boolean" || typeof arg === "bigint") {
      return String(arg);
    }
    if (arg instanceof Error) {
      return arg.message ? (arg.name + ": " + arg.message) : String(arg.name || "Error");
    }
    try {
      return JSON.stringify(arg);
    } catch {
      return "[Unserializable]";
    }
  }

  function invoke(op, args) {
    const id = nextReqId++;
    const runId = activeRunId;
    let payload;
    try {
      payload = JSON.stringify({ id, runId, op, args });
    } catch {
      return Promise.reject(new Error("Mobile CUA script arguments for dev." + op + " must be JSON-serializable"));
    }
    return new Promise((resolve, reject) => {
      pending.set(id, { resolve, reject });
      sendOpJson(payload);
    });
  }

  function onHostMessageJson(msgStr) {
    let parsed;
    try {
      parsed = JSON.parse(msgStr);
    } catch {
      return;
    }
    const entry = pending.get(parsed.id);
    if (!entry) return;
    pending.delete(parsed.id);
    if (parsed.ok) {
      entry.resolve(parsed.value);
    } else {
      entry.reject(new Error(String(parsed.error || "Mobile CUA script operation failed")));
    }
  }

  const log = Object.freeze(function log(...args) {
    const line = args.map(formatArg).join(" ");
    sendLogJson(JSON.stringify({ runId: activeRunId, line }));
  });

  const devMethods = Object.create(null);
  devMethods.snapshot = Object.freeze(async function snapshot(...args) { return invoke("snapshot", args); });
  devMethods.lastSnapshot = Object.freeze(async function lastSnapshot(...args) { return invoke("lastSnapshot", args); });
  devMethods.find = Object.freeze(async function find(...args) { return invoke("find", args); });
  devMethods.exists = Object.freeze(async function exists(...args) { return invoke("exists", args); });
  devMethods.waitFor = Object.freeze(async function waitFor(...args) { return invoke("waitFor", args); });
  devMethods.waitForGone = Object.freeze(async function waitForGone(...args) { return invoke("waitForGone", args); });
  devMethods.waitForApp = Object.freeze(async function waitForApp(...args) { return invoke("waitForApp", args); });
  devMethods.waitForIdle = Object.freeze(async function waitForIdle(...args) { return invoke("waitForIdle", args); });
  devMethods.tap = Object.freeze(async function tap(...args) { return invoke("tap", args); });
  devMethods.doubleTap = Object.freeze(async function doubleTap(...args) { return invoke("doubleTap", args); });
  devMethods.longPress = Object.freeze(async function longPress(...args) { return invoke("longPress", args); });
  devMethods.tapMatch = Object.freeze(async function tapMatch(...args) { return invoke("tapMatch", args); });
  devMethods.swipe = Object.freeze(async function swipe(...args) { return invoke("swipe", args); });
  devMethods.scrollUntil = Object.freeze(async function scrollUntil(...args) { return invoke("scrollUntil", args); });
  devMethods.typeText = Object.freeze(async function typeText(...args) { return invoke("typeText", args); });
  devMethods.pressKey = Object.freeze(async function pressKey(...args) { return invoke("pressKey", args); });
  devMethods.back = Object.freeze(async function back() { return invoke("back", []); });
  devMethods.home = Object.freeze(async function home() { return invoke("home", []); });
  devMethods.launchApp = Object.freeze(async function launchApp(...args) { return invoke("launchApp", args); });
  devMethods.stopApp = Object.freeze(async function stopApp(...args) { return invoke("stopApp", args); });
  devMethods.openUrl = Object.freeze(async function openUrl(...args) { return invoke("openUrl", args); });
  devMethods.foregroundApp = Object.freeze(async function foregroundApp() { return invoke("foregroundApp", []); });
  devMethods.assert = Object.freeze(async function assert(...args) { return invoke("assert", args); });
  devMethods.assertVisible = Object.freeze(async function assertVisible(...args) { return invoke("assertVisible", args); });
  devMethods.assertGone = Object.freeze(async function assertGone(...args) { return invoke("assertGone", args); });
  devMethods.assertForegroundApp = Object.freeze(async function assertForegroundApp(...args) { return invoke("assertForegroundApp", args); });
  devMethods.screenshot = Object.freeze(async function screenshot(...args) { return invoke("screenshot", args); });
  devMethods.sleep = Object.freeze(async function sleep(ms) { return invoke("sleep", [ms]); });
  devMethods.log = log;

  const frozenDevTarget = Object.freeze(devMethods);
  const availableDevMethodNames = Object.keys(frozenDevTarget);

  function suggestDevMethod(name) {
    const lower = String(name || "").toLowerCase();
    const aliasMap = {
      click: "tap",
      clickmatch: "tapMatch",
      dblclick: "doubleTap",
      doubleclick: "doubleTap",
      longclick: "longPress",
      hold: "longPress",
      type: "typeText",
      input: "typeText",
      fill: "typeText",
      setvalue: "typeText",
      key: "pressKey",
      press: "pressKey",
      hotkey: "pressKey",
      scroll: "swipe",
      scrollto: "scrollUntil",
      findbyscroll: "scrollUntil",
      wait: "waitFor",
      waitgone: "waitForGone",
      waitdisappear: "waitForGone",
      waitapp: "waitForApp",
      waitidle: "waitForIdle",
      snap: "snapshot",
      tree: "snapshot",
      dump: "snapshot",
      lastsnap: "lastSnapshot",
      capture: "screenshot",
      shot: "screenshot",
      open: "launchApp",
      launch: "launchApp",
      startapp: "launchApp",
      closeapp: "stopApp",
      killapp: "stopApp",
      terminateapp: "stopApp",
      url: "openUrl",
      goto: "openUrl",
      navigate: "openUrl",
      app: "foregroundApp",
      currentapp: "foregroundApp",
      expect: "assert",
      expectvisible: "assertVisible",
      expectgone: "assertGone",
      expectapp: "assertForegroundApp",
    };
    if (aliasMap[lower]) return aliasMap[lower];
    let best = null;
    let bestScore = Infinity;
    for (const candidate of availableDevMethodNames) {
      const cl = candidate.toLowerCase();
      if (cl.includes(lower) || lower.includes(cl)) return candidate;
      const a = lower;
      const b = cl;
      const dp = Array.from({ length: a.length + 1 }, (_, i) => i);
      for (let j = 1; j <= b.length; j++) {
        let prev = dp[0];
        dp[0] = j;
        for (let i = 1; i <= a.length; i++) {
          const tmp = dp[i];
          dp[i] = Math.min(dp[i] + 1, dp[i - 1] + 1, prev + (a[i - 1] === b[j - 1] ? 0 : 1));
          prev = tmp;
        }
      }
      const dist = dp[a.length];
      if (dist <= 2 && dist < bestScore) {
        bestScore = dist;
        best = candidate;
      }
    }
    return best;
  }

  const IGNORED_PROXY_PROPS = new Set(["then", "toJSON", "valueOf", "toString", "constructor"]);
  const dev = new Proxy(frozenDevTarget, {
    get(target, prop) {
      if (typeof prop === "symbol") {
        return target[prop];
      }
      if (Object.prototype.hasOwnProperty.call(target, prop)) {
        return target[prop];
      }
      if (IGNORED_PROXY_PROPS.has(prop)) {
        return undefined;
      }
      const suggestion = suggestDevMethod(prop);
      const hint = suggestion ? ' (did you mean "dev.' + suggestion + '"?)' : "";
      throw new TypeError(
        'Unknown dev method "' +
          String(prop) +
          '"' +
          hint +
          ". Available dev.* methods: " +
          availableDevMethodNames.join(", "),
      );
    },
    has(target, prop) {
      return typeof prop === "string" && Object.prototype.hasOwnProperty.call(target, prop);
    },
  });

  const safeConsole = Object.freeze(
    Object.assign(Object.create(null), {
      log,
      info: log,
      warn: log,
      error: log,
    }),
  );

  const replState = Object.create(null);

  Object.defineProperty(globalThis, "dev", {
    value: dev,
    writable: false,
    enumerable: true,
    configurable: false,
  });
  Object.defineProperty(globalThis, "log", {
    value: log,
    writable: false,
    enumerable: true,
    configurable: false,
  });
  Object.defineProperty(globalThis, "console", {
    value: safeConsole,
    writable: false,
    enumerable: true,
    configurable: false,
  });
  Object.defineProperty(globalThis, "state", {
    value: replState,
    writable: false,
    enumerable: true,
    configurable: false,
  });
  try {
    Object.defineProperty(globalThis, "WebAssembly", {
      value: undefined,
      writable: false,
      enumerable: false,
      configurable: false,
    });
  } catch {
    // Fallback: codeGeneration.wasm=false already blocks WebAssembly compilation
  }

  function runUserFn(fn, runId) {
    activeRunId = Number(runId || 1);
    if (typeof fn !== "function") {
      sendDoneJson(JSON.stringify({ runId: activeRunId, ok: false, error: "Invalid mobile CUA script body" }));
      return;
    }
    const thisRunId = activeRunId;
    Promise.resolve()
      .then(() => fn(dev, log))
      .then(
        (value) => {
          if (value === undefined) {
            sendDoneJson(JSON.stringify({ runId: thisRunId, ok: true, hasValue: false }));
            return;
          }
          try {
            const encoded = JSON.stringify({ runId: thisRunId, ok: true, hasValue: true, value });
            sendDoneJson(encoded);
          } catch {
            sendDoneJson(
              JSON.stringify({
                runId: thisRunId,
                ok: true,
                hasValue: true,
                value: formatArg(value),
              }),
            );
          }
        },
        (err) => {
          const message =
            err instanceof Error
              ? err.message || err.name
              : typeof err === "string"
                ? err
                : formatArg(err);
          sendDoneJson(
            JSON.stringify({ runId: thisRunId, ok: false, error: String(message || "Script failed") }),
          );
        },
      );
  }

  return Object.freeze({ onHostMessageJson, runUserFn });
})
`;

/**
 * Worker bootstrap evaluated inside a `worker_threads.Worker` with `env: {}` and strict `resourceLimits`.
 * Supports both one-shot execution (`script` in `workerData`) and persistent REPL execution
 * (`persistent: true`, listening for `{ type: "exec", runId, script }` messages over `port`).
 * NEVER calls `process.exit(0)` after posting `done` (parent terminates cleanly).
 */
const WORKER_BOOTSTRAP_SOURCE = String.raw`
"use strict";
const vm = require("node:vm");
const { workerData } = require("node:worker_threads");

const { script, port, innerBootstrap, persistent } = workerData;

function failAndPost(runId, message) {
  try {
    port.postMessage({ type: "done", runId, ok: false, error: String(message || "Script failed") });
  } catch {
    // ignore post failure during shutdown
  }
}

try {
  const sandbox = Object.create(null);
  const context = vm.createContext(sandbox, {
    name: "nous-mobile-cua-script",
    codeGeneration: { strings: false, wasm: false },
  });

  const setup = new vm.Script(innerBootstrap, {
    filename: "nous-mobile-cua-sandbox-bootstrap.js",
  }).runInContext(context);

  const sendOpJson = (jsonStr) => {
    try {
      const parsed = JSON.parse(String(jsonStr));
      port.postMessage({
        type: "op",
        id: parsed.id,
        runId: parsed.runId,
        op: parsed.op,
        args: Array.isArray(parsed.args) ? parsed.args : [],
      });
    } catch {
      // ignore malformed op payload
    }
  };

  const sendLogJson = (jsonStr) => {
    try {
      const parsed = JSON.parse(String(jsonStr));
      port.postMessage({ type: "log", runId: parsed.runId, line: String(parsed.line) });
    } catch {
      // ignore
    }
  };

  const sendDoneJson = (jsonStr) => {
    try {
      const parsed = JSON.parse(String(jsonStr));
      port.postMessage({
        type: "done",
        runId: parsed.runId,
        ok: Boolean(parsed.ok),
        hasValue: Boolean(parsed.hasValue),
        value: parsed.value,
        error: parsed.error,
      });
    } catch (err) {
      port.postMessage({
        type: "done",
        runId: 0,
        ok: false,
        error: err instanceof Error ? err.message : String(err),
      });
    }
  };

  const bridge = setup(sendOpJson, sendLogJson, sendDoneJson);

  function executeScriptSource(runId, src) {
    try {
      const wrappedSource =
        '"use strict";\n(async function __nousMobileCuaScript(dev, log) {\n' +
        String(src) +
        "\n})";

      const userFn = new vm.Script(wrappedSource, {
        filename: "nous-mobile-cua-user-script.js",
        importModuleDynamically() {
          throw new Error("Dynamic import is disabled in mobile CUA script sandbox");
        },
      }).runInContext(context);

      bridge.runUserFn(userFn, runId);
    } catch (err) {
      failAndPost(runId, err instanceof Error ? err.message : String(err));
    }
  }

  port.on("message", (msg) => {
    if (!msg || typeof msg !== "object") return;
    if (msg.type === "op_result") {
      try {
        const serialized = JSON.stringify({
          id: msg.id,
          ok: Boolean(msg.ok),
          value: msg.value,
          error: msg.error,
        });
        bridge.onHostMessageJson(serialized);
      } catch (err) {
        bridge.onHostMessageJson(
          JSON.stringify({
            id: msg.id,
            ok: false,
            error: err instanceof Error ? err.message : String(err),
          }),
        );
      }
      return;
    }
    if (msg.type === "exec") {
      executeScriptSource(Number(msg.runId || 1), msg.script);
    }
  });

  if (!persistent) {
    executeScriptSource(1, script);
  }
} catch (err) {
  failAndPost(1, err instanceof Error ? err.message : String(err));
}
`;

function sanitizeReturnValue(
  value: unknown,
  redactText: (s: string) => string,
  depth = 0,
): unknown {
  if (depth > 16) return "[Truncated]";
  if (typeof value === "string") return redactText(value);
  if (value === null || typeof value === "number" || typeof value === "boolean") {
    return value;
  }
  if (Array.isArray(value)) {
    return value.map((item) => sanitizeReturnValue(item, redactText, depth + 1));
  }
  if (typeof value === "object") {
    const out: Record<string, unknown> = {};
    for (const [k, v] of Object.entries(value as Record<string, unknown>)) {
      if (v === undefined || DANGEROUS_OBJECT_KEYS.has(k)) continue;
      out[redactText(k)] = sanitizeReturnValue(v, redactText, depth + 1);
    }
    return out;
  }
  return redactText(String(value));
}

function boundAndSanitizeResult(
  value: unknown,
  redactText: (s: string) => string,
): unknown {
  const sanitized = sanitizeReturnValue(value, redactText);
  try {
    const encoded = JSON.stringify(sanitized);
    if (
      encoded !== undefined &&
      Buffer.byteLength(encoded, "utf-8") > MAX_MOBILE_CUA_SCRIPT_RESULT_BYTES
    ) {
      const truncated = encoded.slice(0, MAX_MOBILE_CUA_SCRIPT_RESULT_BYTES);
      return `${redactText(truncated)}...[truncated]`;
    }
  } catch {
    return redactText(String(sanitized));
  }
  return sanitized;
}

function makeAbortError(reason?: unknown): Error {
  const err = new Error(
    reason instanceof Error
      ? `Mobile CUA script aborted: ${reason.message}`
      : typeof reason === "string" && reason.trim()
        ? `Mobile CUA script aborted: ${reason}`
        : "Mobile CUA script aborted",
  );
  err.name = "AbortError";
  return err;
}

const WORKER_RESOURCE_LIMITS = {
  maxOldGenerationSizeMb: 64,
  maxYoungGenerationSizeMb: 16,
  codeRangeSizeMb: 16,
  stackSizeMb: 2,
} as const;

interface ActiveRunState {
  runId: number;
  host: MobileCuaScriptRunnerHost;
  startedAt: number;
  deadline: number;
  maxOps: number;
  timeoutMs: number;
  signal?: AbortSignal;
  opAbortController: AbortController;
  rawLogs: string[];
  logBytes: number;
  opsExecuted: number;
  lastFailedOp?: string;
  settled: boolean;
  doneReceived: boolean;
  opQueue: Promise<void>;
  timeoutHandle: ReturnType<typeof setTimeout> | null;
  onExternalAbort: () => void;
  finishSuccess: (hasValue: boolean, value: unknown) => Promise<void>;
  finishError: (err: Error, opts?: { destroyWorker?: boolean }) => Promise<void>;
}

function makeExecutionErrorFromRun(
  run: ActiveRunState,
  prefixedMessage: string,
  rawMessage?: string,
): MobileCuaScriptExecutionError {
  return new MobileCuaScriptExecutionError({
    message: prefixedMessage,
    errorMessage: run.host.redactText(rawMessage ?? prefixedMessage),
    logs: run.rawLogs.map((line) => run.host.redactText(line)),
    opsExecuted: run.opsExecuted,
    durationMs: Math.max(0, Date.now() - run.startedAt),
    ...(run.lastFailedOp ? { failedOp: run.lastFailedOp } : {}),
  });
}

function handleWorkerPortMessage(
  port1: WorkerMessagePort,
  run: ActiveRunState,
  msg: unknown,
): void {
  if (run.settled || !msg || typeof msg !== "object") return;
  const record = msg as Record<string, unknown>;
  if (typeof record.runId === "number" && record.runId !== 0 && record.runId !== run.runId) {
    return;
  }

  if (record.type === "log") {
    if (
      run.rawLogs.length >= MAX_MOBILE_CUA_SCRIPT_LOG_ENTRIES ||
      run.logBytes >= MAX_MOBILE_CUA_SCRIPT_LOG_BYTES
    ) {
      return;
    }
    const rawLine = typeof record.line === "string" ? record.line : String(record.line ?? "");
    const redacted = run.host.redactText(rawLine);
    const remainingBytes = MAX_MOBILE_CUA_SCRIPT_LOG_BYTES - run.logBytes;
    const lineBytes = Buffer.byteLength(redacted, "utf-8");
    if (lineBytes <= remainingBytes) {
      run.rawLogs.push(redacted);
      run.logBytes += lineBytes;
    } else if (remainingBytes > 16) {
      const clipped = Buffer.from(redacted, "utf-8")
        .subarray(0, remainingBytes - 3)
        .toString("utf-8");
      run.rawLogs.push(`${clipped}...`);
      run.logBytes = MAX_MOBILE_CUA_SCRIPT_LOG_BYTES;
    }
    return;
  }

  if (record.type === "done") {
    run.doneReceived = true;
    run.opQueue = run.opQueue.then(async () => {
      if (run.settled) return;
      if (record.ok) {
        await run.finishSuccess(Boolean(record.hasValue), record.value);
      } else {
        const errMsg =
          typeof record.error === "string" && record.error.trim().length > 0
            ? run.host.redactText(record.error)
            : "Mobile CUA script failed";
        await run.finishError(
          makeExecutionErrorFromRun(run, `MOBILE_CUA_SCRIPT_ERROR: ${errMsg}`, errMsg),
          { destroyWorker: false },
        );
      }
    });
    return;
  }

  if (record.type === "op") {
    const id = record.id;
    const op = typeof record.op === "string" ? record.op : "";
    const args = Array.isArray(record.args) ? record.args : [];

    run.opQueue = run.opQueue.then(async () => {
      if (run.settled) return;

      if (run.signal?.aborted || run.opAbortController.signal.aborted) {
        await run.finishError(
          makeAbortError(run.signal?.reason ?? run.opAbortController.signal.reason),
          { destroyWorker: true },
        );
        return;
      }

      if (!ALLOWED_OP_SET.has(op)) {
        run.lastFailedOp = op || undefined;
        await run.finishError(
          new MobileCuaError(
            "UNSUPPORTED_ACTION",
            `Operation "${op}" is not allowed in mobile CUA scripts`,
          ),
          { destroyWorker: true },
        );
        return;
      }

      if (run.opsExecuted >= run.maxOps) {
        run.lastFailedOp = op;
        await run.finishError(
          new MobileCuaError(
            "SCRIPT_MAX_OPS_EXCEEDED",
            `Mobile CUA script exceeded maxOps limit (${run.maxOps})`,
          ),
          { destroyWorker: true },
        );
        return;
      }

      const remainingMs = run.deadline - Date.now();
      if (remainingMs <= 0) {
        run.lastFailedOp = op;
        await run.finishError(
          new MobileCuaError(
            "SCRIPT_TIMEOUT",
            `Mobile CUA script timed out after ${run.timeoutMs}ms`,
          ),
          { destroyWorker: true },
        );
        return;
      }

      run.opsExecuted += 1;
      const typedOp = op as MobileCuaScriptOpName;

      try {
        let value: unknown;
        if (typedOp === "sleep") {
          const rawMs = typeof args[0] === "number" && Number.isFinite(args[0]) ? args[0] : 0;
          const clampedMs = Math.max(
            0,
            Math.min(MAX_MOBILE_CUA_SCRIPT_SLEEP_MS, Math.trunc(rawMs)),
          );
          const effectiveMs = Math.min(clampedMs, Math.max(1, run.deadline - Date.now()));
          await sleepAbortable(effectiveMs, run.opAbortController.signal);
          value = undefined;
        } else {
          value = await run.host.executeOp(typedOp, args, {
            signal: run.opAbortController.signal,
            remainingMs: Math.max(1, run.deadline - Date.now()),
          });
        }

        if (run.signal?.aborted) {
          await run.finishError(makeAbortError(run.signal.reason), { destroyWorker: true });
          return;
        }
        if (!run.settled) {
          port1.postMessage({ type: "op_result", id, ok: true, value });
        }
      } catch (err) {
        if (run.signal?.aborted) {
          await run.finishError(makeAbortError(run.signal.reason), { destroyWorker: true });
          return;
        }
        if (run.host.isFatalSecurityError?.(err)) {
          await run.finishError(err instanceof Error ? err : new Error(String(err)), {
            destroyWorker: true,
          });
          return;
        }
        run.lastFailedOp = op;
        if (!run.settled) {
          const message = run.host.redactText(err instanceof Error ? err.message : String(err));
          port1.postMessage({ type: "op_result", id, ok: false, error: message });
        }
      }
    });
  }
}

/**
 * Runs a single-device capability-restricted JavaScript Mobile CUA script inside an isolated
 * short-lived `worker_threads.Worker` + `vm.Context({ codeGeneration: { strings: false, wasm: false } })`.
 */
export async function runSandboxedMobileCuaScript(
  host: MobileCuaScriptRunnerHost,
  opts: MobileCuaScriptRunOptions,
): Promise<MobileCuaScriptRunResult> {
  const startedAt = Date.now();
  const maxOps = Math.max(
    1,
    Math.min(
      MAX_MOBILE_CUA_SCRIPT_MAX_OPS,
      Math.trunc(opts.maxOps ?? DEFAULT_MOBILE_CUA_SCRIPT_MAX_OPS),
    ),
  );
  const timeoutMs = Math.max(
    1,
    Math.min(
      MAX_MOBILE_CUA_SCRIPT_TIMEOUT_MS,
      Math.trunc(opts.timeoutMs ?? DEFAULT_MOBILE_CUA_SCRIPT_TIMEOUT_MS),
    ),
  );

  if (opts.signal?.aborted) {
    throw makeAbortError(opts.signal.reason);
  }

  const deadline = startedAt + timeoutMs;
  const { port1, port2 } = new MessageChannel();
  let worker: Worker | null = null;

  const terminateWorkerCleanly = async (): Promise<void> => {
    try {
      port1.close();
    } catch {
      // ignore
    }
    if (worker) {
      const target = worker;
      worker = null;
      await target.terminate().catch(() => undefined);
    }
  };

  let resolveRun!: (result: MobileCuaScriptRunResult) => void;
  let rejectRun!: (err: Error) => void;
  const runPromise = new Promise<MobileCuaScriptRunResult>((resolve, reject) => {
    resolveRun = resolve;
    rejectRun = reject;
  });

  const run: ActiveRunState = {
    runId: 1,
    host,
    startedAt,
    deadline,
    maxOps,
    timeoutMs,
    signal: opts.signal,
    opAbortController: new AbortController(),
    rawLogs: [],
    logBytes: 0,
    opsExecuted: 0,
    settled: false,
    doneReceived: false,
    opQueue: Promise.resolve(),
    timeoutHandle: null,
    onExternalAbort: () => {
      void run.finishError(makeAbortError(opts.signal?.reason), { destroyWorker: true });
    },
    finishError: async (err: Error): Promise<void> => {
      if (run.settled) return;
      run.settled = true;
      if (run.timeoutHandle) clearTimeout(run.timeoutHandle);
      run.opAbortController.abort(err);
      await terminateWorkerCleanly();
      rejectRun(err);
    },
    finishSuccess: async (hasValue: boolean, value: unknown): Promise<void> => {
      if (run.settled) return;
      if (opts.signal?.aborted) {
        await run.finishError(makeAbortError(opts.signal.reason), { destroyWorker: true });
        return;
      }
      run.settled = true;
      if (run.timeoutHandle) clearTimeout(run.timeoutHandle);
      await terminateWorkerCleanly();
      const scrubbedLogs = run.rawLogs.map((line) => host.redactText(line));
      resolveRun({
        hasResult: hasValue,
        ...(hasValue ? { result: boundAndSanitizeResult(value, host.redactText) } : {}),
        logs: scrubbedLogs,
        opsExecuted: run.opsExecuted,
        durationMs: Math.max(0, Date.now() - startedAt),
      });
    },
  };

  opts.signal?.addEventListener("abort", run.onExternalAbort, { once: true });

  run.timeoutHandle = setTimeout(() => {
    void run.finishError(
      new MobileCuaError(
        "SCRIPT_TIMEOUT",
        `Mobile CUA script timed out after ${timeoutMs}ms`,
      ),
      { destroyWorker: true },
    );
  }, timeoutMs);
  run.timeoutHandle.unref();

  try {
    worker = new Worker(WORKER_BOOTSTRAP_SOURCE, {
      eval: true,
      env: {},
      execArgv: [],
      workerData: {
        script: opts.script,
        port: port2,
        innerBootstrap: INNER_VM_BOOTSTRAP,
        persistent: false,
      },
      transferList: [port2],
      resourceLimits: WORKER_RESOURCE_LIMITS,
    });

    worker.on("error", (err) => {
      const msg = host.redactText(err instanceof Error ? err.message : String(err));
      void run.finishError(
        makeExecutionErrorFromRun(run, `MOBILE_CUA_SCRIPT_ERROR: ${msg}`, msg),
        { destroyWorker: true },
      );
    });

    worker.on("exit", (code) => {
      if (run.settled || run.doneReceived) return;
      setImmediate(() => {
        if (run.settled || run.doneReceived) return;
        const msg = `Mobile CUA script worker exited unexpectedly (code ${code})`;
        void run.finishError(
          makeExecutionErrorFromRun(run, `MOBILE_CUA_SCRIPT_ERROR: ${msg}`, msg),
          { destroyWorker: true },
        );
      });
    });

    port1.on("message", (msg: unknown) => handleWorkerPortMessage(port1, run, msg));

    return await runPromise;
  } finally {
    opts.signal?.removeEventListener("abort", run.onExternalAbort);
    if (run.timeoutHandle) clearTimeout(run.timeoutHandle);
    await terminateWorkerCleanly();
  }
}

interface PooledReplWorkerEntry {
  key: string;
  worker: Worker;
  port1: MessageChannel["port1"];
  nextRunId: number;
  lastUsedAt: number;
  busy: boolean;
  disposed: boolean;
  idleTimer: ReturnType<typeof setTimeout> | null;
  activeRun: ActiveRunState | null;
}

export interface MobileCuaScriptReplPoolOptions {
  maxWorkers?: number;
  idleTtlMs?: number;
  now?: () => number;
}

/**
 * Bounded, idle-evicted pool of opt-in persistent per-session Mobile CUA REPL Workers.
 * Preserves identical sandbox isolation (`env: {}`, `codeGeneration: { strings: false, wasm: false }`,
 * zero FS/network, strict `resourceLimits`, full Hub/Node policy gating on every inner op) while
 * retaining JS variables across turns for a given `(deviceId, replSessionId)` key.
 */
export class MobileCuaScriptReplPool {
  private readonly entries = new Map<string, PooledReplWorkerEntry>();
  private readonly maxWorkers: number;
  private readonly idleTtlMs: number;
  private readonly now: () => number;

  constructor(opts: MobileCuaScriptReplPoolOptions = {}) {
    this.maxWorkers = Math.max(1, Math.min(32, Math.trunc(opts.maxWorkers ?? DEFAULT_MOBILE_CUA_REPL_MAX_WORKERS)));
    this.idleTtlMs = Math.max(10, Math.trunc(opts.idleTtlMs ?? DEFAULT_MOBILE_CUA_REPL_IDLE_TTL_MS));
    this.now = opts.now ?? (() => Date.now());
  }

  public size(): number {
    return this.entries.size;
  }

  public has(poolKey: string): boolean {
    const entry = this.entries.get(poolKey);
    return Boolean(entry && !entry.disposed);
  }

  private clearIdleTimer(entry: PooledReplWorkerEntry): void {
    if (entry.idleTimer) {
      clearTimeout(entry.idleTimer);
      entry.idleTimer = null;
    }
  }

  private scheduleIdleTimer(entry: PooledReplWorkerEntry): void {
    this.clearIdleTimer(entry);
    if (entry.disposed || entry.busy) return;
    entry.idleTimer = setTimeout(() => {
      if (!entry.busy && !entry.disposed) {
        void this.destroyEntry(entry);
      }
    }, this.idleTtlMs);
    entry.idleTimer.unref();
  }

  private async destroyEntry(entry: PooledReplWorkerEntry): Promise<void> {
    if (entry.disposed) return;
    entry.disposed = true;
    this.clearIdleTimer(entry);
    if (this.entries.get(entry.key) === entry) {
      this.entries.delete(entry.key);
    }
    try {
      entry.port1.close();
    } catch {
      // ignore
    }
    await entry.worker.terminate().catch(() => undefined);
  }

  public async evict(poolKey: string): Promise<boolean> {
    const entry = this.entries.get(poolKey);
    if (!entry) return false;
    await this.destroyEntry(entry);
    return true;
  }

  public async evictIdle(): Promise<number> {
    const cutoff = this.now() - this.idleTtlMs;
    const stale: PooledReplWorkerEntry[] = [];
    for (const entry of this.entries.values()) {
      if (!entry.busy && entry.lastUsedAt <= cutoff) {
        stale.push(entry);
      }
    }
    for (const entry of stale) {
      await this.destroyEntry(entry);
    }
    return stale.length;
  }

  private async ensureCapacity(): Promise<void> {
    await this.evictIdle();
    while (this.entries.size >= this.maxWorkers) {
      let oldestIdle: PooledReplWorkerEntry | null = null;
      for (const entry of this.entries.values()) {
        if (!entry.busy && (!oldestIdle || entry.lastUsedAt < oldestIdle.lastUsedAt)) {
          oldestIdle = entry;
        }
      }
      if (!oldestIdle) break;
      await this.destroyEntry(oldestIdle);
    }
  }

  private createEntry(poolKey: string): PooledReplWorkerEntry {
    const { port1, port2 } = new MessageChannel();
    const worker = new Worker(WORKER_BOOTSTRAP_SOURCE, {
      eval: true,
      env: {},
      execArgv: [],
      workerData: {
        script: "",
        port: port2,
        innerBootstrap: INNER_VM_BOOTSTRAP,
        persistent: true,
      },
      transferList: [port2],
      resourceLimits: WORKER_RESOURCE_LIMITS,
    });

    const entry: PooledReplWorkerEntry = {
      key: poolKey,
      worker,
      port1,
      nextRunId: 1,
      lastUsedAt: this.now(),
      busy: false,
      disposed: false,
      idleTimer: null,
      activeRun: null,
    };

    worker.on("error", (err) => {
      const active = entry.activeRun;
      if (active && !active.settled) {
        const msg = active.host.redactText(err instanceof Error ? err.message : String(err));
        void active.finishError(
          makeExecutionErrorFromRun(active, `MOBILE_CUA_SCRIPT_ERROR: ${msg}`, msg),
          { destroyWorker: true },
        );
      } else {
        void this.destroyEntry(entry);
      }
    });

    worker.on("exit", (code) => {
      const active = entry.activeRun;
      if (active && !active.settled && !active.doneReceived) {
        setImmediate(() => {
          if (active.settled || active.doneReceived) return;
          const msg = `Mobile CUA script worker exited unexpectedly (code ${code})`;
          void active.finishError(
            makeExecutionErrorFromRun(active, `MOBILE_CUA_SCRIPT_ERROR: ${msg}`, msg),
            { destroyWorker: true },
          );
        });
      } else {
        void this.destroyEntry(entry);
      }
    });

    port1.on("message", (msg: unknown) => {
      const active = entry.activeRun;
      if (!active) return;
      handleWorkerPortMessage(port1, active, msg);
    });

    this.entries.set(poolKey, entry);
    return entry;
  }

  public async run(
    poolKey: string,
    host: MobileCuaScriptRunnerHost,
    opts: MobileCuaScriptRunOptions & { reset?: boolean },
  ): Promise<MobileCuaScriptRunResult & { replReused: boolean }> {
    const startedAt = Date.now();
    const maxOps = Math.max(
      1,
      Math.min(
        MAX_MOBILE_CUA_SCRIPT_MAX_OPS,
        Math.trunc(opts.maxOps ?? DEFAULT_MOBILE_CUA_SCRIPT_MAX_OPS),
      ),
    );
    const timeoutMs = Math.max(
      1,
      Math.min(
        MAX_MOBILE_CUA_SCRIPT_TIMEOUT_MS,
        Math.trunc(opts.timeoutMs ?? DEFAULT_MOBILE_CUA_SCRIPT_TIMEOUT_MS),
      ),
    );

    if (opts.signal?.aborted) {
      throw makeAbortError(opts.signal.reason);
    }

    if (opts.reset) {
      await this.evict(poolKey);
    }

    let entry = this.entries.get(poolKey);
    let replReused = false;
    if (entry && !entry.disposed && !entry.busy) {
      replReused = true;
      this.clearIdleTimer(entry);
    } else {
      if (entry && entry.disposed) {
        this.entries.delete(poolKey);
      }
      await this.ensureCapacity();
      entry = this.createEntry(poolKey);
    }

    entry.busy = true;
    entry.lastUsedAt = this.now();
    const runId = entry.nextRunId++;
    const deadline = startedAt + timeoutMs;

    let resolveRun!: (result: MobileCuaScriptRunResult & { replReused: boolean }) => void;
    let rejectRun!: (err: Error) => void;
    const runPromise = new Promise<MobileCuaScriptRunResult & { replReused: boolean }>(
      (resolve, reject) => {
        resolveRun = resolve;
        rejectRun = reject;
      },
    );

    const activeEntry = entry;
    const run: ActiveRunState = {
      runId,
      host,
      startedAt,
      deadline,
      maxOps,
      timeoutMs,
      signal: opts.signal,
      opAbortController: new AbortController(),
      rawLogs: [],
      logBytes: 0,
      opsExecuted: 0,
      settled: false,
      doneReceived: false,
      opQueue: Promise.resolve(),
      timeoutHandle: null,
      onExternalAbort: () => {
        void run.finishError(makeAbortError(opts.signal?.reason), { destroyWorker: true });
      },
      finishError: async (err: Error, finishOpts?: { destroyWorker?: boolean }): Promise<void> => {
        if (run.settled) return;
        run.settled = true;
        if (run.timeoutHandle) clearTimeout(run.timeoutHandle);
        run.opAbortController.abort(err);
        if (activeEntry.activeRun === run) {
          activeEntry.activeRun = null;
        }
        activeEntry.busy = false;
        activeEntry.lastUsedAt = this.now();
        if (finishOpts?.destroyWorker !== false) {
          await this.destroyEntry(activeEntry);
        } else {
          this.scheduleIdleTimer(activeEntry);
        }
        rejectRun(err);
      },
      finishSuccess: async (hasValue: boolean, value: unknown): Promise<void> => {
        if (run.settled) return;
        if (opts.signal?.aborted) {
          await run.finishError(makeAbortError(opts.signal.reason), { destroyWorker: true });
          return;
        }
        run.settled = true;
        if (run.timeoutHandle) clearTimeout(run.timeoutHandle);
        if (activeEntry.activeRun === run) {
          activeEntry.activeRun = null;
        }
        activeEntry.busy = false;
        activeEntry.lastUsedAt = this.now();
        this.scheduleIdleTimer(activeEntry);
        const scrubbedLogs = run.rawLogs.map((line) => host.redactText(line));
        resolveRun({
          hasResult: hasValue,
          ...(hasValue ? { result: boundAndSanitizeResult(value, host.redactText) } : {}),
          logs: scrubbedLogs,
          opsExecuted: run.opsExecuted,
          durationMs: Math.max(0, Date.now() - startedAt),
          replReused,
        });
      },
    };

    activeEntry.activeRun = run;
    opts.signal?.addEventListener("abort", run.onExternalAbort, { once: true });

    run.timeoutHandle = setTimeout(() => {
      void run.finishError(
        new MobileCuaError(
          "SCRIPT_TIMEOUT",
          `Mobile CUA script timed out after ${timeoutMs}ms`,
        ),
        { destroyWorker: true },
      );
    }, timeoutMs);
    run.timeoutHandle.unref();

    try {
      const transformedScript = rewriteTopLevelBindingsForRepl(opts.script);
      activeEntry.port1.postMessage({ type: "exec", runId, script: transformedScript });
      return await runPromise;
    } finally {
      opts.signal?.removeEventListener("abort", run.onExternalAbort);
      if (run.timeoutHandle) clearTimeout(run.timeoutHandle);
    }
  }

  public async dispose(): Promise<void> {
    const all = [...this.entries.values()];
    this.entries.clear();
    await Promise.all(all.map((entry) => this.destroyEntry(entry)));
  }
}
