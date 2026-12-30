import {
  DesktopCuaActionParamsSchema,
  DesktopCuaFlowRunParamsSchema,
  DesktopCuaFlowRunResultSchema,
  DesktopCuaScreenshotParamsSchema,
  DesktopCuaSnapshotParamsSchema,
  normalizeDesktopCuaAppId,
  type DesktopCuaA11yNode,
  type DesktopCuaActionParams,
  type DesktopCuaActionResult,
  type DesktopCuaErrorCode,
  type DesktopCuaFlowAssertion,
  type DesktopCuaFlowInputField,
  type DesktopCuaFlowInputValue,
  type DesktopCuaFlowLocator,
  type DesktopCuaFlowRunInput,
  type DesktopCuaFlowRunResult,
  type DesktopCuaFocusPolicy,
  type DesktopCuaScreenshotParams,
  type DesktopCuaScreenshotResult,
  type DesktopCuaSnapshotParams,
  type DesktopCuaSnapshotResult,
  type DesktopCuaVerifiedAppIdentity,
} from "@nous/protocol";
import { normalizeA11yRoleName } from "./desktop-cua-flow-compiler.js";
import { sleepAbortable } from "./desktop-cua-script-runner.js";

const DEFAULT_LOCATOR_TIMEOUT_MS = 2_000;
const DEFAULT_OPTIONAL_STEP_TIMEOUT_MS = 600;
const DEFAULT_WAIT_FOR_TIMEOUT_MS = 5_000;
const DEFAULT_ASSERTION_TIMEOUT_MS = 2_000;
const POLL_INTERVAL_MS = 120;
const PASSWORD_ROLE_RE = /(?:secure|password)/i;
const TEMPLATE_PLACEHOLDER_RE = /\{\{\s*inputs\.([a-zA-Z_][a-zA-Z0-9_-]{0,63})\s*\}\}/g;

/**
 * Hard security and lifecycle DesktopCuaError codes that MUST NEVER be downgraded to `needs_heal`.
 */
export const HARD_FLOW_SECURITY_ERROR_CODES: ReadonlySet<DesktopCuaErrorCode> = new Set([
  "DESKTOP_CUA_DISABLED",
  "APP_DENYLISTED",
  "APP_NOT_ALLOWLISTED",
  "PASSWORD_FIELD_BLOCKED",
  "DESKTOP_SESSION_LOCKED",
  "DESKTOP_SESSION_DISCONNECTED",
  "SECURE_DESKTOP_ACTIVE",
  "SECURE_INPUT_ACTIVE",
  "WINDOW_NOT_FOUND",
  "ELEVATION_REQUIRED",
  "CAPTURE_PROTECTED",
  "PERMISSION_DENIED",
  "INSECURE_TRANSPORT_BLOCKED",
  "WINDOWS_SESSION_0_UNSUPPORTED",
  "HELPER_UNAVAILABLE",
  "NO_ACTIVE_DISPLAY",
  "HUMAN_INPUT_PREEMPTED",
  "WINDOW_FULLSCREEN",
]);

export interface DesktopCuaFlowRunnerHost {
  takeSnapshot(params: DesktopCuaSnapshotParams): Promise<DesktopCuaSnapshotResult>;
  takeScreenshot(params: DesktopCuaScreenshotParams): Promise<DesktopCuaScreenshotResult>;
  executeAction(params: DesktopCuaActionParams): Promise<DesktopCuaActionResult>;
  getWindowTitle(): Promise<string>;
  getHelperCallCount(): number;
  redactText(text: string, extraSecrets: ReadonlySet<string>): string;
  scrubError(err: unknown, extraSecrets: ReadonlySet<string>): Error;
  extractErrorCode(err: unknown): DesktopCuaErrorCode | null;
  makePasswordBlockedError(detail: string): Error;
  /** Optional physical human-input preemption check invoked before each flow step/poll. */
  checkHumanInputPreempted?(): Promise<void>;
}

export interface FlattenedA11yNode {
  node: DesktopCuaA11yNode;
  rolePath: string[];
}

export type ResolvedFlowTarget =
  | {
      kind: "node";
      node: DesktopCuaA11yNode;
      snapshotId: string;
      locatorDesc: string;
    }
  | {
      kind: "point";
      point: { x: number; y: number; space: "window_norm" };
      locatorDesc: string;
    };

/**
 * Verifies whether a window's OS-verified app identity matches `flow.appId`
 * across `appId`, `bundleId`, `packageFamilyName`, or `executablePath`.
 */
export function matchesFlowAppIdentity(
  flowAppId: string,
  windowApp: DesktopCuaVerifiedAppIdentity,
): boolean {
  const expected = normalizeDesktopCuaAppId(flowAppId);
  if (!expected) return false;
  const candidates = [
    windowApp.appId,
    windowApp.bundleId,
    windowApp.packageFamilyName,
    windowApp.executablePath,
  ].filter((v): v is string => typeof v === "string" && v.trim().length > 0);
  return candidates.some((candidate) => normalizeDesktopCuaAppId(candidate) === expected);
}

export function formatLocatorDescription(loc: DesktopCuaFlowLocator): string {
  const idxSuffix = loc.index !== undefined && loc.index > 0 ? `#${loc.index}` : "";
  switch (loc.strategy) {
    case "role_name":
      return `role_name(${loc.role}:"${loc.name}")${idxSuffix}`;
    case "role_name_contains":
      return `role_name_contains(${loc.role}~="${loc.nameContains}")${idxSuffix}`;
    case "role_description":
      return `role_description(${loc.role},desc~="${loc.descriptionContains}")${idxSuffix}`;
    case "name_exact":
      return `name_exact("${loc.name}")${idxSuffix}`;
    case "path_roles":
      return `path_roles(${(loc.rolePath ?? []).join(">")})${idxSuffix}`;
    case "window_norm_point":
      return `window_norm_point(${loc.pointNorm?.x ?? 0},${loc.pointNorm?.y ?? 0})`;
  }
}

export function flattenA11yTreeWithRolePaths(
  nodes: readonly DesktopCuaA11yNode[],
  ancestors: string[] = [],
  out: FlattenedA11yNode[] = [],
): FlattenedA11yNode[] {
  for (const node of nodes) {
    const normRole = normalizeA11yRoleName(node.role) || "unknown";
    const rolePath = [...ancestors, normRole];
    out.push({ node, rolePath });
    if (node.children && node.children.length > 0) {
      flattenA11yTreeWithRolePaths(node.children, rolePath, out);
    }
  }
  return out;
}

function matchRolePath(nodeRolePath: readonly string[], expectedRolePath: readonly string[]): boolean {
  const normExpected = expectedRolePath.map((r) => normalizeA11yRoleName(r));
  if (normExpected.length === 0 || nodeRolePath.length < normExpected.length) {
    return false;
  }
  // Exact match
  if (
    nodeRolePath.length === normExpected.length &&
    nodeRolePath.every((r, idx) => r === normExpected[idx])
  ) {
    return true;
  }
  // Suffix match (handles snapshots where root "window" wrapper is omitted/included)
  const offset = nodeRolePath.length - normExpected.length;
  for (let i = 0; i < normExpected.length; i++) {
    if (nodeRolePath[offset + i] !== normExpected[i]) {
      return false;
    }
  }
  return true;
}

function matchNodeByNormalizedPoint(
  flattened: readonly FlattenedA11yNode[],
  snapshot: DesktopCuaSnapshotResult,
  pointNorm: { x: number; y: number },
): DesktopCuaA11yNode | null {
  const wb = snapshot.bounds;
  if (!wb || wb.width <= 0 || wb.height <= 0) return null;
  const targetRelX = pointNorm.x * wb.width;
  const targetRelY = pointNorm.y * wb.height;
  const targetAbsX = wb.x + targetRelX;
  const targetAbsY = wb.y + targetRelY;

  let best: { node: DesktopCuaA11yNode; area: number } | null = null;
  for (const item of flattened) {
    const b = item.node.bounds;
    if (!b || b.width <= 0 || b.height <= 0) continue;
    const hitAbs =
      targetAbsX >= b.x &&
      targetAbsX <= b.x + b.width &&
      targetAbsY >= b.y &&
      targetAbsY <= b.y + b.height;
    const hitRel =
      targetRelX >= b.x &&
      targetRelX <= b.x + b.width &&
      targetRelY >= b.y &&
      targetRelY <= b.y + b.height;
    if (hitAbs || hitRel) {
      const area = b.width * b.height;
      if (!best || area < best.area) {
        best = { node: item.node, area };
      }
    }
  }
  return best?.node ?? null;
}

export function resolveSemanticLocatorInSnapshot(
  snapshot: DesktopCuaSnapshotResult,
  flattened: readonly FlattenedA11yNode[],
  locator: DesktopCuaFlowLocator,
): DesktopCuaA11yNode | null {
  const idx = locator.index ?? 0;

  if (locator.strategy === "window_norm_point") {
    return locator.pointNorm
      ? matchNodeByNormalizedPoint(flattened, snapshot, locator.pointNorm)
      : null;
  }

  const matches: DesktopCuaA11yNode[] = [];
  for (const { node, rolePath } of flattened) {
    let matched = false;
    switch (locator.strategy) {
      case "role_name":
        matched =
          normalizeA11yRoleName(node.role) === normalizeA11yRoleName(locator.role!) &&
          (node.name ?? "").trim().toLowerCase() === locator.name!.trim().toLowerCase();
        break;
      case "role_name_contains":
        matched =
          normalizeA11yRoleName(node.role) === normalizeA11yRoleName(locator.role!) &&
          (node.name ?? "").toLowerCase().includes(locator.nameContains!.toLowerCase());
        break;
      case "role_description":
        matched =
          normalizeA11yRoleName(node.role) === normalizeA11yRoleName(locator.role!) &&
          (node.description ?? "").toLowerCase().includes(locator.descriptionContains!.toLowerCase());
        break;
      case "name_exact":
        matched = (node.name ?? "").trim().toLowerCase() === locator.name!.trim().toLowerCase();
        break;
      case "path_roles":
        matched = matchRolePath(rolePath, locator.rolePath ?? []);
        break;
    }
    if (matched) {
      matches.push(node);
      if (matches.length > idx) {
        return matches[idx]!;
      }
    }
  }
  return null;
}

/**
 * Validates and resolves flow inputs against declared input fields, returning interpolated values
 * and the complete set of input strings (`len >= 2`) that must be scrubbed from outputs and errors.
 */
export function resolveAndValidateDesktopFlowInputs(
  fields: readonly DesktopCuaFlowInputField[],
  rawInputs: Record<string, DesktopCuaFlowInputValue> | undefined,
): {
  resolved: Record<string, string>;
  secrets: Set<string>;
} {
  const provided = rawInputs ?? {};
  const resolved: Record<string, string> = {};
  const secrets = new Set<string>();

  const recordSecret = (val: unknown): void => {
    if (val === undefined || val === null) return;
    const str = String(val);
    if (str.length >= 2) {
      secrets.add(str);
    }
  };

  for (const rawVal of Object.values(provided)) {
    recordSecret(rawVal);
  }

  for (const field of fields) {
    const hasProvided = Object.prototype.hasOwnProperty.call(provided, field.key);
    const val = hasProvided ? provided[field.key] : field.defaultValue;

    if (val === undefined) {
      if (field.required) {
        throw new Error(`INVALID_ARGUMENT: Missing required flow input "${field.key}"`);
      }
      continue;
    }

    switch (field.type) {
      case "string":
        if (typeof val !== "string") {
          throw new Error(`INVALID_ARGUMENT: Flow input "${field.key}" must be a string`);
        }
        break;
      case "number":
        if (typeof val !== "number" || !Number.isFinite(val)) {
          throw new Error(`INVALID_ARGUMENT: Flow input "${field.key}" must be a finite number`);
        }
        break;
      case "boolean":
        if (typeof val !== "boolean") {
          throw new Error(`INVALID_ARGUMENT: Flow input "${field.key}" must be a boolean`);
        }
        break;
      case "select":
        if (typeof val !== "string") {
          throw new Error(`INVALID_ARGUMENT: Flow input "${field.key}" must be a string option`);
        }
        if (field.options && field.options.length > 0 && !field.options.includes(val)) {
          throw new Error(
            `INVALID_ARGUMENT: Flow input "${field.key}" must be one of [${field.options.join(", ")}]`,
          );
        }
        break;
    }

    const strVal = String(val);
    resolved[field.key] = strVal;
    recordSecret(strVal);
  }

  // Also include any undeclared extra inputs safely (for backward-compatible templates)
  for (const [key, val] of Object.entries(provided)) {
    if (!(key in resolved) && val !== undefined) {
      resolved[key] = String(val);
      recordSecret(val);
    }
  }

  return { resolved, secrets };
}

export function interpolateDesktopFlowTemplate(
  template: string,
  resolvedInputs: Record<string, string>,
): string {
  return template.replace(TEMPLATE_PLACEHOLDER_RE, (_match, key: string) => {
    if (!Object.prototype.hasOwnProperty.call(resolvedInputs, key)) {
      throw new Error(`INVALID_ARGUMENT: Unresolved template placeholder "{{inputs.${key}}}"`);
    }
    return resolvedInputs[key]!;
  });
}

function isHardSecurityOrAbortError(
  err: unknown,
  host: DesktopCuaFlowRunnerHost,
  signal?: AbortSignal,
): boolean {
  if (signal?.aborted) return true;
  if (err instanceof Error && err.name === "AbortError") return true;
  const code = host.extractErrorCode(err);
  if (code && HARD_FLOW_SECURITY_ERROR_CODES.has(code)) {
    return true;
  }
  return false;
}

function isPasswordA11yNode(node: DesktopCuaA11yNode): boolean {
  return node.isPassword === true || PASSWORD_ROLE_RE.test(node.role);
}

/**
 * Executes a compiled `DesktopCuaFlow` deterministically with 0 LLM turns and 0 Worker spawns
 * directly inside `DesktopCuaBridge`'s single outer window lock.
 */
export async function executeDesktopCuaFlow(
  paramsInput: DesktopCuaFlowRunInput,
  initialApp: DesktopCuaVerifiedAppIdentity,
  initialWindowTitle: string,
  initialFocused: boolean | undefined,
  defaultPolicyFocus: DesktopCuaFocusPolicy,
  host: DesktopCuaFlowRunnerHost,
  opts?: { signal?: AbortSignal },
): Promise<DesktopCuaFlowRunResult> {
  const parsed = DesktopCuaFlowRunParamsSchema.parse(paramsInput);
  const { flow } = parsed;
  const startedAt = Date.now();
  const deadline = startedAt + parsed.timeoutMs;
  const signal = opts?.signal;

  if (parsed.startStepIndex >= flow.steps.length) {
    throw new Error(
      `INVALID_ARGUMENT: startStepIndex (${parsed.startStepIndex}) out of bounds for flow "${flow.slug}" (${flow.steps.length} steps)`,
    );
  }

  const { resolved: resolvedInputs, secrets: inputSecrets } = resolveAndValidateDesktopFlowInputs(
    flow.inputs,
    parsed.inputs,
  );

  const scrub = (s: string): string => host.redactText(s, inputSecrets);
  const defaultFocusPolicy: DesktopCuaFocusPolicy =
    parsed.focusPolicy ?? flow.defaultFocusPolicy ?? defaultPolicyFocus;
  const defaultMaxDepth = parsed.snapshotMaxDepth ?? 6;
  const defaultInteractiveOnly = parsed.snapshotInteractiveOnly ?? false;

  let latestApp = initialApp;
  let focused = initialFocused;
  let lastSnapshotId: string | undefined;
  let cachedSnapshot: DesktopCuaSnapshotResult | null = null;
  let cachedFlattened: FlattenedA11yNode[] | null = null;
  let stepsExecuted = 0;
  let assertionsPassed = 0;
  const outputs: Record<string, unknown> = {};

  const checkAbortAndDeadline = (): number => {
    if (signal?.aborted) {
      const abortErr = new Error("Desktop CUA flow aborted");
      abortErr.name = "AbortError";
      throw abortErr;
    }
    const left = deadline - Date.now();
    if (left <= 0) {
      throw new Error(`DESKTOP_CUA_FLOW_TIMEOUT: Flow "${flow.slug}" timed out after ${parsed.timeoutMs}ms`);
    }
    return left;
  };

  const getFreshSnapshot = async (forceRefresh: boolean): Promise<{
    snapshot: DesktopCuaSnapshotResult;
    flattened: FlattenedA11yNode[];
  }> => {
    if (!forceRefresh && cachedSnapshot && cachedFlattened) {
      return { snapshot: cachedSnapshot, flattened: cachedFlattened };
    }
    checkAbortAndDeadline();
    const snapParams = DesktopCuaSnapshotParamsSchema.parse({
      windowId: parsed.windowId,
      maxDepth: defaultMaxDepth,
      interactiveOnly: defaultInteractiveOnly,
      delta: false,
    });
    const snap = await host.takeSnapshot(snapParams);
    cachedSnapshot = snap;
    cachedFlattened = flattenA11yTreeWithRolePaths(snap.tree);
    lastSnapshotId = snap.snapshotId;
    latestApp = snap.app;
    return { snapshot: snap, flattened: cachedFlattened };
  };

  const invalidateSnapshotCache = (): void => {
    cachedSnapshot = null;
    cachedFlattened = null;
  };

  const resolveLocators = async (
    locators: readonly DesktopCuaFlowLocator[],
    resolveOpts: {
      allowPointFallback: boolean;
      timeoutMs: number;
      forceInitialRefresh?: boolean;
    },
  ): Promise<{
    target: ResolvedFlowTarget | null;
    triedLocators: string[];
    lastSnapshot?: DesktopCuaSnapshotResult;
  }> => {
    const triedLocators = locators.map(formatLocatorDescription);
    const semanticLocators = locators.filter((l) => l.strategy !== "window_norm_point");
    const pointFallback = resolveOpts.allowPointFallback
      ? locators.find((l) => l.strategy === "window_norm_point" && l.pointNorm !== undefined)
      : undefined;

    const effectiveTimeoutMs = Math.min(resolveOpts.timeoutMs, checkAbortAndDeadline());
    const stepDeadline = Date.now() + effectiveTimeoutMs;
    let firstAttempt = true;
    let lastSnapshot: DesktopCuaSnapshotResult | undefined;

    while (true) {
      checkAbortAndDeadline();

      if (semanticLocators.length > 0 || !pointFallback) {
        const { snapshot, flattened } = await getFreshSnapshot(
          firstAttempt ? Boolean(resolveOpts.forceInitialRefresh) : true,
        );
        firstAttempt = false;
        lastSnapshot = snapshot;

        for (const loc of locators) {
          if (loc.strategy === "window_norm_point") {
            if (resolveOpts.allowPointFallback && loc.pointNorm) {
              return {
                target: {
                  kind: "point",
                  point: { x: loc.pointNorm.x, y: loc.pointNorm.y, space: "window_norm" },
                  locatorDesc: formatLocatorDescription(loc),
                },
                triedLocators,
                lastSnapshot,
              };
            }
            const node = resolveSemanticLocatorInSnapshot(snapshot, flattened, loc);
            if (node) {
              return {
                target: {
                  kind: "node",
                  node,
                  snapshotId: snapshot.snapshotId,
                  locatorDesc: formatLocatorDescription(loc),
                },
                triedLocators,
                lastSnapshot,
              };
            }
            continue;
          }

          const node = resolveSemanticLocatorInSnapshot(snapshot, flattened, loc);
          if (node) {
            return {
              target: {
                kind: "node",
                node,
                snapshotId: snapshot.snapshotId,
                locatorDesc: formatLocatorDescription(loc),
              },
              triedLocators,
              lastSnapshot,
            };
          }
        }
      } else if (pointFallback?.pointNorm) {
        return {
          target: {
            kind: "point",
            point: {
              x: pointFallback.pointNorm.x,
              y: pointFallback.pointNorm.y,
              space: "window_norm",
            },
            locatorDesc: formatLocatorDescription(pointFallback),
          },
          triedLocators,
          lastSnapshot,
        };
      }

      const leftMs = Math.min(stepDeadline - Date.now(), deadline - Date.now());
      if (leftMs <= 0) {
        return { target: null, triedLocators, lastSnapshot };
      }
      await sleepAbortable(Math.min(POLL_INTERVAL_MS, leftMs), signal ?? new AbortController().signal);
    }
  };

  const buildNeedsHealResult = async (paramsHeal: {
    failedStepIndex: number;
    failedStepId?: string;
    op: string;
    error: string;
    triedLocators: string[];
    recoverySnapshot?: DesktopCuaSnapshotResult;
  }): Promise<DesktopCuaFlowRunResult> => {
    let recoverySnapshot = paramsHeal.recoverySnapshot;
    if (!recoverySnapshot && !signal?.aborted) {
      try {
        const snapRes = await getFreshSnapshot(true);
        recoverySnapshot = snapRes.snapshot;
      } catch (snapErr) {
        if (isHardSecurityOrAbortError(snapErr, host, signal)) {
          throw host.scrubError(snapErr, inputSecrets);
        }
      }
    }

    const durationMs = Math.max(0, Date.now() - startedAt);
    const helperCalls = host.getHelperCallCount();
    const safeTitle = scrub(initialWindowTitle);

    return DesktopCuaFlowRunResultSchema.parse({
      status: "needs_heal",
      slug: flow.slug,
      version: flow.version,
      windowId: parsed.windowId,
      app: latestApp,
      stepsExecuted,
      totalSteps: flow.steps.length,
      assertionsPassed,
      totalAssertions: flow.assertions.length,
      helperCalls,
      durationMs,
      outputs,
      stateSummary: {
        windowId: parsed.windowId,
        appId: latestApp.appId,
        windowTitle: safeTitle,
        ...(focused !== undefined ? { focused } : {}),
        opsExecuted: stepsExecuted,
        helperCalls,
        durationMs,
        ...(lastSnapshotId ? { lastSnapshotId } : {}),
      },
      healContext: {
        failedStepIndex: paramsHeal.failedStepIndex,
        ...(paramsHeal.failedStepId ? { failedStepId: paramsHeal.failedStepId } : {}),
        op: paramsHeal.op,
        error: scrub(paramsHeal.error),
        triedLocators: paramsHeal.triedLocators.map(scrub),
        ...(recoverySnapshot ? { recoverySnapshot } : {}),
      },
    });
  };

  try {
    // 1. Execute flow steps starting from `startStepIndex`
    for (let stepIdx = parsed.startStepIndex; stepIdx < flow.steps.length; stepIdx++) {
      const step = flow.steps[stepIdx]!;
      checkAbortAndDeadline();
      if (host.checkHumanInputPreempted) {
        await host.checkHumanInputPreempted();
      }
      const stepFocusPolicy = step.focusPolicy ?? defaultFocusPolicy;

      if (step.op === "sleep") {
        const sleepMs = Math.min(step.sleepMs ?? 0, checkAbortAndDeadline());
        await sleepAbortable(sleepMs, signal ?? new AbortController().signal);
        stepsExecuted += 1;
        continue;
      }

      if (step.op === "focus") {
        const res = await host.executeAction(
          DesktopCuaActionParamsSchema.parse({
            windowId: parsed.windowId,
            action: "focus",
          }),
        );
        if (res.focusChanged !== false) focused = true;
        invalidateSnapshotCache();
        stepsExecuted += 1;
        continue;
      }

      if (step.op === "press_key") {
        const res = await host.executeAction(
          DesktopCuaActionParamsSchema.parse({
            windowId: parsed.windowId,
            action: "press_key",
            keys: step.keys,
            focusPolicy: stepFocusPolicy,
          }),
        );
        if (res.focusChanged) focused = true;
        invalidateSnapshotCache();
        stepsExecuted += 1;
        continue;
      }

      if (step.op === "wait_for") {
        const locators = step.locators ?? [];
        const triedLocators = locators.map(formatLocatorDescription);
        const waitTimeout = Math.min(
          step.timeoutMs ?? (step.optional ? DEFAULT_OPTIONAL_STEP_TIMEOUT_MS : DEFAULT_WAIT_FOR_TIMEOUT_MS),
          checkAbortAndDeadline(),
        );
        const waitDeadline = Date.now() + waitTimeout;
        let satisfied = false;
        let lastSnap: DesktopCuaSnapshotResult | undefined;
        let firstPoll = true;

        while (true) {
          checkAbortAndDeadline();
          if (host.checkHumanInputPreempted) {
            await host.checkHumanInputPreempted();
          }
          const { snapshot, flattened } = await getFreshSnapshot(!firstPoll);
          firstPoll = false;
          lastSnap = snapshot;

          const matchedNode = locators.some(
            (loc) => resolveSemanticLocatorInSnapshot(snapshot, flattened, loc) !== null,
          );
          if (step.gone ? !matchedNode : matchedNode) {
            satisfied = true;
            break;
          }
          const left = Math.min(waitDeadline - Date.now(), deadline - Date.now());
          if (left <= 0) break;
          await sleepAbortable(Math.min(POLL_INTERVAL_MS, left), signal ?? new AbortController().signal);
        }

        if (!satisfied) {
          if (step.optional) {
            continue;
          }
          return await buildNeedsHealResult({
            failedStepIndex: stepIdx,
            failedStepId: step.id,
            op: step.op,
            error: `Timed out after ${waitTimeout}ms waiting for element ${step.gone ? "to disappear" : "to appear"}`,
            triedLocators,
            recoverySnapshot: lastSnap,
          });
        }

        stepsExecuted += 1;
        continue;
      }

      if (step.op === "read_value") {
        const locators = step.locators ?? [];
        const timeoutMs =
          step.timeoutMs ?? (step.optional ? DEFAULT_OPTIONAL_STEP_TIMEOUT_MS : DEFAULT_LOCATOR_TIMEOUT_MS);
        const resolved = await resolveLocators(locators, {
          allowPointFallback: false,
          timeoutMs,
        });

        if (!resolved.target || resolved.target.kind !== "node") {
          if (step.optional) {
            continue;
          }
          return await buildNeedsHealResult({
            failedStepIndex: stepIdx,
            failedStepId: step.id,
            op: step.op,
            error: `No element matched locators for read_value step "${step.id}"`,
            triedLocators: resolved.triedLocators,
            recoverySnapshot: resolved.lastSnapshot,
          });
        }

        if (isPasswordA11yNode(resolved.target.node)) {
          throw host.makePasswordBlockedError(
            `Refusing to read value from password field (${resolved.target.node.ref}) in flow "${flow.slug}"`,
          );
        }

        const rawVal = resolved.target.node.value ?? resolved.target.node.name ?? "";
        outputs[step.saveAs!] = scrub(rawVal);
        stepsExecuted += 1;
        continue;
      }

      if (step.op === "click" || step.op === "double_click" || step.op === "right_click") {
        const locators = step.locators ?? [];
        const timeoutMs =
          step.timeoutMs ?? (step.optional ? DEFAULT_OPTIONAL_STEP_TIMEOUT_MS : DEFAULT_LOCATOR_TIMEOUT_MS);
        const resolved = await resolveLocators(locators, {
          allowPointFallback: true,
          timeoutMs,
        });

        if (!resolved.target) {
          if (step.optional) {
            continue;
          }
          return await buildNeedsHealResult({
            failedStepIndex: stepIdx,
            failedStepId: step.id,
            op: step.op,
            error: `No element matched locators for ${step.op} step "${step.id}"`,
            triedLocators: resolved.triedLocators,
            recoverySnapshot: resolved.lastSnapshot,
          });
        }

        const actionParams = DesktopCuaActionParamsSchema.parse({
          windowId: parsed.windowId,
          action: step.op,
          ...(resolved.target.kind === "node"
            ? { target: resolved.target.node.ref, snapshotId: resolved.target.snapshotId }
            : { point: resolved.target.point }),
          focusPolicy: stepFocusPolicy,
        });

        try {
          const res = await host.executeAction(actionParams);
          if (res.focusChanged) focused = true;
        } catch (err) {
          if (isHardSecurityOrAbortError(err, host, signal)) {
            throw err;
          }
          if (step.optional) {
            invalidateSnapshotCache();
            continue;
          }
          invalidateSnapshotCache();
          return await buildNeedsHealResult({
            failedStepIndex: stepIdx,
            failedStepId: step.id,
            op: step.op,
            error: err instanceof Error ? err.message : String(err),
            triedLocators: resolved.triedLocators,
          });
        }

        invalidateSnapshotCache();
        stepsExecuted += 1;
        continue;
      }

      if (step.op === "type_text" || step.op === "set_value") {
        const interpolated = interpolateDesktopFlowTemplate(step.value ?? "", resolvedInputs);
        if (interpolated.length >= 2) {
          inputSecrets.add(interpolated);
        }

        let targetRef: string | undefined;
        let snapshotId: string | undefined;
        let triedLocators: string[] = [];

        if (step.locators && step.locators.length > 0) {
          const timeoutMs =
            step.timeoutMs ?? (step.optional ? DEFAULT_OPTIONAL_STEP_TIMEOUT_MS : DEFAULT_LOCATOR_TIMEOUT_MS);
          const resolved = await resolveLocators(step.locators, {
            allowPointFallback: false,
            timeoutMs,
          });
          triedLocators = resolved.triedLocators;

          if (!resolved.target || resolved.target.kind !== "node") {
            if (step.optional) {
              continue;
            }
            return await buildNeedsHealResult({
              failedStepIndex: stepIdx,
              failedStepId: step.id,
              op: step.op,
              error: `No element matched locators for ${step.op} step "${step.id}"`,
              triedLocators,
              recoverySnapshot: resolved.lastSnapshot,
            });
          }

          if (isPasswordA11yNode(resolved.target.node)) {
            throw host.makePasswordBlockedError(
              `Refusing to ${step.op} into password field (${resolved.target.node.ref}) in flow "${flow.slug}"`,
            );
          }

          targetRef = resolved.target.node.ref;
          snapshotId = resolved.target.snapshotId;
        }

        const actionParams = DesktopCuaActionParamsSchema.parse({
          windowId: parsed.windowId,
          action: step.op,
          ...(targetRef ? { target: targetRef } : {}),
          ...(snapshotId ? { snapshotId } : {}),
          text: interpolated,
          focusPolicy: stepFocusPolicy,
        });

        try {
          const res = await host.executeAction(actionParams);
          if (res.focusChanged) focused = true;
        } catch (err) {
          if (isHardSecurityOrAbortError(err, host, signal)) {
            throw err;
          }
          if (step.optional) {
            invalidateSnapshotCache();
            continue;
          }
          invalidateSnapshotCache();
          return await buildNeedsHealResult({
            failedStepIndex: stepIdx,
            failedStepId: step.id,
            op: step.op,
            error: err instanceof Error ? err.message : String(err),
            triedLocators,
          });
        }

        invalidateSnapshotCache();
        stepsExecuted += 1;
        continue;
      }

      if (step.op === "scroll") {
        let targetRef: string | undefined;
        let snapshotId: string | undefined;
        let point: { x: number; y: number; space: "window_norm" } | undefined;
        let triedLocators: string[] = [];

        if (step.locators && step.locators.length > 0) {
          const timeoutMs =
            step.timeoutMs ?? (step.optional ? DEFAULT_OPTIONAL_STEP_TIMEOUT_MS : DEFAULT_LOCATOR_TIMEOUT_MS);
          const resolved = await resolveLocators(step.locators, {
            allowPointFallback: true,
            timeoutMs,
          });
          triedLocators = resolved.triedLocators;
          if (!resolved.target) {
            if (step.optional) {
              continue;
            }
            return await buildNeedsHealResult({
              failedStepIndex: stepIdx,
              failedStepId: step.id,
              op: step.op,
              error: `No element matched locators for scroll step "${step.id}"`,
              triedLocators,
              recoverySnapshot: resolved.lastSnapshot,
            });
          }
          if (resolved.target.kind === "node") {
            targetRef = resolved.target.node.ref;
            snapshotId = resolved.target.snapshotId;
          } else {
            point = resolved.target.point;
          }
        }

        const actionParams = DesktopCuaActionParamsSchema.parse({
          windowId: parsed.windowId,
          action: "scroll",
          ...(targetRef ? { target: targetRef } : {}),
          ...(snapshotId ? { snapshotId } : {}),
          ...(point ? { point } : {}),
          direction: step.direction,
          ...(step.amount !== undefined ? { amount: step.amount } : {}),
          focusPolicy: stepFocusPolicy,
        });

        try {
          const res = await host.executeAction(actionParams);
          if (res.focusChanged) focused = true;
        } catch (err) {
          if (isHardSecurityOrAbortError(err, host, signal)) {
            throw err;
          }
          if (step.optional) {
            invalidateSnapshotCache();
            continue;
          }
          invalidateSnapshotCache();
          return await buildNeedsHealResult({
            failedStepIndex: stepIdx,
            failedStepId: step.id,
            op: step.op,
            error: err instanceof Error ? err.message : String(err),
            triedLocators,
          });
        }

        invalidateSnapshotCache();
        stepsExecuted += 1;
        continue;
      }
    }

    // 2. Verify post-condition assertions deterministically
    const lastStepIdx = Math.max(0, flow.steps.length - 1);
    const lastStepId = flow.steps[lastStepIdx]?.id;

    for (const assertion of flow.assertions) {
      checkAbortAndDeadline();
      const assertResult = await verifyAssertion(assertion, {
        resolvedInputs,
        outputs,
        deadline,
        signal,
        host,
        getFreshSnapshot,
        resolveLocators,
      });

      if (!assertResult.ok) {
        return await buildNeedsHealResult({
          failedStepIndex: lastStepIdx,
          failedStepId: lastStepId,
          op: `assertion:${assertion.kind}`,
          error: assertResult.error,
          triedLocators: assertResult.triedLocators,
          recoverySnapshot: assertResult.lastSnapshot,
        });
      }
      assertionsPassed += 1;
    }

    // 3. Perform `finalObserve` inside the same outer window lock
    let finalSnapshot: DesktopCuaSnapshotResult | undefined;
    let finalScreenshot: DesktopCuaScreenshotResult | undefined;

    if (!signal?.aborted) {
      if (parsed.finalObserve === "delta_snapshot") {
        const snapParams = DesktopCuaSnapshotParamsSchema.parse({
          windowId: parsed.windowId,
          maxDepth: defaultMaxDepth,
          interactiveOnly: defaultInteractiveOnly,
          delta: Boolean(lastSnapshotId),
          ...(lastSnapshotId ? { baseSnapshotId: lastSnapshotId } : {}),
        });
        finalSnapshot = await host.takeSnapshot(snapParams);
        lastSnapshotId = finalSnapshot.snapshotId;
        latestApp = finalSnapshot.app;
      } else if (parsed.finalObserve === "snapshot") {
        const snapParams = DesktopCuaSnapshotParamsSchema.parse({
          windowId: parsed.windowId,
          maxDepth: defaultMaxDepth,
          interactiveOnly: defaultInteractiveOnly,
          delta: false,
        });
        finalSnapshot = await host.takeSnapshot(snapParams);
        lastSnapshotId = finalSnapshot.snapshotId;
        latestApp = finalSnapshot.app;
      } else if (parsed.finalObserve === "screenshot") {
        const shotParams = DesktopCuaScreenshotParamsSchema.parse({
          windowId: parsed.windowId,
          annotated: false,
          format: parsed.screenshotFormat ?? "jpeg",
          quality: parsed.screenshotQuality ?? 82,
          ...(parsed.screenshotMaxWidth !== undefined
            ? { maxWidth: parsed.screenshotMaxWidth }
            : {}),
        });
        finalScreenshot = await host.takeScreenshot(shotParams);
        latestApp = finalScreenshot.app;
      }
    }

    const durationMs = Math.max(0, Date.now() - startedAt);
    const helperCalls = host.getHelperCallCount();
    const safeTitle = scrub(initialWindowTitle);

    return DesktopCuaFlowRunResultSchema.parse({
      status: "completed",
      slug: flow.slug,
      version: flow.version,
      windowId: parsed.windowId,
      app: latestApp,
      stepsExecuted,
      totalSteps: flow.steps.length,
      assertionsPassed,
      totalAssertions: flow.assertions.length,
      helperCalls,
      durationMs,
      outputs,
      stateSummary: {
        windowId: parsed.windowId,
        appId: latestApp.appId,
        windowTitle: safeTitle,
        ...(focused !== undefined ? { focused } : {}),
        opsExecuted: stepsExecuted,
        helperCalls,
        durationMs,
        ...(lastSnapshotId ? { lastSnapshotId } : {}),
      },
      ...(finalSnapshot ? { finalSnapshot } : {}),
      ...(finalScreenshot ? { finalScreenshot } : {}),
    });
  } catch (err) {
    throw host.scrubError(err, inputSecrets);
  }
}

async function verifyAssertion(
  assertion: DesktopCuaFlowAssertion,
  ctx: {
    resolvedInputs: Record<string, string>;
    outputs: Record<string, unknown>;
    deadline: number;
    signal?: AbortSignal;
    host: DesktopCuaFlowRunnerHost;
    getFreshSnapshot: (forceRefresh: boolean) => Promise<{
      snapshot: DesktopCuaSnapshotResult;
      flattened: FlattenedA11yNode[];
    }>;
    resolveLocators: (
      locators: readonly DesktopCuaFlowLocator[],
      opts: { allowPointFallback: boolean; timeoutMs: number; forceInitialRefresh?: boolean },
    ) => Promise<{
      target: ResolvedFlowTarget | null;
      triedLocators: string[];
      lastSnapshot?: DesktopCuaSnapshotResult;
    }>;
  },
): Promise<
  | { ok: true }
  | {
      ok: false;
      error: string;
      triedLocators: string[];
      lastSnapshot?: DesktopCuaSnapshotResult;
    }
> {
  const timeoutMs = assertion.timeoutMs ?? DEFAULT_ASSERTION_TIMEOUT_MS;

  switch (assertion.kind) {
    case "window_title_contains": {
      const expected = interpolateDesktopFlowTemplate(assertion.expected ?? "", ctx.resolvedInputs);
      const title = await ctx.host.getWindowTitle();
      if (title.toLowerCase().includes(expected.toLowerCase())) {
        return { ok: true };
      }
      return {
        ok: false,
        error: `Assertion window_title_contains failed: expected title containing "${expected}"`,
        triedLocators: [],
      };
    }

    case "output_non_empty": {
      const key = assertion.outputKey!;
      const val = ctx.outputs[key];
      const nonEmpty =
        typeof val === "string"
          ? val.trim().length > 0
          : val !== undefined && val !== null;
      if (nonEmpty) {
        return { ok: true };
      }
      return {
        ok: false,
        error: `Assertion output_non_empty failed: output "${key}" is empty or missing`,
        triedLocators: [],
      };
    }

    case "element_visible": {
      const locators = assertion.locators ?? [];
      const res = await ctx.resolveLocators(locators, {
        allowPointFallback: false,
        timeoutMs,
      });
      if (res.target && res.target.kind === "node") {
        return { ok: true };
      }
      return {
        ok: false,
        error: "Assertion element_visible failed: target element not found",
        triedLocators: res.triedLocators,
        lastSnapshot: res.lastSnapshot,
      };
    }

    case "element_hidden": {
      const locators = assertion.locators ?? [];
      const triedLocators = locators.map(formatLocatorDescription);
      const waitDeadline = Math.min(Date.now() + timeoutMs, ctx.deadline);
      let firstPoll = true;
      let lastSnap: DesktopCuaSnapshotResult | undefined;

      while (true) {
        const { snapshot, flattened } = await ctx.getFreshSnapshot(!firstPoll);
        firstPoll = false;
        lastSnap = snapshot;
        const visible = locators.some(
          (loc) => resolveSemanticLocatorInSnapshot(snapshot, flattened, loc) !== null,
        );
        if (!visible) {
          return { ok: true };
        }
        const left = waitDeadline - Date.now();
        if (left <= 0) {
          return {
            ok: false,
            error: "Assertion element_hidden failed: target element is still visible",
            triedLocators,
            lastSnapshot: lastSnap,
          };
        }
        await sleepAbortable(Math.min(POLL_INTERVAL_MS, left), ctx.signal ?? new AbortController().signal);
      }
    }

    case "element_value_contains": {
      const expected = interpolateDesktopFlowTemplate(assertion.expected ?? "", ctx.resolvedInputs);
      const locators = assertion.locators ?? [];
      const triedLocators = locators.map(formatLocatorDescription);
      const waitDeadline = Math.min(Date.now() + timeoutMs, ctx.deadline);
      let firstPoll = true;
      let lastSnap: DesktopCuaSnapshotResult | undefined;

      while (true) {
        const { snapshot, flattened } = await ctx.getFreshSnapshot(!firstPoll);
        firstPoll = false;
        lastSnap = snapshot;

        let matchedNode: DesktopCuaA11yNode | null = null;
        for (const loc of locators) {
          matchedNode = resolveSemanticLocatorInSnapshot(snapshot, flattened, loc);
          if (matchedNode) break;
        }

        if (matchedNode) {
          if (isPasswordA11yNode(matchedNode)) {
            throw ctx.host.makePasswordBlockedError(
              `Refusing to inspect value of password field (${matchedNode.ref}) in element_value_contains assertion`,
            );
          }
          const actual = matchedNode.value ?? matchedNode.name ?? "";
          if (actual.toLowerCase().includes(expected.toLowerCase())) {
            return { ok: true };
          }
        }

        const left = waitDeadline - Date.now();
        if (left <= 0) {
          return {
            ok: false,
            error: matchedNode
              ? `Assertion element_value_contains failed: value did not contain expected substring`
              : "Assertion element_value_contains failed: target element not found",
            triedLocators,
            lastSnapshot: lastSnap,
          };
        }
        await sleepAbortable(Math.min(POLL_INTERVAL_MS, left), ctx.signal ?? new AbortController().signal);
      }
    }
  }
}
