import { MessageChannel, Worker } from "node:worker_threads";

export const DEFAULT_DESKTOP_CUA_SCRIPT_MAX_OPS = 40;
export const MAX_DESKTOP_CUA_SCRIPT_MAX_OPS = 80;
export const DEFAULT_DESKTOP_CUA_SCRIPT_TIMEOUT_MS = 25_000;
export const MAX_DESKTOP_CUA_SCRIPT_TIMEOUT_MS = 60_000;
export const MAX_DESKTOP_CUA_SCRIPT_SLEEP_MS = 5_000;
export const MAX_DESKTOP_CUA_SCRIPT_LOG_ENTRIES = 64;
export const MAX_DESKTOP_CUA_SCRIPT_LOG_BYTES = 16 * 1024;
export const MAX_DESKTOP_CUA_SCRIPT_RESULT_BYTES = 64 * 1024;

export const ALLOWED_DESKTOP_CUA_SCRIPT_OPS = [
  "snapshot",
  "find",
  "exists",
  "waitFor",
  "click",
  "doubleClick",
  "rightClick",
  "clickMatch",
  "typeText",
  "setValue",
  "pressKey",
  "scroll",
  "focus",
  "sleep",
] as const;

export type DesktopCuaScriptOpName = (typeof ALLOWED_DESKTOP_CUA_SCRIPT_OPS)[number];

const ALLOWED_OP_SET = new Set<string>(ALLOWED_DESKTOP_CUA_SCRIPT_OPS);
const DANGEROUS_OBJECT_KEYS = new Set<string>(["__proto__", "constructor", "prototype"]);

export interface DesktopCuaScriptRunnerHost {
  /** Execute one allowlisted single-window op with an abort signal and remaining time budget. */
  executeOp(
    op: Exclude<DesktopCuaScriptOpName, "sleep">,
    args: unknown[],
    opts: { signal: AbortSignal; remainingMs: number },
  ): Promise<unknown>;
  /** Redact secrets and any raw typed inputs from logs, serialized return values, and errors. */
  redactText(text: string): string;
  /**
   * Optional classifier for fatal security/policy/identity errors (e.g. `APP_DENYLISTED`,
   * `WINDOW_NOT_FOUND`, `PASSWORD_FIELD_BLOCKED`) that MUST immediately terminate the script
   * rather than allowing user code to swallow them in a `try/catch`.
   */
  isFatalSecurityError?(err: unknown): boolean;
}

export interface DesktopCuaScriptRunOptions {
  script: string;
  maxOps?: number;
  timeoutMs?: number;
  signal?: AbortSignal;
}

export interface DesktopCuaScriptRunResult {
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
(function __nousDesktopCuaSandboxBootstrap(sendOpJson, sendLogJson, sendDoneJson) {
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
      return Promise.reject(new Error("Desktop CUA script arguments for win." + op + " must be JSON-serializable"));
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
      entry.reject(new Error(String(parsed.error || "Desktop CUA script operation failed")));
    }
  }

  const winMethods = Object.create(null);
  winMethods.snapshot = Object.freeze(async function snapshot(opts) { return invoke("snapshot", [opts]); });
  winMethods.find = Object.freeze(async function find(query) { return invoke("find", [query]); });
  winMethods.exists = Object.freeze(async function exists(query) { return invoke("exists", [query]); });
  winMethods.waitFor = Object.freeze(async function waitFor(query) { return invoke("waitFor", [query]); });
  winMethods.click = Object.freeze(async function click(opts) { return invoke("click", [opts]); });
  winMethods.doubleClick = Object.freeze(async function doubleClick(opts) { return invoke("doubleClick", [opts]); });
  winMethods.rightClick = Object.freeze(async function rightClick(opts) { return invoke("rightClick", [opts]); });
  winMethods.clickMatch = Object.freeze(async function clickMatch(query) { return invoke("clickMatch", [query]); });
  winMethods.typeText = Object.freeze(async function typeText(opts) { return invoke("typeText", [opts]); });
  winMethods.setValue = Object.freeze(async function setValue(opts) { return invoke("setValue", [opts]); });
  winMethods.pressKey = Object.freeze(async function pressKey(opts) { return invoke("pressKey", [opts]); });
  winMethods.scroll = Object.freeze(async function scroll(opts) { return invoke("scroll", [opts]); });
  winMethods.focus = Object.freeze(async function focus() { return invoke("focus", []); });
  winMethods.sleep = Object.freeze(async function sleep(ms) { return invoke("sleep", [ms]); });

  const win = Object.freeze(winMethods);

  const log = Object.freeze(function log(...args) {
    const line = args.map(formatArg).join(" ");
    sendLogJson(line);
  });

  const safeConsole = Object.freeze(
    Object.assign(Object.create(null), {
      log,
      info: log,
      warn: log,
      error: log,
    }),
  );

  Object.defineProperty(globalThis, "win", {
    value: win,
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
      sendDoneJson(JSON.stringify({ ok: false, error: "Invalid desktop CUA script body" }));
      return;
    }
    Promise.resolve()
      .then(() => fn(win, log))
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
 * Compiles and executes the user script strictly inside the isolated `vm.Context`.
 * NEVER calls `process.exit(0)` after posting `done` (avoids MessagePort delivery race).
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
    name: "nous-desktop-cua-script",
    codeGeneration: { strings: false, wasm: false },
  });

  const setup = new vm.Script(innerBootstrap, {
    filename: "nous-desktop-cua-sandbox-bootstrap.js",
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
    // Keep port open so the Worker never races process.exit(0) ahead of MessagePort delivery;
    // the parent terminates the Worker cleanly once the result settles.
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
    '"use strict";\n(async function __nousDesktopCuaScript(win, log) {\n' +
    String(script) +
    "\n})";

  const userFn = new vm.Script(wrappedSource, {
    filename: "nous-desktop-cua-user-script.js",
    importModuleDynamically() {
      throw new Error("Dynamic import is disabled in desktop CUA script sandbox");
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
      Buffer.byteLength(encoded, "utf-8") > MAX_DESKTOP_CUA_SCRIPT_RESULT_BYTES
    ) {
      const truncated = encoded.slice(0, MAX_DESKTOP_CUA_SCRIPT_RESULT_BYTES);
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
      ? `Desktop CUA script aborted: ${reason.message}`
      : typeof reason === "string" && reason.trim()
        ? `Desktop CUA script aborted: ${reason}`
        : "Desktop CUA script aborted",
  );
  err.name = "AbortError";
  return err;
}

export async function sleepAbortable(ms: number, signal: AbortSignal): Promise<void> {
  if (ms <= 0) return;
  if (signal.aborted) {
    throw makeAbortError(signal.reason);
  }
  await new Promise<void>((resolve, reject) => {
    const onAbort = () => {
      clearTimeout(timer);
      reject(makeAbortError(signal.reason));
    };
    const timer = setTimeout(() => {
      signal.removeEventListener("abort", onAbort);
      resolve();
    }, ms);
    timer.unref();
    signal.addEventListener("abort", onAbort, { once: true });
  });
}

/**
 * Runs a single-window capability-restricted JavaScript Desktop CUA script inside an isolated
 * short-lived `worker_threads.Worker` + `vm.Context({ codeGeneration: { strings: false, wasm: false } })`.
 *
 * Guarantees:
 * - Zero host capabilities (`env: {}`, no `fs`/`process`/`require`/`fetch`/`eval`/`Function`/`WebAssembly`).
 * - Strictly allowlisted single-window `win.*` operations routed via MessagePort back to `DesktopCuaBridge`.
 * - Hard wall-clock timeout, `maxOps` bounds, and `AbortSignal` Hard-Stop with clean `await worker.terminate()`.
 * - Final redaction pass over all logs, serialized return values, and errors.
 */
export async function runSandboxedDesktopCuaScript(
  host: DesktopCuaScriptRunnerHost,
  opts: DesktopCuaScriptRunOptions,
): Promise<DesktopCuaScriptRunResult> {
  const startedAt = Date.now();
  const maxOps = Math.max(
    1,
    Math.min(
      MAX_DESKTOP_CUA_SCRIPT_MAX_OPS,
      Math.trunc(opts.maxOps ?? DEFAULT_DESKTOP_CUA_SCRIPT_MAX_OPS),
    ),
  );
  const timeoutMs = Math.max(
    1,
    Math.min(
      MAX_DESKTOP_CUA_SCRIPT_TIMEOUT_MS,
      Math.trunc(opts.timeoutMs ?? DEFAULT_DESKTOP_CUA_SCRIPT_TIMEOUT_MS),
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

  let resolveRun!: (result: DesktopCuaScriptRunResult) => void;
  let rejectRun!: (err: Error) => void;
  const runPromise = new Promise<DesktopCuaScriptRunResult>((resolve, reject) => {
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
    // Final redaction pass covers any log entry emitted before a later typeText/setValue call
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
      new Error(`DESKTOP_CUA_SCRIPT_TIMEOUT: Desktop CUA script timed out after ${timeoutMs}ms`),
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
          ? new Error(`DESKTOP_CUA_SCRIPT_ERROR: ${host.redactText(err.message)}`)
          : new Error(`DESKTOP_CUA_SCRIPT_ERROR: ${host.redactText(String(err))}`),
      );
    });

    worker.on("exit", (code) => {
      if (settled || doneReceived) return;
      setImmediate(() => {
        if (settled || doneReceived) return;
        void finishError(
          new Error(
            `DESKTOP_CUA_SCRIPT_ERROR: Desktop CUA script worker exited unexpectedly (code ${code})`,
          ),
        );
      });
    });

    port1.on("message", (msg: unknown) => {
      if (settled || !msg || typeof msg !== "object") return;
      const record = msg as Record<string, unknown>;

      if (record.type === "log") {
        if (
          rawLogs.length >= MAX_DESKTOP_CUA_SCRIPT_LOG_ENTRIES ||
          logBytes >= MAX_DESKTOP_CUA_SCRIPT_LOG_BYTES
        ) {
          return;
        }
        const rawLine = typeof record.line === "string" ? record.line : String(record.line ?? "");
        const redacted = host.redactText(rawLine);
        const remainingBytes = MAX_DESKTOP_CUA_SCRIPT_LOG_BYTES - logBytes;
        const lineBytes = Buffer.byteLength(redacted, "utf-8");
        if (lineBytes <= remainingBytes) {
          rawLogs.push(redacted);
          logBytes += lineBytes;
        } else if (remainingBytes > 16) {
          const clipped = Buffer.from(redacted, "utf-8")
            .subarray(0, remainingBytes - 3)
            .toString("utf-8");
          rawLogs.push(`${clipped}...`);
          logBytes = MAX_DESKTOP_CUA_SCRIPT_LOG_BYTES;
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
                : "Desktop CUA script failed";
            await finishError(new Error(`DESKTOP_CUA_SCRIPT_ERROR: ${errMsg}`));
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
              new Error(
                `DESKTOP_CUA_SCRIPT_OP_FORBIDDEN: Operation "${op}" is not allowed in desktop CUA scripts`,
              ),
            );
            return;
          }

          if (opsExecuted >= maxOps) {
            await finishError(
              new Error(
                `DESKTOP_CUA_SCRIPT_MAX_OPS_EXCEEDED: Desktop CUA script exceeded maxOps limit (${maxOps})`,
              ),
            );
            return;
          }

          const remainingMs = deadline - Date.now();
          if (remainingMs <= 0) {
            await finishError(
              new Error(
                `DESKTOP_CUA_SCRIPT_TIMEOUT: Desktop CUA script timed out after ${timeoutMs}ms`,
              ),
            );
            return;
          }

          opsExecuted += 1;
          const typedOp = op as DesktopCuaScriptOpName;

          try {
            let value: unknown;
            if (typedOp === "sleep") {
              const rawMs = typeof args[0] === "number" && Number.isFinite(args[0]) ? args[0] : 0;
              const clampedMs = Math.max(
                0,
                Math.min(MAX_DESKTOP_CUA_SCRIPT_SLEEP_MS, Math.trunc(rawMs)),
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
