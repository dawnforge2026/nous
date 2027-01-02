import {
  BrowserFlowSchema,
  type BrowserExtractSpec,
  type BrowserFinalObserve,
  type BrowserFlow,
  type BrowserFlowAssertion,
  type BrowserFlowInputValue,
  type BrowserFlowRunResult,
  type BrowserFlowStep,
  type BrowserPopupDescriptor,
  type BrowserStateSummary,
} from "@nous/protocol";

const TEMPLATE_TOKEN_RE = /\{\{\s*inputs\.([a-zA-Z_][a-zA-Z0-9_-]{0,63})\s*\}\}/g;
const DEFAULT_OPTIONAL_STEP_TIMEOUT_MS = 600;
const DEFAULT_FLOW_TIMEOUT_MS = 45_000;
const DEFAULT_ASSERTION_TIMEOUT_MS = 2_000;

export class BrowserFlowInputError extends Error {
  constructor(message: string) {
    super(`BROWSER_FLOW_INVALID_INPUT: ${message}`);
    this.name = "BrowserFlowInputError";
  }
}

export interface ResolvedFlowInputs {
  values: Record<string, string>;
  declaredKeys: ReadonlySet<string>;
  scrubValues: string[];
}

export function resolveAndValidateFlowInputs(
  flow: BrowserFlow,
  provided?: Record<string, BrowserFlowInputValue>,
): ResolvedFlowInputs {
  const values: Record<string, string> = {};
  const declaredKeys = new Set<string>();
  const scrubValues: string[] = [];

  for (const field of flow.inputs) {
    declaredKeys.add(field.key);
    const rawProvided = provided?.[field.key];
    let resolved: string | undefined;

    if (rawProvided !== undefined) {
      if (field.type === "number") {
        const n = typeof rawProvided === "number" ? rawProvided : Number(rawProvided);
        if (!Number.isFinite(n)) {
          throw new BrowserFlowInputError(`Input "${field.key}" must be a valid number`);
        }
        resolved = String(n);
      } else if (field.type === "boolean") {
        if (typeof rawProvided === "boolean") {
          resolved = rawProvided ? "true" : "false";
        } else if (rawProvided === "true" || rawProvided === "false") {
          resolved = rawProvided;
        } else {
          throw new BrowserFlowInputError(`Input "${field.key}" must be a boolean`);
        }
      } else if (field.type === "select") {
        const strVal = String(rawProvided);
        if (field.options && !field.options.includes(strVal)) {
          throw new BrowserFlowInputError(
            `Input "${field.key}" must be one of [${field.options.join(", ")}]`,
          );
        }
        resolved = strVal;
      } else {
        resolved = String(rawProvided);
      }
    } else if (field.defaultValue !== undefined) {
      resolved = field.defaultValue;
    } else if (field.required) {
      throw new BrowserFlowInputError(`Missing required input "${field.key}"`);
    } else {
      resolved = "";
    }

    values[field.key] = resolved;
    if (resolved.length >= 2) {
      scrubValues.push(resolved);
    }
  }

  // Sort longest first so partial overlaps scrub cleanly
  scrubValues.sort((a, b) => b.length - a.length);
  return { values, declaredKeys, scrubValues };
}

export function interpolateFlowTemplate(
  raw: string,
  resolved: ResolvedFlowInputs,
  fieldLabel: string,
): string {
  if (!raw.includes("{{")) return raw;
  return raw.replace(TEMPLATE_TOKEN_RE, (_full, key: string) => {
    if (!resolved.declaredKeys.has(key)) {
      throw new BrowserFlowInputError(
        `Unknown input placeholder "{{inputs.${key}}}" referenced in ${fieldLabel}`,
      );
    }
    return resolved.values[key] ?? "";
  });
}

export function scrubFlowErrorMessage(
  err: unknown,
  scrubValues: readonly string[],
  redactText: (text: string) => string,
): string {
  let msg = err instanceof Error ? err.message : String(err);
  for (const val of scrubValues) {
    if (val.length >= 2 && msg.includes(val)) {
      msg = msg.split(val).join("[REDACTED_INPUT]");
    }
  }
  return redactText(msg);
}

export interface FlowStepExecutionContext {
  signal: AbortSignal;
  remainingMs: number;
  flowAllowedDomains: readonly string[];
  onHotOp: () => void;
  onCliFallbackOp: () => void;
  onRefsInvalidated: () => void;
  onContainment: (info: { newPopups: BrowserPopupDescriptor[]; tabCount?: number }) => void;
  onDialogOpen: (open: boolean) => void;
}

export interface BrowserFlowExecutionAdapter {
  isPaused: () => { paused: boolean; takeoverId?: string };
  onPauseInterrupt: (listener: (takeoverId?: string) => void) => () => void;
  getCurrentUrl: () => string | undefined;
  isHardSecurityOrLifecycleError: (err: unknown) => boolean;
  redactText: (text: string) => string;
  redactUrl: (url: string) => string;
  executeStep: (
    step: BrowserFlowStep,
    resolved: {
      url?: string;
      value?: string;
      files?: string[];
      savePath?: string;
    },
    ctx: FlowStepExecutionContext,
  ) => Promise<{
    output?: unknown;
    skipped?: boolean;
    matchedLocator?: string;
  }>;
  verifyAssertion: (
    assertion: BrowserFlowAssertion,
    resolvedValue: string | undefined,
    outputs: Readonly<Record<string, unknown>>,
    ctx: FlowStepExecutionContext,
  ) => Promise<{ passed: boolean; error?: string; triedLocators?: string[] }>;
  captureRecoverySnapshot: (signal: AbortSignal) => Promise<string>;
  captureFinalObserve: (
    mode: BrowserFinalObserve,
    signal: AbortSignal,
  ) => Promise<string | undefined>;
}

export interface ExecuteBrowserFlowOptions {
  flow: BrowserFlow;
  inputs?: Record<string, BrowserFlowInputValue>;
  startStepIndex?: number;
  timeoutMs?: number;
  finalObserve?: BrowserFinalObserve;
  signal?: AbortSignal;
}

async function sleepAbortable(ms: number, signal: AbortSignal): Promise<void> {
  if (ms <= 0) return;
  if (signal.aborted) {
    const err = new Error("Browser flow aborted");
    err.name = "AbortError";
    throw err;
  }
  await new Promise<void>((resolve, reject) => {
    const onAbort = () => {
      clearTimeout(timer);
      const err = new Error("Browser flow aborted");
      err.name = "AbortError";
      reject(err);
    };
    const timer = setTimeout(() => {
      signal.removeEventListener("abort", onAbort);
      resolve();
    }, ms);
    timer.unref?.();
    signal.addEventListener("abort", onAbort, { once: true });
  });
}

function interpolateStep(
  step: BrowserFlowStep,
  resolvedInputs: ResolvedFlowInputs,
  stepIndex: number,
): {
  url?: string;
  value?: string;
  files?: string[];
  savePath?: string;
  extract?: BrowserExtractSpec;
} {
  const label = `step[${stepIndex}] (${step.id ?? step.op})`;
  const url =
    step.url !== undefined ? interpolateFlowTemplate(step.url, resolvedInputs, `${label}.url`) : undefined;
  const value =
    step.value !== undefined
      ? interpolateFlowTemplate(step.value, resolvedInputs, `${label}.value`)
      : undefined;
  const files =
    step.files !== undefined
      ? step.files.map((f, fIdx) =>
          interpolateFlowTemplate(f, resolvedInputs, `${label}.files[${fIdx}]`),
        )
      : undefined;
  const savePath =
    step.savePath !== undefined
      ? interpolateFlowTemplate(step.savePath, resolvedInputs, `${label}.savePath`)
      : undefined;
  return { url, value, files, savePath };
}

/**
 * Zero-LLM deterministic browser flow execution engine.
 * - Strictly validates & interpolates inputs
 * - Enforces Hard-Stop on pause/takeover/abort before, during, and after every step
 * - Never downgrades security/lifecycle blocks (`BROWSER_DOMAIN_BLOCKED`, `BROWSER_SCHEME_BLOCKED`,
 *   `BROWSER_LEASE_GONE`, `CDP_NON_LOOPBACK_BLOCKED`, `AbortError`) to `needs_heal`
 * - Returns single-point `needs_heal` with `failedStepIndex`, `failedStep`, `triedLocators`,
 *   and one fresh redacted `snapshot -i` on locator drift or assertion failure
 */
export async function executeBrowserFlow(
  adapter: BrowserFlowExecutionAdapter,
  options: ExecuteBrowserFlowOptions,
): Promise<BrowserFlowRunResult> {
  const startedAt = Date.now();
  const flow = BrowserFlowSchema.parse(options.flow);
  const resolvedInputs = resolveAndValidateFlowInputs(flow, options.inputs);

  const startStepIndex = Math.max(0, Math.trunc(options.startStepIndex ?? 0));
  if (startStepIndex >= flow.steps.length) {
    throw new BrowserFlowInputError(
      `startStepIndex (${startStepIndex}) is out of range for flow "${flow.slug}" (${flow.steps.length} steps)`,
    );
  }

  const totalTimeoutMs = Math.max(1, Math.min(300_000, Math.trunc(options.timeoutMs ?? DEFAULT_FLOW_TIMEOUT_MS)));
  const deadline = startedAt + totalTimeoutMs;
  const finalObserve: BrowserFinalObserve = options.finalObserve ?? "none";

  let opsExecuted = 0;
  let hotChannelOps = 0;
  let cliFallbackOps = 0;
  let refsInvalidated = false;
  let latestTabCount: number | undefined;
  let latestDialogOpen: boolean | undefined;
  const observedPopups: BrowserPopupDescriptor[] = [];
  const seenPopupKeys = new Set<string>();
  const outputs: Record<string, unknown> = {};
  let stepsExecuted = 0;

  const recordPopups = (popups: BrowserPopupDescriptor[]): void => {
    for (const p of popups) {
      const key = `${p.targetId ?? ""}|${p.label ?? ""}|${p.url}`;
      if (!seenPopupKeys.has(key)) {
        seenPopupKeys.add(key);
        observedPopups.push(p);
      }
    }
  };

  const buildSummary = (paused: boolean): BrowserStateSummary => {
    const curUrl = adapter.getCurrentUrl();
    return {
      ...(curUrl ? { currentUrl: adapter.redactUrl(curUrl) } : {}),
      ...(latestTabCount !== undefined ? { tabCount: latestTabCount } : {}),
      ...(observedPopups.length > 0 ? { newPopups: observedPopups } : {}),
      ...(latestDialogOpen !== undefined ? { dialogOpen: latestDialogOpen } : {}),
      refsInvalidated,
      paused,
      opsExecuted,
      hotChannelOps,
      cliFallbackOps,
      durationMs: Math.max(0, Date.now() - startedAt),
    };
  };

  const buildPausedResult = (takeoverId?: string): BrowserFlowRunResult => ({
    status: "paused",
    slug: flow.slug,
    version: flow.version,
    stepsExecuted,
    outputs,
    ...(takeoverId ? { takeoverId } : {}),
    stateSummary: buildSummary(true),
  });

  // Pre-flight pause check
  const initialPause = adapter.isPaused();
  if (initialPause.paused) {
    return buildPausedResult(initialPause.takeoverId);
  }

  // Controller aborted on external cancel OR mid-flow pause interrupt
  const flowController = new AbortController();
  let pausedDuringRun = false;
  let pausedTakeoverId: string | undefined;

  const onExternalAbort = () => flowController.abort(options.signal?.reason);
  if (options.signal) {
    if (options.signal.aborted) {
      flowController.abort(options.signal.reason);
    } else {
      options.signal.addEventListener("abort", onExternalAbort, { once: true });
    }
  }

  const removePauseListener = adapter.onPauseInterrupt((takeoverId) => {
    pausedDuringRun = true;
    pausedTakeoverId = takeoverId;
    flowController.abort(new Error("Browser flow paused for human takeover"));
  });

  const makeStepCtx = (): FlowStepExecutionContext => ({
    signal: flowController.signal,
    remainingMs: Math.max(1, deadline - Date.now()),
    flowAllowedDomains: flow.allowedDomains,
    onHotOp: () => {
      hotChannelOps += 1;
      opsExecuted += 1;
    },
    onCliFallbackOp: () => {
      cliFallbackOps += 1;
      opsExecuted += 1;
    },
    onRefsInvalidated: () => {
      refsInvalidated = true;
    },
    onContainment: (info) => {
      if (info.tabCount !== undefined) latestTabCount = info.tabCount;
      recordPopups(info.newPopups);
    },
    onDialogOpen: (open) => {
      latestDialogOpen = open;
    },
  });

  try {
    // 1. Pre-validate all template interpolations up-front so typos fail fast before mutating the page
    const interpolatedByIndex = new Map<
      number,
      { url?: string; value?: string; files?: string[]; savePath?: string }
    >();
    for (let i = startStepIndex; i < flow.steps.length; i += 1) {
      interpolatedByIndex.set(i, interpolateStep(flow.steps[i]!, resolvedInputs, i));
    }
    const interpolatedAssertions: Array<string | undefined> = flow.assertions.map((a, idx) => {
      if (a.type === "url_contains" || a.type === "text_contains") {
        return interpolateFlowTemplate(a.value, resolvedInputs, `assertions[${idx}].value`);
      }
      return undefined;
    });

    // 2. Execute steps sequentially from startStepIndex
    for (let i = startStepIndex; i < flow.steps.length; i += 1) {
      const prePause = adapter.isPaused();
      if (prePause.paused || pausedDuringRun) {
        return buildPausedResult(prePause.takeoverId ?? pausedTakeoverId);
      }
      if (options.signal?.aborted) {
        const err = new Error("Browser flow aborted");
        err.name = "AbortError";
        throw err;
      }

      const remaining = deadline - Date.now();
      if (remaining <= 0) {
        const timeoutErr = new Error(`Browser flow "${flow.slug}" timed out after ${totalTimeoutMs}ms`);
        const snapshot = await adapter.captureRecoverySnapshot(flowController.signal).catch(() => "");
        return {
          status: "needs_heal",
          slug: flow.slug,
          version: flow.version,
          stepsExecuted,
          outputs,
          failedStepIndex: i,
          failedStep: flow.steps[i],
          triedLocators: flow.steps[i]?.locators ?? [],
          error: scrubFlowErrorMessage(timeoutErr, resolvedInputs.scrubValues, adapter.redactText),
          snapshot: adapter.redactText(snapshot),
          stateSummary: buildSummary(false),
        };
      }

      const step = flow.steps[i]!;
      const resolved = interpolatedByIndex.get(i) ?? {};
      const isOptional = step.optional === true || step.op === "dismiss_if_present";

      try {
        if (step.op === "sleep") {
          const sleepMs = Math.min(step.timeoutMs ?? 250, remaining);
          await sleepAbortable(sleepMs, flowController.signal);
          stepsExecuted += 1;
        } else {
          const effectiveStep: BrowserFlowStep =
            step.op === "dismiss_if_present" && step.timeoutMs === undefined
              ? { ...step, timeoutMs: Math.min(DEFAULT_OPTIONAL_STEP_TIMEOUT_MS, remaining) }
              : step;

          const res = await adapter.executeStep(effectiveStep, resolved, makeStepCtx());
          stepsExecuted += 1;
          if (!res.skipped && step.saveAs && res.output !== undefined) {
            outputs[step.saveAs] = res.output;
          }
        }
      } catch (err) {
        // Check pause first — pause interrupt aborts the step controller cleanly
        const midPause = adapter.isPaused();
        if (pausedDuringRun || midPause.paused) {
          return buildPausedResult(midPause.takeoverId ?? pausedTakeoverId);
        }

        // Security blocks & hard lifecycle errors MUST NEVER downgrade to needs_heal
        if (adapter.isHardSecurityOrLifecycleError(err)) {
          throw err;
        }
        if (err instanceof BrowserFlowInputError) {
          throw err;
        }
        if (options.signal?.aborted || (err instanceof Error && err.name === "AbortError")) {
          throw err;
        }

        // Optional / dismiss_if_present steps skip cleanly on non-security locator/element failure
        if (isOptional) {
          stepsExecuted += 1;
          continue;
        }

        // Required step failed -> capture 1 fresh redacted snapshot and return single-point needs_heal
        const snapshot = await adapter
          .captureRecoverySnapshot(options.signal ?? new AbortController().signal)
          .catch(() => "");
        return {
          status: "needs_heal",
          slug: flow.slug,
          version: flow.version,
          stepsExecuted,
          outputs,
          failedStepIndex: i,
          failedStep: step,
          triedLocators: step.locators ? [...step.locators] : step.extract ? [step.extract.selector] : [],
          error: scrubFlowErrorMessage(err, resolvedInputs.scrubValues, adapter.redactText),
          snapshot: adapter.redactText(snapshot),
          stateSummary: buildSummary(false),
        };
      }

      const postPause = adapter.isPaused();
      if (postPause.paused || pausedDuringRun) {
        return buildPausedResult(postPause.takeoverId ?? pausedTakeoverId);
      }
    }

    // 3. Verify flow assertions
    let assertionsPassed = 0;
    for (let aIdx = 0; aIdx < flow.assertions.length; aIdx += 1) {
      const prePause = adapter.isPaused();
      if (prePause.paused || pausedDuringRun) {
        return buildPausedResult(prePause.takeoverId ?? pausedTakeoverId);
      }
      const assertion = flow.assertions[aIdx]!;
      const effectiveAssertion: BrowserFlowAssertion =
        (assertion.type === "selector_visible" || assertion.type === "selector_hidden") &&
        assertion.timeoutMs === undefined
          ? { ...assertion, timeoutMs: Math.min(DEFAULT_ASSERTION_TIMEOUT_MS, Math.max(1, deadline - Date.now())) }
          : assertion;

      try {
        const verdict = await adapter.verifyAssertion(
          effectiveAssertion,
          interpolatedAssertions[aIdx],
          outputs,
          makeStepCtx(),
        );
        if (!verdict.passed) {
          const snapshot = await adapter
            .captureRecoverySnapshot(options.signal ?? new AbortController().signal)
            .catch(() => "");
          const lastStepIndex = Math.max(0, flow.steps.length - 1);
          return {
            status: "needs_heal",
            slug: flow.slug,
            version: flow.version,
            stepsExecuted,
            outputs,
            assertionsPassed,
            failedStepIndex: lastStepIndex,
            failedStep: flow.steps[lastStepIndex],
            triedLocators: verdict.triedLocators ?? [],
            error: scrubFlowErrorMessage(
              verdict.error || `Assertion #${aIdx} (${assertion.type}) failed`,
              resolvedInputs.scrubValues,
              adapter.redactText,
            ),
            snapshot: adapter.redactText(snapshot),
            stateSummary: buildSummary(false),
          };
        }
        assertionsPassed += 1;
      } catch (err) {
        const midPause = adapter.isPaused();
        if (pausedDuringRun || midPause.paused) {
          return buildPausedResult(midPause.takeoverId ?? pausedTakeoverId);
        }
        if (adapter.isHardSecurityOrLifecycleError(err)) {
          throw err;
        }
        if (options.signal?.aborted || (err instanceof Error && err.name === "AbortError")) {
          throw err;
        }
        const snapshot = await adapter
          .captureRecoverySnapshot(options.signal ?? new AbortController().signal)
          .catch(() => "");
        const lastStepIndex = Math.max(0, flow.steps.length - 1);
        return {
          status: "needs_heal",
          slug: flow.slug,
          version: flow.version,
          stepsExecuted,
          outputs,
          assertionsPassed,
          failedStepIndex: lastStepIndex,
          failedStep: flow.steps[lastStepIndex],
          triedLocators:
            "locators" in assertion && Array.isArray(assertion.locators) ? [...assertion.locators] : [],
          error: scrubFlowErrorMessage(err, resolvedInputs.scrubValues, adapter.redactText),
          snapshot: adapter.redactText(snapshot),
          stateSummary: buildSummary(false),
        };
      }
    }

    // 4. Optional final observation (defaults to "none" for maximum speed)
    let finalOutput: string | undefined;
    if (finalObserve !== "none") {
      const preObsPause = adapter.isPaused();
      if (preObsPause.paused || pausedDuringRun) {
        return buildPausedResult(preObsPause.takeoverId ?? pausedTakeoverId);
      }
      finalOutput = await adapter.captureFinalObserve(finalObserve, flowController.signal);
    }

    const postFinalPause = adapter.isPaused();
    if (postFinalPause.paused || pausedDuringRun) {
      return buildPausedResult(postFinalPause.takeoverId ?? pausedTakeoverId);
    }

    return {
      status: "completed",
      slug: flow.slug,
      version: flow.version,
      stepsExecuted,
      outputs,
      assertionsPassed,
      ...(finalOutput !== undefined ? { finalOutput } : {}),
      stateSummary: buildSummary(false),
    };
  } finally {
    removePauseListener();
    options.signal?.removeEventListener("abort", onExternalAbort);
  }
}
