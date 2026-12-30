import { MessageChannel, Worker } from "node:worker_threads";

export const DEFAULT_BROWSER_SCRIPT_MAX_OPS = 40;
export const MAX_BROWSER_SCRIPT_MAX_OPS = 80;
export const DEFAULT_BROWSER_SCRIPT_TIMEOUT_MS = 25_000;
export const MAX_BROWSER_SCRIPT_TIMEOUT_MS = 60_000;
export const MAX_BROWSER_SCRIPT_SLEEP_MS = 5_000;
export const MAX_BROWSER_SCRIPT_LOG_ENTRIES = 64;
export const MAX_BROWSER_SCRIPT_LOG_BYTES = 16 * 1024;
export const MAX_BROWSER_SCRIPT_RESULT_BYTES = 64 * 1024;

export const ALLOWED_BROWSER_SCRIPT_OPS = [
  "open",
  "back",
  "forward",
  "reload",
  "url",
  "click",
  "dblclick",
  "hover",
  "fill",
  "insertText",
  "press",
  "select",
  "scroll",
  "waitFor",
  "exists",
  "assert",
  "frame",
  "dialog",
  "snapshot",
  "screenshot",
  "text",
  "extract",
  "sleep",
] as const;

export type BrowserScriptOpName = (typeof ALLOWED_BROWSER_SCRIPT_OPS)[number];

const ALLOWED_OP_SET = new Set<string>(ALLOWED_BROWSER_SCRIPT_OPS);

export interface BrowserScriptRunnerHost {
  /** Lock-free check whether the lease is paused for human takeover. */
  isPaused(): { paused: boolean; takeoverId?: string };
  /** Subscribe to immediate lock-free pause interrupts triggered mid-script. */
  onPauseInterrupt(listener: (takeoverId?: string) => void): () => void;
  /** Execute one allowlisted op on the leased tab with an abort signal and remaining time budget. */
  executeOp(
    op: BrowserScriptOpName,
    args: unknown[],
    opts: { signal: AbortSignal; remainingMs: number },
  ): Promise<unknown>;
  /** Redact secrets and sensitive URLs from log lines and serialized return values. */
  redactText(text: string): string;
}

export interface BrowserScriptRunOptions {
  script: string;
  maxOps?: number;
  timeoutMs?: number;
  signal?: AbortSignal;
}

export interface BrowserScriptRunResult {
  status: "completed" | "paused";
  takeoverId?: string;
  result?: unknown;
  logs: string[];
  opsExecuted: number;
  durationMs: number;
}

export interface BrowserScriptFailureDetails {
  logs: string[];
  opsExecuted: number;
  durationMs: number;
  recoverable: boolean;
}

export class BrowserScriptExecutionError extends Error {
  constructor(
    message: string,
    public readonly details: BrowserScriptFailureDetails,
  ) {
    super(message);
    this.name = "BrowserScriptExecutionError";
  }
}

/**
 * Inner-realm bootstrap executed inside `vm.Context({ codeGeneration: { strings: false, wasm: false } })`.
 * Every API object, function, Promise, Error, Array, and plain Object visible to user code is created
 * strictly inside this VM realm. Only primitive JSON strings cross between the VM and the Worker host,
 * eliminating outer-realm `.constructor.constructor` sandbox escapes.
 */
const INNER_VM_BOOTSTRAP = String.raw`
"use strict";
(function __nousSandboxBootstrap(sendOpJson, sendLogJson, sendDoneJson) {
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
      return Promise.reject(new Error("Browser script arguments for page." + op + " must be JSON-serializable"));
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
      entry.reject(new Error(String(parsed.error || "Browser script operation failed")));
    }
  }

  const pageMethods = Object.create(null);
  pageMethods.open = Object.freeze(async function open(url) { return invoke("open", [url]); });
  pageMethods.goto = pageMethods.open;
  pageMethods.back = Object.freeze(async function back() { return invoke("back", []); });
  pageMethods.forward = Object.freeze(async function forward() { return invoke("forward", []); });
  pageMethods.reload = Object.freeze(async function reload() { return invoke("reload", []); });
  pageMethods.url = Object.freeze(async function url() { return invoke("url", []); });
  pageMethods.getUrl = pageMethods.url;
  pageMethods.click = Object.freeze(async function click(target) { return invoke("click", [target]); });
  pageMethods.dblclick = Object.freeze(async function dblclick(target) { return invoke("dblclick", [target]); });
  pageMethods.hover = Object.freeze(async function hover(target) { return invoke("hover", [target]); });
  pageMethods.fill = Object.freeze(async function fill(target, value) { return invoke("fill", [target, value]); });
  pageMethods.insertText = Object.freeze(async function insertText(value) { return invoke("insertText", [value]); });
  pageMethods.press = Object.freeze(async function press(key) { return invoke("press", [key]); });
  pageMethods.select = Object.freeze(async function select(target, value, opts) { return invoke("select", [target, value, opts]); });
  pageMethods.scroll = Object.freeze(async function scroll(opts) { return invoke("scroll", [opts]); });
  pageMethods.waitFor = Object.freeze(async function waitFor(opts) { return invoke("waitFor", [opts]); });
  pageMethods.exists = Object.freeze(async function exists(selector, timeoutMs) { return invoke("exists", [selector, timeoutMs]); });
  pageMethods.assert = Object.freeze(function assert(condOrSpec, message) {
    if (condOrSpec && typeof condOrSpec === "object") {
      return invoke("assert", [condOrSpec, message]);
    }
    if (!condOrSpec) {
      throw new Error(message ? ("Assertion failed: " + String(message)) : "Assertion failed");
    }
    return true;
  });
  pageMethods.frame = Object.freeze(async function frame(target) { return invoke("frame", [target]); });
  pageMethods.dialog = Object.freeze(async function dialog(action, value) { return invoke("dialog", [action, value]); });
  pageMethods.snapshot = Object.freeze(async function snapshot(opts) { return invoke("snapshot", [opts]); });
  pageMethods.screenshot = Object.freeze(async function screenshot(opts) { return invoke("screenshot", [opts]); });
  pageMethods.text = Object.freeze(async function text(target) { return invoke("text", [target]); });
  pageMethods.getText = pageMethods.text;
  pageMethods.extract = Object.freeze(async function extract(spec) { return invoke("extract", [spec]); });
  pageMethods.sleep = Object.freeze(async function sleep(ms) { return invoke("sleep", [ms]); });

  const AVAILABLE_PAGE_METHODS = [
    "open", "goto", "back", "forward", "reload", "url", "getUrl",
    "click", "dblclick", "hover", "fill", "insertText", "press",
    "select", "scroll", "waitFor", "exists", "assert", "frame",
    "dialog", "snapshot", "screenshot", "text", "getText", "extract", "sleep",
  ];
  const FORBIDDEN_PAGE_PROPS = new Set(["cdp", "evaluate", "eval", "upload"]);
  const PASSTHROUGH_UNDEFINED_PROPS = new Set([
    "then", "catch", "finally", "toJSON", "valueOf", "toString", "inspect",
    "constructor", "__proto__", "prototype",
  ]);
  const frozenPageMethods = Object.freeze(pageMethods);
  const page = new Proxy(frozenPageMethods, {
    get(target, prop) {
      if (typeof prop === "symbol") return undefined;
      if (Object.prototype.hasOwnProperty.call(target, prop)) {
        return target[prop];
      }
      if (FORBIDDEN_PAGE_PROPS.has(prop) || PASSTHROUGH_UNDEFINED_PROPS.has(prop)) {
        return undefined;
      }
      throw new TypeError(
        'Unknown page method "page.' + String(prop) +
        '". Available methods: ' + AVAILABLE_PAGE_METHODS.join(", ")
      );
    },
    set() {
      throw new TypeError("Cannot assign to frozen page object");
    },
    defineProperty() {
      throw new TypeError("Cannot define property on frozen page object");
    },
    deleteProperty() {
      throw new TypeError("Cannot delete property on frozen page object");
    },
  });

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

  Object.defineProperty(globalThis, "page", {
    value: page,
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

  function runUserFn(fn) {
    if (typeof fn !== "function") {
      sendDoneJson(JSON.stringify({ ok: false, error: "Invalid browser script body" }));
      return;
    }
    Promise.resolve()
      .then(() => fn(page, log))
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
 */
const WORKER_BOOTSTRAP_SOURCE = String.raw`
"use strict";
const vm = require("node:vm");
const { workerData } = require("node:worker_threads");

const { script, port, innerBootstrap } = workerData;

function failAndClose(message) {
  try {
    port.postMessage({ type: "done", ok: false, error: String(message || "Script failed") });
  } catch {
    // ignore post failure during shutdown
  }
}

try {
  const sandbox = Object.create(null);
  const context = vm.createContext(sandbox, {
    name: "nous-browser-script",
    codeGeneration: { strings: false, wasm: false },
  });

  const setup = new vm.Script(innerBootstrap, {
    filename: "nous-sandbox-bootstrap.js",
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
    // Keep port open so the Worker does not exit(0) and race ahead of port1
    // message delivery; the parent terminates the Worker cleanly once done settles.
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
    '"use strict";\n(async function __nousBrowserScript(page, log) {\n' +
    String(script) +
    "\n})";

  const userFn = new vm.Script(wrappedSource, {
    filename: "nous-browser-user-script.js",
    importModuleDynamically() {
      throw new Error("Dynamic import is disabled in browser script sandbox");
    },
  }).runInContext(context);

  bridge.runUserFn(userFn);
} catch (err) {
  failAndClose(err instanceof Error ? err.message : String(err));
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
      if (v === undefined) continue;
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
    if (encoded !== undefined && Buffer.byteLength(encoded, "utf-8") > MAX_BROWSER_SCRIPT_RESULT_BYTES) {
      const truncated = encoded.slice(0, MAX_BROWSER_SCRIPT_RESULT_BYTES);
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
      ? `Browser script aborted: ${reason.message}`
      : typeof reason === "string" && reason.trim()
        ? `Browser script aborted: ${reason}`
        : "Browser script aborted",
  );
  err.name = "AbortError";
  return err;
}

async function sleepAbortable(ms: number, signal: AbortSignal): Promise<void> {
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
    signal.addEventListener("abort", onAbort, { once: true });
  });
}

/**
 * Runs a capability-restricted JavaScript browser script inside an isolated short-lived
 * `worker_threads.Worker` + `vm.Context({ codeGeneration: { strings: false, wasm: false } })`.
 *
 * Guarantees:
 * - Zero host capabilities (`env: {}`, no `fs`/`process`/`require`/`fetch`/`eval`/`Function`).
 * - Strictly allowlisted `page.*` operations routed via MessagePort back to `BrowserBridge`.
 * - Hard wall-clock timeout and `maxOps` bounds with clean `await worker.terminate()`.
 * - Immediate Hard-Stop on lease pause / human takeover / abort, discarding buffered business logs.
 */
export async function runSandboxedBrowserScript(
  host: BrowserScriptRunnerHost,
  opts: BrowserScriptRunOptions,
): Promise<BrowserScriptRunResult> {
  const startedAt = Date.now();
  const maxOps = Math.max(
    1,
    Math.min(MAX_BROWSER_SCRIPT_MAX_OPS, Math.trunc(opts.maxOps ?? DEFAULT_BROWSER_SCRIPT_MAX_OPS)),
  );
  const timeoutMs = Math.max(
    1,
    Math.min(
      MAX_BROWSER_SCRIPT_TIMEOUT_MS,
      Math.trunc(opts.timeoutMs ?? DEFAULT_BROWSER_SCRIPT_TIMEOUT_MS),
    ),
  );

  // Fast-path Hard-Stop if already paused or aborted before spawning Worker
  const prePause = host.isPaused();
  if (prePause.paused) {
    return {
      status: "paused",
      ...(prePause.takeoverId ? { takeoverId: prePause.takeoverId } : {}),
      logs: [],
      opsExecuted: 0,
      durationMs: Math.max(0, Date.now() - startedAt),
    };
  }
  if (opts.signal?.aborted) {
    throw makeAbortError(opts.signal.reason);
  }

  const deadline = startedAt + timeoutMs;
  const { port1, port2 } = new MessageChannel();
  const opAbortController = new AbortController();
  const logs: string[] = [];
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

  let resolveRun!: (result: BrowserScriptRunResult) => void;
  let rejectRun!: (err: Error) => void;
  const runPromise = new Promise<BrowserScriptRunResult>((resolve, reject) => {
    resolveRun = resolve;
    rejectRun = reject;
  });

  const finishPaused = async (takeoverId?: string): Promise<void> => {
    if (settled) return;
    settled = true;
    if (timeoutHandle) clearTimeout(timeoutHandle);
    // Discard buffered business logs on Hard-Stop
    logs.length = 0;
    logBytes = 0;
    opAbortController.abort(new Error("Browser lease paused for human takeover"));
    await terminateWorkerCleanly();
    resolveRun({
      status: "paused",
      ...(takeoverId ? { takeoverId } : {}),
      logs: [],
      opsExecuted,
      durationMs: Math.max(0, Date.now() - startedAt),
    });
  };

  const finishError = async (err: Error, discardLogs = false): Promise<void> => {
    if (settled) return;
    settled = true;
    if (timeoutHandle) clearTimeout(timeoutHandle);
    if (discardLogs) {
      logs.length = 0;
      logBytes = 0;
    }
    opAbortController.abort(err);
    await terminateWorkerCleanly();
    rejectRun(err);
  };

  const finishSuccess = async (hasValue: boolean, value: unknown): Promise<void> => {
    if (settled) return;
    // Re-check pause one last time before committing results
    const postPause = host.isPaused();
    if (postPause.paused) {
      await finishPaused(postPause.takeoverId);
      return;
    }
    settled = true;
    if (timeoutHandle) clearTimeout(timeoutHandle);
    await terminateWorkerCleanly();
    resolveRun({
      status: "completed",
      ...(hasValue ? { result: boundAndSanitizeResult(value, host.redactText) } : {}),
      logs: [...logs],
      opsExecuted,
      durationMs: Math.max(0, Date.now() - startedAt),
    });
  };

  const unsubscribePause = host.onPauseInterrupt((takeoverId) => {
    void finishPaused(takeoverId);
  });

  const onExternalAbort = () => {
    void finishError(makeAbortError(opts.signal?.reason), true);
  };
  opts.signal?.addEventListener("abort", onExternalAbort, { once: true });

  timeoutHandle = setTimeout(() => {
    void finishError(
      new Error(`Browser script timed out after ${timeoutMs}ms`),
      false,
    );
  }, timeoutMs);

  // Serialize op execution strictly one-at-a-time per script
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
          ? new Error(`BROWSER_SCRIPT_ERROR: ${host.redactText(err.message)}`)
          : new Error(`BROWSER_SCRIPT_ERROR: ${host.redactText(String(err))}`),
      );
    });

    worker.on("exit", (code) => {
      if (settled || doneReceived) return;
      setImmediate(() => {
        if (settled || doneReceived) return;
        void finishError(
          new Error(`BROWSER_SCRIPT_ERROR: Browser script worker exited unexpectedly (code ${code})`),
        );
      });
    });

    port1.on("message", (msg: unknown) => {
      if (settled || !msg || typeof msg !== "object") return;
      const record = msg as Record<string, unknown>;

      if (record.type === "log") {
        if (logs.length >= MAX_BROWSER_SCRIPT_LOG_ENTRIES || logBytes >= MAX_BROWSER_SCRIPT_LOG_BYTES) {
          return;
        }
        const rawLine = typeof record.line === "string" ? record.line : String(record.line ?? "");
        const redacted = host.redactText(rawLine);
        const remainingBytes = MAX_BROWSER_SCRIPT_LOG_BYTES - logBytes;
        const lineBytes = Buffer.byteLength(redacted, "utf-8");
        if (lineBytes <= remainingBytes) {
          logs.push(redacted);
          logBytes += lineBytes;
        } else if (remainingBytes > 16) {
          const clipped = Buffer.from(redacted, "utf-8")
            .subarray(0, remainingBytes - 3)
            .toString("utf-8");
          logs.push(`${clipped}...`);
          logBytes = MAX_BROWSER_SCRIPT_LOG_BYTES;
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
                : "Browser script failed";
            const isSandboxCodeGenOrImportBlock =
              /code generation from strings disallowed|dynamic import is disabled|BROWSER_SCRIPT_OP_FORBIDDEN/i.test(
                errMsg,
              );
            await finishError(
              new BrowserScriptExecutionError(`BROWSER_SCRIPT_ERROR: ${errMsg}`, {
                logs: [...logs],
                opsExecuted,
                durationMs: Math.max(0, Date.now() - startedAt),
                recoverable: !isSandboxCodeGenOrImportBlock,
              }),
            );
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

          // Hard-Stop check before EVERY op
          const pauseState = host.isPaused();
          if (pauseState.paused) {
            await finishPaused(pauseState.takeoverId);
            return;
          }
          if (opts.signal?.aborted || opAbortController.signal.aborted) {
            await finishError(makeAbortError(opts.signal?.reason ?? opAbortController.signal.reason), true);
            return;
          }

          if (!ALLOWED_OP_SET.has(op)) {
            await finishError(
              new Error(`BROWSER_SCRIPT_OP_FORBIDDEN: Operation "${op}" is not allowed in browser scripts`),
            );
            return;
          }

          if (opsExecuted >= maxOps) {
            await finishError(
              new Error(`BROWSER_SCRIPT_MAX_OPS_EXCEEDED: Browser script exceeded maxOps limit (${maxOps})`),
            );
            return;
          }

          const remainingMs = deadline - Date.now();
          if (remainingMs <= 0) {
            await finishError(new Error(`Browser script timed out after ${timeoutMs}ms`));
            return;
          }

          opsExecuted += 1;
          const typedOp = op as BrowserScriptOpName;

          try {
            let value: unknown;
            if (typedOp === "sleep") {
              const rawMs = typeof args[0] === "number" && Number.isFinite(args[0]) ? args[0] : 0;
              const clampedMs = Math.max(0, Math.min(MAX_BROWSER_SCRIPT_SLEEP_MS, Math.trunc(rawMs)));
              const effectiveMs = Math.min(clampedMs, Math.max(1, deadline - Date.now()));
              await sleepAbortable(effectiveMs, opAbortController.signal);
              value = undefined;
            } else {
              value = await host.executeOp(typedOp, args, {
                signal: opAbortController.signal,
                remainingMs: Math.max(1, deadline - Date.now()),
              });
            }

            // Re-check pause after op completes before handing data back to the script
            const afterPause = host.isPaused();
            if (afterPause.paused) {
              await finishPaused(afterPause.takeoverId);
              return;
            }
            if (!settled) {
              port1.postMessage({ type: "op_result", id, ok: true, value });
            }
          } catch (err) {
            const afterPause = host.isPaused();
            if (afterPause.paused) {
              await finishPaused(afterPause.takeoverId);
              return;
            }
            if (opts.signal?.aborted) {
              await finishError(makeAbortError(opts.signal.reason), true);
              return;
            }
            // Security guard errors (domain/scheme/lease-gone) terminate the script immediately
            // rather than allowing a script catch block to swallow containment failures.
            if (
              err instanceof Error &&
              /^(?:BROWSER_DOMAIN_BLOCKED|BROWSER_SCHEME_BLOCKED|BROWSER_LEASE_GONE)\b/.test(
                err.message,
              )
            ) {
              await finishError(err);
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
    unsubscribePause();
    opts.signal?.removeEventListener("abort", onExternalAbort);
    if (timeoutHandle) clearTimeout(timeoutHandle);
    await terminateWorkerCleanly();
  }
}
