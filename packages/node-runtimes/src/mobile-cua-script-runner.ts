import { MessageChannel, Worker } from "node:worker_threads";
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

export const ALLOWED_MOBILE_CUA_SCRIPT_OPS = [
  "snapshot",
  "find",
  "exists",
  "waitFor",
  "tap",
  "doubleTap",
  "longPress",
  "tapMatch",
  "swipe",
  "typeText",
  "pressKey",
  "back",
  "home",
  "foregroundApp",
  "sleep",
] as const;

export type MobileCuaScriptOpName = (typeof ALLOWED_MOBILE_CUA_SCRIPT_OPS)[number];

const ALLOWED_OP_SET = new Set<string>(ALLOWED_MOBILE_CUA_SCRIPT_OPS);
const DANGEROUS_OBJECT_KEYS = new Set<string>(["__proto__", "constructor", "prototype"]);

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
 * Inner-realm bootstrap executed inside `vm.Context({ codeGeneration: { strings: false, wasm: false } })`.
 * Every API object, function, Promise, Error, Array, and plain Object visible to user code is created
 * strictly inside this VM realm. Only primitive JSON strings cross between the VM and the Worker host,
 * eliminating outer-realm `.constructor.constructor` sandbox escapes.
 */
const INNER_VM_BOOTSTRAP = String.raw`
"use strict";
(function __nousMobileCuaSandboxBootstrap(sendOpJson, sendLogJson, sendDoneJson) {
  let nextReqId = 1;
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
    let payload;
    try {
      payload = JSON.stringify({ id, op, args });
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
    sendLogJson(line);
  });

  const devMethods = Object.create(null);
  devMethods.snapshot = Object.freeze(async function snapshot(opts) { return invoke("snapshot", [opts]); });
  devMethods.find = Object.freeze(async function find(query) { return invoke("find", [query]); });
  devMethods.exists = Object.freeze(async function exists(query) { return invoke("exists", [query]); });
  devMethods.waitFor = Object.freeze(async function waitFor(query) { return invoke("waitFor", [query]); });
  devMethods.tap = Object.freeze(async function tap(opts) { return invoke("tap", [opts]); });
  devMethods.doubleTap = Object.freeze(async function doubleTap(opts) { return invoke("doubleTap", [opts]); });
  devMethods.longPress = Object.freeze(async function longPress(opts) { return invoke("longPress", [opts]); });
  devMethods.tapMatch = Object.freeze(async function tapMatch(query) { return invoke("tapMatch", [query]); });
  devMethods.swipe = Object.freeze(async function swipe(opts) { return invoke("swipe", [opts]); });
  devMethods.typeText = Object.freeze(async function typeText(opts) { return invoke("typeText", [opts]); });
  devMethods.pressKey = Object.freeze(async function pressKey(opts) { return invoke("pressKey", [opts]); });
  devMethods.back = Object.freeze(async function back() { return invoke("back", []); });
  devMethods.home = Object.freeze(async function home() { return invoke("home", []); });
  devMethods.foregroundApp = Object.freeze(async function foregroundApp() { return invoke("foregroundApp", []); });
  devMethods.sleep = Object.freeze(async function sleep(ms) { return invoke("sleep", [ms]); });
  devMethods.log = log;

  const dev = Object.freeze(devMethods);

  const safeConsole = Object.freeze(
    Object.assign(Object.create(null), {
      log,
      info: log,
      warn: log,
      error: log,
    }),
  );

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

  function runUserFn(fn) {
    if (typeof fn !== "function") {
      sendDoneJson(JSON.stringify({ ok: false, error: "Invalid mobile CUA script body" }));
      return;
    }
    Promise.resolve()
      .then(() => fn(dev, log))
      .then(
        (value) => {
          if (value === undefined) {
            sendDoneJson(JSON.stringify({ ok: true, hasValue: false }));
            return;
          }
          try {
            const encoded = JSON.stringify({ ok: true, hasValue: true, value });
            sendDoneJson(encoded);
          } catch {
            sendDoneJson(
              JSON.stringify({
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
          sendDoneJson(JSON.stringify({ ok: false, error: String(message || "Script failed") }));
        },
      );
  }

  return Object.freeze({ onHostMessageJson, runUserFn });
})
`;

/**
 * Worker bootstrap evaluated inside a short-lived `worker_threads.Worker` with `env: {}` and strict `resourceLimits`.
 * Compiles and executes user script strictly inside the isolated `vm.Context`.
 * NEVER calls `process.exit(0)` after posting `done` (parent terminates cleanly).
 */
const WORKER_BOOTSTRAP_SOURCE = String.raw`
"use strict";
const vm = require("node:vm");
const { workerData } = require("node:worker_threads");

const { script, port, innerBootstrap } = workerData;

function failAndPost(message) {
  try {
    port.postMessage({ type: "done", ok: false, error: String(message || "Script failed") });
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
        op: parsed.op,
        args: Array.isArray(parsed.args) ? parsed.args : [],
      });
    } catch {
      // ignore malformed op payload
    }
  };

  const sendLogJson = (line) => {
    try {
      port.postMessage({ type: "log", line: String(line) });
    } catch {
      // ignore
    }
  };

  const sendDoneJson = (jsonStr) => {
    try {
      const parsed = JSON.parse(String(jsonStr));
      port.postMessage({
        type: "done",
        ok: Boolean(parsed.ok),
        hasValue: Boolean(parsed.hasValue),
        value: parsed.value,
        error: parsed.error,
      });
    } catch (err) {
      port.postMessage({
        type: "done",
        ok: false,
        error: err instanceof Error ? err.message : String(err),
      });
    }
  };

  const bridge = setup(sendOpJson, sendLogJson, sendDoneJson);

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
    }
  });

  const wrappedSource =
    '"use strict";\n(async function __nousMobileCuaScript(dev, log) {\n' +
    String(script) +
    "\n})";

  const userFn = new vm.Script(wrappedSource, {
    filename: "nous-mobile-cua-user-script.js",
    importModuleDynamically() {
      throw new Error("Dynamic import is disabled in mobile CUA script sandbox");
    },
  }).runInContext(context);

  bridge.runUserFn(userFn);
} catch (err) {
  failAndPost(err instanceof Error ? err.message : String(err));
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
  const opAbortController = new AbortController();
  const rawLogs: string[] = [];
  let logBytes = 0;
  let opsExecuted = 0;
  let settled = false;
  let doneReceived = false;
  let worker: Worker | null = null;
  let timeoutHandle: ReturnType<typeof setTimeout> | null = null;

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

  const finishError = async (err: Error): Promise<void> => {
    if (settled) return;
    settled = true;
    if (timeoutHandle) clearTimeout(timeoutHandle);
    opAbortController.abort(err);
    await terminateWorkerCleanly();
    rejectRun(err);
  };

  const finishSuccess = async (hasValue: boolean, value: unknown): Promise<void> => {
    if (settled) return;
    if (opts.signal?.aborted) {
      await finishError(makeAbortError(opts.signal.reason));
      return;
    }
    settled = true;
    if (timeoutHandle) clearTimeout(timeoutHandle);
    await terminateWorkerCleanly();
    const scrubbedLogs = rawLogs.map((line) => host.redactText(line));
    resolveRun({
      hasResult: hasValue,
      ...(hasValue ? { result: boundAndSanitizeResult(value, host.redactText) } : {}),
      logs: scrubbedLogs,
      opsExecuted,
      durationMs: Math.max(0, Date.now() - startedAt),
    });
  };

  const onExternalAbort = () => {
    void finishError(makeAbortError(opts.signal?.reason));
  };
  opts.signal?.addEventListener("abort", onExternalAbort, { once: true });

  timeoutHandle = setTimeout(() => {
    void finishError(
      new MobileCuaError(
        "SCRIPT_TIMEOUT",
        `Mobile CUA script timed out after ${timeoutMs}ms`,
      ),
    );
  }, timeoutMs);
  timeoutHandle.unref();

  let opQueue: Promise<void> = Promise.resolve();

  try {
    worker = new Worker(WORKER_BOOTSTRAP_SOURCE, {
      eval: true,
      env: {},
      execArgv: [],
      workerData: {
        script: opts.script,
        port: port2,
        innerBootstrap: INNER_VM_BOOTSTRAP,
      },
      transferList: [port2],
      resourceLimits: {
        maxOldGenerationSizeMb: 64,
        maxYoungGenerationSizeMb: 16,
        codeRangeSizeMb: 16,
        stackSizeMb: 2,
      },
    });

    worker.on("error", (err) => {
      void finishError(
        err instanceof Error
          ? new Error(`MOBILE_CUA_SCRIPT_ERROR: ${host.redactText(err.message)}`)
          : new Error(`MOBILE_CUA_SCRIPT_ERROR: ${host.redactText(String(err))}`),
      );
    });

    worker.on("exit", (code) => {
      if (settled || doneReceived) return;
      setImmediate(() => {
        if (settled || doneReceived) return;
        void finishError(
          new Error(
            `MOBILE_CUA_SCRIPT_ERROR: Mobile CUA script worker exited unexpectedly (code ${code})`,
          ),
        );
      });
    });

    port1.on("message", (msg: unknown) => {
      if (settled || !msg || typeof msg !== "object") return;
      const record = msg as Record<string, unknown>;

      if (record.type === "log") {
        if (
          rawLogs.length >= MAX_MOBILE_CUA_SCRIPT_LOG_ENTRIES ||
          logBytes >= MAX_MOBILE_CUA_SCRIPT_LOG_BYTES
        ) {
          return;
        }
        const rawLine = typeof record.line === "string" ? record.line : String(record.line ?? "");
        const redacted = host.redactText(rawLine);
        const remainingBytes = MAX_MOBILE_CUA_SCRIPT_LOG_BYTES - logBytes;
        const lineBytes = Buffer.byteLength(redacted, "utf-8");
        if (lineBytes <= remainingBytes) {
          rawLogs.push(redacted);
          logBytes += lineBytes;
        } else if (remainingBytes > 16) {
          const clipped = Buffer.from(redacted, "utf-8")
            .subarray(0, remainingBytes - 3)
            .toString("utf-8");
          rawLogs.push(`${clipped}...`);
          logBytes = MAX_MOBILE_CUA_SCRIPT_LOG_BYTES;
        }
        return;
      }

      if (record.type === "done") {
        doneReceived = true;
        opQueue = opQueue.then(async () => {
          if (settled) return;
          if (record.ok) {
            await finishSuccess(Boolean(record.hasValue), record.value);
          } else {
            const errMsg =
              typeof record.error === "string" && record.error.trim().length > 0
                ? host.redactText(record.error)
                : "Mobile CUA script failed";
            await finishError(new Error(`MOBILE_CUA_SCRIPT_ERROR: ${errMsg}`));
          }
        });
        return;
      }

      if (record.type === "op") {
        const id = record.id;
        const op = typeof record.op === "string" ? record.op : "";
        const args = Array.isArray(record.args) ? record.args : [];

        opQueue = opQueue.then(async () => {
          if (settled) return;

          if (opts.signal?.aborted || opAbortController.signal.aborted) {
            await finishError(
              makeAbortError(opts.signal?.reason ?? opAbortController.signal.reason),
            );
            return;
          }

          if (!ALLOWED_OP_SET.has(op)) {
            await finishError(
              new MobileCuaError(
                "UNSUPPORTED_ACTION",
                `Operation "${op}" is not allowed in mobile CUA scripts`,
              ),
            );
            return;
          }

          if (opsExecuted >= maxOps) {
            await finishError(
              new MobileCuaError(
                "SCRIPT_MAX_OPS_EXCEEDED",
                `Mobile CUA script exceeded maxOps limit (${maxOps})`,
              ),
            );
            return;
          }

          const remainingMs = deadline - Date.now();
          if (remainingMs <= 0) {
            await finishError(
              new MobileCuaError(
                "SCRIPT_TIMEOUT",
                `Mobile CUA script timed out after ${timeoutMs}ms`,
              ),
            );
            return;
          }

          opsExecuted += 1;
          const typedOp = op as MobileCuaScriptOpName;

          try {
            let value: unknown;
            if (typedOp === "sleep") {
              const rawMs = typeof args[0] === "number" && Number.isFinite(args[0]) ? args[0] : 0;
              const clampedMs = Math.max(
                0,
                Math.min(MAX_MOBILE_CUA_SCRIPT_SLEEP_MS, Math.trunc(rawMs)),
              );
              const effectiveMs = Math.min(clampedMs, Math.max(1, deadline - Date.now()));
              await sleepAbortable(effectiveMs, opAbortController.signal);
              value = undefined;
            } else {
              value = await host.executeOp(typedOp, args, {
                signal: opAbortController.signal,
                remainingMs: Math.max(1, deadline - Date.now()),
              });
            }

            if (opts.signal?.aborted) {
              await finishError(makeAbortError(opts.signal.reason));
              return;
            }
            if (!settled) {
              port1.postMessage({ type: "op_result", id, ok: true, value });
            }
          } catch (err) {
            if (opts.signal?.aborted) {
              await finishError(makeAbortError(opts.signal.reason));
              return;
            }
            if (host.isFatalSecurityError?.(err)) {
              await finishError(err instanceof Error ? err : new Error(String(err)));
              return;
            }
            if (!settled) {
              const message = host.redactText(err instanceof Error ? err.message : String(err));
              port1.postMessage({ type: "op_result", id, ok: false, error: message });
            }
          }
        });
      }
    });

    return await runPromise;
  } finally {
    opts.signal?.removeEventListener("abort", onExternalAbort);
    if (timeoutHandle) clearTimeout(timeoutHandle);
    await terminateWorkerCleanly();
  }
}
