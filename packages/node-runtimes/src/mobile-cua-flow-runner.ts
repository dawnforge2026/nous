import {
  MobileCuaActionParamsSchema,
  MobileCuaFlowRunParamsSchema,
  MobileCuaFlowRunResultSchema,
  MobileCuaScreenshotParamsSchema,
  MobileCuaSnapshotParamsSchema,
  normalizeMobileCuaAppId,
  type MobileCuaActionParams,
  type MobileCuaActionResult,
  type MobileCuaDeviceInfo,
  type MobileCuaDriverKind,
  type MobileCuaElementNode,
  type MobileCuaErrorCode,
  type MobileCuaFlowAssertion,
  type MobileCuaFlowInputField,
  type MobileCuaFlowInputValue,
  type MobileCuaFlowLocator,
  type MobileCuaFlowRunInput,
  type MobileCuaFlowRunResult,
  type MobileCuaScreenSize,
  type MobileCuaScreenshotParams,
  type MobileCuaScreenshotResult,
  type MobileCuaSnapshotParams,
  type MobileCuaSnapshotResult,
} from "@nous/protocol";
import { sleepAbortable } from "./desktop-cua-script-runner.js";
import { MobileCuaError } from "./mobile-cua-error.js";
import { normalizeMobileRoleName } from "./mobile-cua-flow-compiler.js";

const DEFAULT_LOCATOR_TIMEOUT_MS = 2_000;
const DEFAULT_OPTIONAL_STEP_TIMEOUT_MS = 600;
const DEFAULT_WAIT_FOR_TIMEOUT_MS = 5_000;
const DEFAULT_ASSERTION_TIMEOUT_MS = 2_000;
const POLL_INTERVAL_MS = 120;
const PASSWORD_ROLE_RE = /(?:secure_text_field|password)/i;
const TEMPLATE_PLACEHOLDER_RE = /\{\{\s*inputs\.([a-zA-Z_][a-zA-Z0-9_-]{0,63})\s*\}\}/g;

/**
 * Hard security and lifecycle MobileCuaError codes that MUST NEVER be downgraded to `needs_heal`.
 */
export const HARD_MOBILE_FLOW_SECURITY_ERROR_CODES: ReadonlySet<MobileCuaErrorCode> = new Set([
  "MOBILE_CUA_DISABLED",
  "DEVICE_NOT_FOUND",
  "DEVICE_OFFLINE",
  "DEVICE_UNAUTHORIZED",
  "DEVICE_DENYLISTED",
  "DEVICE_NOT_ALLOWLISTED",
  "REAL_DEVICE_NOT_ALLOWED",
  "APP_DENYLISTED",
  "APP_NOT_ALLOWLISTED",
  "PASSWORD_FIELD_BLOCKED",
  "INSECURE_TRANSPORT_BLOCKED",
  "INSECURE_DRIVER_URL_BLOCKED",
  "DRIVER_UNAVAILABLE",
]);

export interface MobileCuaFlowRunnerHost {
  takeSnapshot(params: MobileCuaSnapshotParams): Promise<MobileCuaSnapshotResult>;
  takeScreenshot(params: MobileCuaScreenshotParams): Promise<MobileCuaScreenshotResult>;
  executeAction(params: MobileCuaActionParams): Promise<MobileCuaActionResult>;
  getForegroundApp(): Promise<string | undefined>;
  getDriverCallCount(): number;
  getLastDriverUsed(): MobileCuaDriverKind;
  redactText(text: string, extraSecrets: ReadonlySet<string>): string;
  scrubError(err: unknown, extraSecrets: ReadonlySet<string>): Error;
  extractErrorCode(err: unknown): MobileCuaErrorCode | null;
}

export interface FlattenedMobileNode {
  node: MobileCuaElementNode;
  rolePath: string[];
}

export type ResolvedMobileFlowTarget =
  | {
      kind: "node";
      node: MobileCuaElementNode;
      snapshotId: string;
      locatorDesc: string;
    }
  | {
      kind: "point";
      point: { x: number; y: number; space: "screen_norm" };
      locatorDesc: string;
    };

export function formatMobileLocatorDescription(loc: MobileCuaFlowLocator): string {
  const idxSuffix = loc.index !== undefined && loc.index > 0 ? `#${loc.index}` : "";
  switch (loc.strategy) {
    case "resource_id":
      return `resource_id("${loc.resourceId}")${idxSuffix}`;
    case "accessibility_id":
      return `accessibility_id("${loc.accessibilityId}")${idxSuffix}`;
    case "role_text":
      return `role_text(${loc.role}:"${loc.text}")${idxSuffix}`;
    case "role_text_contains":
      return `role_text_contains(${loc.role}~="${loc.textContains}")${idxSuffix}`;
    case "role_desc":
      return `role_desc(${loc.role},desc~="${loc.contentDescContains}")${idxSuffix}`;
    case "path_roles":
      return `path_roles(${(loc.rolePath ?? []).join(">")})${idxSuffix}`;
    case "screen_norm_point":
      return `screen_norm_point(${loc.pointNorm?.x ?? 0},${loc.pointNorm?.y ?? 0})`;
  }
}

export function flattenMobileTreeWithRolePaths(
  nodes: readonly MobileCuaElementNode[],
  ancestors: string[] = [],
  out: FlattenedMobileNode[] = [],
): FlattenedMobileNode[] {
  for (const node of nodes) {
    const normRole = normalizeMobileRoleName(node.role) || "view";
    const rolePath = [...ancestors, normRole];
    out.push({ node, rolePath });
    if (node.children && node.children.length > 0) {
      flattenMobileTreeWithRolePaths(node.children, rolePath, out);
    }
  }
  return out;
}

function matchMobileRolePath(
  nodeRolePath: readonly string[],
  expectedRolePath: readonly string[],
): boolean {
  const normExpected = expectedRolePath.map((r) => normalizeMobileRoleName(r));
  if (normExpected.length === 0 || nodeRolePath.length < normExpected.length) {
    return false;
  }
  const offset = nodeRolePath.length - normExpected.length;
  for (let i = 0; i < normExpected.length; i++) {
    if (nodeRolePath[offset + i] !== normExpected[i]) {
      return false;
    }
  }
  return true;
}

function matchMobileNodeByNormalizedPoint(
  flattened: readonly FlattenedMobileNode[],
  snapshot: MobileCuaSnapshotResult,
  pointNorm: { x: number; y: number },
  fallbackScreenSize?: MobileCuaScreenSize,
): MobileCuaElementNode | null {
  const screen = snapshot.screenSize ?? fallbackScreenSize;
  if (!screen || screen.width <= 0 || screen.height <= 0) return null;
  const targetX = pointNorm.x * screen.width;
  const targetY = pointNorm.y * screen.height;

  let best: { node: MobileCuaElementNode; area: number } | null = null;
  for (const item of flattened) {
    const b = item.node.bounds;
    if (!b || b.width <= 0 || b.height <= 0) continue;
    if (
      targetX >= b.x &&
      targetX <= b.x + b.width &&
      targetY >= b.y &&
      targetY <= b.y + b.height
    ) {
      const area = b.width * b.height;
      if (!best || area < best.area) {
        best = { node: item.node, area };
      }
    }
  }
  return best?.node ?? null;
}

export function resolveMobileSemanticLocatorInSnapshot(
  snapshot: MobileCuaSnapshotResult,
  flattened: readonly FlattenedMobileNode[],
  locator: MobileCuaFlowLocator,
  fallbackScreenSize?: MobileCuaScreenSize,
): MobileCuaElementNode | null {
  const idx = locator.index ?? 0;

  if (locator.strategy === "screen_norm_point") {
    return locator.pointNorm
      ? matchMobileNodeByNormalizedPoint(flattened, snapshot, locator.pointNorm, fallbackScreenSize)
      : null;
  }

  const matches: MobileCuaElementNode[] = [];
  for (const { node, rolePath } of flattened) {
    let matched = false;
    switch (locator.strategy) {
      case "resource_id": {
        const expected = locator.resourceId!.trim().toLowerCase();
        const actual = (node.resourceId ?? "").trim().toLowerCase();
        matched = actual === expected || actual.endsWith(`:id/${expected}`);
        break;
      }
      case "accessibility_id":
        matched =
          (node.accessibilityId ?? "").trim().toLowerCase() ===
          locator.accessibilityId!.trim().toLowerCase();
        break;
      case "role_text":
        matched =
          normalizeMobileRoleName(node.role) === normalizeMobileRoleName(locator.role!) &&
          (node.text ?? "").trim().toLowerCase() === locator.text!.trim().toLowerCase();
        break;
      case "role_text_contains":
        matched =
          normalizeMobileRoleName(node.role) === normalizeMobileRoleName(locator.role!) &&
          (node.text ?? "").toLowerCase().includes(locator.textContains!.toLowerCase());
        break;
      case "role_desc":
        matched =
          normalizeMobileRoleName(node.role) === normalizeMobileRoleName(locator.role!) &&
          (node.contentDesc ?? "")
            .toLowerCase()
            .includes(locator.contentDescContains!.toLowerCase());
        break;
      case "path_roles":
        matched = matchMobileRolePath(rolePath, locator.rolePath ?? []);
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
export function resolveAndValidateMobileFlowInputs(
  fields: readonly MobileCuaFlowInputField[],
  rawInputs: Record<string, MobileCuaFlowInputValue> | undefined,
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
        throw new Error(`INVALID_ARGUMENT: Missing required mobile flow input "${field.key}"`);
      }
      continue;
    }

    switch (field.type) {
      case "string":
        if (typeof val !== "string") {
          throw new Error(`INVALID_ARGUMENT: Mobile flow input "${field.key}" must be a string`);
        }
        break;
      case "number":
        if (typeof val !== "number" || !Number.isFinite(val)) {
          throw new Error(
            `INVALID_ARGUMENT: Mobile flow input "${field.key}" must be a finite number`,
          );
        }
        break;
      case "boolean":
        if (typeof val !== "boolean") {
          throw new Error(`INVALID_ARGUMENT: Mobile flow input "${field.key}" must be a boolean`);
        }
        break;
      case "select":
        if (typeof val !== "string") {
          throw new Error(
            `INVALID_ARGUMENT: Mobile flow input "${field.key}" must be a string option`,
          );
        }
        if (field.options && field.options.length > 0 && !field.options.includes(val)) {
          throw new Error(
            `INVALID_ARGUMENT: Mobile flow input "${field.key}" must be one of [${field.options.join(", ")}]`,
          );
        }
        break;
    }

    const strVal = String(val);
    resolved[field.key] = strVal;
    recordSecret(strVal);
  }

  for (const [key, val] of Object.entries(provided)) {
    if (!(key in resolved) && val !== undefined) {
      resolved[key] = String(val);
      recordSecret(val);
    }
  }

  return { resolved, secrets };
}

export function interpolateMobileFlowTemplate(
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

function isHardMobileSecurityOrAbortError(
  err: unknown,
  host: MobileCuaFlowRunnerHost,
  signal?: AbortSignal,
): boolean {
  if (signal?.aborted) return true;
  if (err instanceof Error && err.name === "AbortError") return true;
  const code = host.extractErrorCode(err);
  if (code && HARD_MOBILE_FLOW_SECURITY_ERROR_CODES.has(code)) {
    return true;
  }
  return false;
}

function isPasswordMobileNode(node: MobileCuaElementNode): boolean {
  return node.isPassword === true || PASSWORD_ROLE_RE.test(node.role);
}

/**
 * Executes a compiled `MobileCuaFlow` deterministically with 0 LLM turns and 0 Worker spawns
 * directly inside `MobileCuaBridge`'s single outer device lock.
 */
export async function executeMobileCuaFlow(
  paramsInput: MobileCuaFlowRunInput,
  device: MobileCuaDeviceInfo,
  host: MobileCuaFlowRunnerHost,
  opts?: { signal?: AbortSignal },
): Promise<MobileCuaFlowRunResult> {
  const parsed = MobileCuaFlowRunParamsSchema.parse(paramsInput);
  const { flow } = parsed;
  const startedAt = Date.now();
  const deadline = startedAt + parsed.timeoutMs;
  const signal = opts?.signal;

  if (flow.platform !== "any" && flow.platform !== device.platform) {
    throw new MobileCuaError(
      "UNSUPPORTED_ACTION",
      `Mobile flow "${flow.slug}" targets platform "${flow.platform}", but device "${device.deviceId}" is "${device.platform}"`,
    );
  }

  if (parsed.startStepIndex >= flow.steps.length) {
    throw new Error(
      `INVALID_ARGUMENT: startStepIndex (${parsed.startStepIndex}) out of bounds for flow "${flow.slug}" (${flow.steps.length} steps)`,
    );
  }

  const { resolved: resolvedInputs, secrets: inputSecrets } = resolveAndValidateMobileFlowInputs(
    flow.inputs,
    parsed.inputs,
  );

  const scrub = (s: string): string => host.redactText(s, inputSecrets);
  const defaultMaxDepth = parsed.snapshotMaxDepth ?? 12;
  const defaultInteractiveOnly = parsed.snapshotInteractiveOnly ?? false;

  // Enforce optional `flow.appId` foreground pinning fail-closed (NEVER downgraded to needs_heal!)
  let currentForegroundApp: string | undefined = device.foregroundApp;
  const liveFg = await host.getForegroundApp();
  if (liveFg) {
    currentForegroundApp = liveFg;
  }
  if (flow.appId) {
    const expectedApp = normalizeMobileCuaAppId(flow.appId);
    const actualApp = normalizeMobileCuaAppId(currentForegroundApp ?? "");
    if (!actualApp || actualApp !== expectedApp) {
      throw new MobileCuaError(
        "APP_NOT_ALLOWLISTED",
        `Flow "${flow.slug}" requires foreground app "${flow.appId}", but device "${device.deviceId}" foreground app is "${currentForegroundApp ?? "unknown"}"`,
      );
    }
  }

  let lastSnapshotId: string | undefined;
  let cachedSnapshot: MobileCuaSnapshotResult | null = null;
  let cachedFlattened: FlattenedMobileNode[] | null = null;
  let stepsExecuted = 0;
  let assertionsPassed = 0;
  const outputs: Record<string, unknown> = {};

  const checkAbortAndDeadline = (): number => {
    if (signal?.aborted) {
      const abortErr = new Error("Mobile CUA flow aborted");
      abortErr.name = "AbortError";
      throw abortErr;
    }
    const left = deadline - Date.now();
    if (left <= 0) {
      throw new Error(
        `MOBILE_CUA_FLOW_TIMEOUT: Flow "${flow.slug}" timed out after ${parsed.timeoutMs}ms`,
      );
    }
    return left;
  };

  const getFreshSnapshot = async (
    forceRefresh: boolean,
  ): Promise<{
    snapshot: MobileCuaSnapshotResult;
    flattened: FlattenedMobileNode[];
  }> => {
    if (!forceRefresh && cachedSnapshot && cachedFlattened) {
      return { snapshot: cachedSnapshot, flattened: cachedFlattened };
    }
    checkAbortAndDeadline();
    const snapParams = MobileCuaSnapshotParamsSchema.parse({
      deviceId: device.deviceId,
      maxDepth: defaultMaxDepth,
      interactiveOnly: defaultInteractiveOnly,
      delta: false,
    });
    const snap = await host.takeSnapshot(snapParams);
    cachedSnapshot = snap;
    cachedFlattened = flattenMobileTreeWithRolePaths(snap.tree);
    lastSnapshotId = snap.snapshotId;
    if (snap.foregroundApp) {
      currentForegroundApp = snap.foregroundApp;
    }
    return { snapshot: snap, flattened: cachedFlattened };
  };

  const invalidateSnapshotCache = (): void => {
    cachedSnapshot = null;
    cachedFlattened = null;
  };

  const resolveLocators = async (
    locators: readonly MobileCuaFlowLocator[],
    resolveOpts: {
      allowPointFallback: boolean;
      timeoutMs: number;
      forceInitialRefresh?: boolean;
    },
  ): Promise<{
    target: ResolvedMobileFlowTarget | null;
    triedLocators: string[];
    lastSnapshot?: MobileCuaSnapshotResult;
  }> => {
    const triedLocators = locators.map(formatMobileLocatorDescription);
    const semanticLocators = locators.filter((l) => l.strategy !== "screen_norm_point");
    const pointFallback = resolveOpts.allowPointFallback
      ? locators.find((l) => l.strategy === "screen_norm_point" && l.pointNorm !== undefined)
      : undefined;

    const effectiveTimeoutMs = Math.min(resolveOpts.timeoutMs, checkAbortAndDeadline());
    const stepDeadline = Date.now() + effectiveTimeoutMs;
    let firstAttempt = true;
    let lastSnapshot: MobileCuaSnapshotResult | undefined;

    while (true) {
      checkAbortAndDeadline();

      if (semanticLocators.length > 0) {
        const { snapshot, flattened } = await getFreshSnapshot(
          firstAttempt ? Boolean(resolveOpts.forceInitialRefresh) : true,
        );
        firstAttempt = false;
        lastSnapshot = snapshot;

        // Always evaluate semantic locators first and hold `screen_norm_point` fallback
        // until semantic locators exhaust `timeoutMs` so transient render delays never short-circuit.
        for (const loc of semanticLocators) {
          const node = resolveMobileSemanticLocatorInSnapshot(
            snapshot,
            flattened,
            loc,
            device.screenSize,
          );
          if (node) {
            return {
              target: {
                kind: "node",
                node,
                snapshotId: snapshot.snapshotId,
                locatorDesc: formatMobileLocatorDescription(loc),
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
              space: "screen_norm",
            },
            locatorDesc: formatMobileLocatorDescription(pointFallback),
          },
          triedLocators,
          lastSnapshot,
        };
      } else {
        // Only `screen_norm_point` provided with `allowPointFallback: false` (e.g. read_value)
        const { snapshot, flattened } = await getFreshSnapshot(
          firstAttempt ? Boolean(resolveOpts.forceInitialRefresh) : true,
        );
        firstAttempt = false;
        lastSnapshot = snapshot;
        for (const loc of locators) {
          const node = resolveMobileSemanticLocatorInSnapshot(
            snapshot,
            flattened,
            loc,
            device.screenSize,
          );
          if (node) {
            return {
              target: {
                kind: "node",
                node,
                snapshotId: snapshot.snapshotId,
                locatorDesc: formatMobileLocatorDescription(loc),
              },
              triedLocators,
              lastSnapshot,
            };
          }
        }
      }

      const leftMs = Math.min(stepDeadline - Date.now(), deadline - Date.now());
      if (leftMs <= 0) {
        if (semanticLocators.length > 0 && pointFallback?.pointNorm) {
          return {
            target: {
              kind: "point",
              point: {
                x: pointFallback.pointNorm.x,
                y: pointFallback.pointNorm.y,
                space: "screen_norm",
              },
              locatorDesc: formatMobileLocatorDescription(pointFallback),
            },
            triedLocators,
            lastSnapshot,
          };
        }
        if (semanticLocators.length > 0 && !resolveOpts.allowPointFallback && lastSnapshot) {
          const pointNodeLoc = locators.find((l) => l.strategy === "screen_norm_point");
          if (pointNodeLoc) {
            const flatLast = flattenMobileTreeWithRolePaths(lastSnapshot.tree);
            const node = resolveMobileSemanticLocatorInSnapshot(
              lastSnapshot,
              flatLast,
              pointNodeLoc,
              device.screenSize,
            );
            if (node) {
              return {
                target: {
                  kind: "node",
                  node,
                  snapshotId: lastSnapshot.snapshotId,
                  locatorDesc: formatMobileLocatorDescription(pointNodeLoc),
                },
                triedLocators,
                lastSnapshot,
              };
            }
          }
        }
        return { target: null, triedLocators, lastSnapshot };
      }
      await sleepAbortable(
        Math.min(POLL_INTERVAL_MS, leftMs),
        signal ?? new AbortController().signal,
      );
    }
  };

  const buildNeedsHealResult = async (paramsHeal: {
    failedStepIndex: number;
    failedStepId?: string;
    op: string;
    error: string;
    triedLocators: string[];
    recoverySnapshot?: MobileCuaSnapshotResult;
  }): Promise<MobileCuaFlowRunResult> => {
    let recoverySnapshot = paramsHeal.recoverySnapshot;
    if (!recoverySnapshot && !signal?.aborted) {
      try {
        const snapRes = await getFreshSnapshot(true);
        recoverySnapshot = snapRes.snapshot;
      } catch (snapErr) {
        if (isHardMobileSecurityOrAbortError(snapErr, host, signal)) {
          throw host.scrubError(snapErr, inputSecrets);
        }
      }
    }

    const durationMs = Math.max(0, Date.now() - startedAt);
    const driverCalls = host.getDriverCallCount();
    const driverUsed = host.getLastDriverUsed();

    return MobileCuaFlowRunResultSchema.parse({
      status: "needs_heal",
      slug: flow.slug,
      version: flow.version,
      deviceId: device.deviceId,
      platform: device.platform,
      kind: device.kind,
      ...(currentForegroundApp ? { foregroundApp: currentForegroundApp } : {}),
      stepsExecuted,
      totalSteps: flow.steps.length,
      assertionsPassed,
      totalAssertions: flow.assertions.length,
      driverCalls,
      durationMs,
      outputs,
      stateSummary: {
        deviceId: device.deviceId,
        platform: device.platform,
        kind: device.kind,
        ...(currentForegroundApp ? { foregroundApp: currentForegroundApp } : {}),
        driverUsed,
        opsExecuted: stepsExecuted,
        driverCalls,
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

      if (step.op === "sleep") {
        const sleepMs = Math.min(step.sleepMs ?? 0, checkAbortAndDeadline());
        await sleepAbortable(sleepMs, signal ?? new AbortController().signal);
        stepsExecuted += 1;
        continue;
      }

      if (step.op === "back" || step.op === "home") {
        await host.executeAction(
          MobileCuaActionParamsSchema.parse({
            deviceId: device.deviceId,
            action: step.op,
            finalObserve: "none",
          }),
        );
        invalidateSnapshotCache();
        stepsExecuted += 1;
        continue;
      }

      if (step.op === "press_key") {
        const keyVal = interpolateMobileFlowTemplate(step.key!, resolvedInputs);
        await host.executeAction(
          MobileCuaActionParamsSchema.parse({
            deviceId: device.deviceId,
            action: "press_key",
            key: keyVal,
            finalObserve: "none",
          }),
        );
        invalidateSnapshotCache();
        stepsExecuted += 1;
        continue;
      }

      if (step.op === "wait_for") {
        const locators = step.locators ?? [];
        const triedLocators = locators.map(formatMobileLocatorDescription);
        const waitTimeout = Math.min(
          step.timeoutMs ??
            (step.optional ? DEFAULT_OPTIONAL_STEP_TIMEOUT_MS : DEFAULT_WAIT_FOR_TIMEOUT_MS),
          checkAbortAndDeadline(),
        );
        const waitDeadline = Date.now() + waitTimeout;
        let satisfied = false;
        let lastSnap: MobileCuaSnapshotResult | undefined;
        let firstPoll = true;

        while (true) {
          checkAbortAndDeadline();
          const { snapshot, flattened } = await getFreshSnapshot(!firstPoll);
          firstPoll = false;
          lastSnap = snapshot;

          const matchedNode = locators.some(
            (loc) =>
              resolveMobileSemanticLocatorInSnapshot(snapshot, flattened, loc, device.screenSize) !==
              null,
          );
          if (step.gone ? !matchedNode : matchedNode) {
            satisfied = true;
            break;
          }
          const left = Math.min(waitDeadline - Date.now(), deadline - Date.now());
          if (left <= 0) break;
          await sleepAbortable(
            Math.min(POLL_INTERVAL_MS, left),
            signal ?? new AbortController().signal,
          );
        }

        if (!satisfied) {
          if (step.optional) {
            continue;
          }
          return await buildNeedsHealResult({
            failedStepIndex: stepIdx,
            failedStepId: step.id,
            op: step.op,
            error: `Timed out after ${waitTimeout}ms waiting for mobile element ${step.gone ? "to disappear" : "to appear"}`,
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
          step.timeoutMs ??
          (step.optional ? DEFAULT_OPTIONAL_STEP_TIMEOUT_MS : DEFAULT_LOCATOR_TIMEOUT_MS);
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
            error: `Unable to locate mobile element for read_value step "${step.id}"`,
            triedLocators: resolved.triedLocators,
            recoverySnapshot: resolved.lastSnapshot,
          });
        }

        if (isPasswordMobileNode(resolved.target.node)) {
          throw new MobileCuaError(
            "PASSWORD_FIELD_BLOCKED",
            `Refusing read_value on password field "${resolved.target.node.ref}" in flow step "${step.id}"`,
          );
        }

        const rawVal = resolved.target.node.text ?? resolved.target.node.contentDesc ?? "";
        outputs[step.saveAs!] = scrub(rawVal);
        stepsExecuted += 1;
        continue;
      }

      if (step.op === "swipe") {
        let startPoint: { x: number; y: number; space: "screen_norm" } | undefined;
        let endPoint: { x: number; y: number; space: "screen_norm" } | undefined;

        if (step.locators && step.locators.length > 0 && step.endPointNorm) {
          const timeoutMs =
            step.timeoutMs ??
            (step.optional ? DEFAULT_OPTIONAL_STEP_TIMEOUT_MS : DEFAULT_LOCATOR_TIMEOUT_MS);
          const resolved = await resolveLocators(step.locators, {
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
              error: `Unable to locate swipe start element for step "${step.id}"`,
              triedLocators: resolved.triedLocators,
              recoverySnapshot: resolved.lastSnapshot,
            });
          }
          if (resolved.target.kind === "point") {
            startPoint = resolved.target.point;
          } else {
            const logicalScreen = resolved.lastSnapshot?.screenSize ?? device.screenSize;
            if (resolved.target.node.bounds && logicalScreen) {
              const b = resolved.target.node.bounds;
              startPoint = {
                x: Math.max(0, Math.min(1, (b.x + b.width / 2) / logicalScreen.width)),
                y: Math.max(0, Math.min(1, (b.y + b.height / 2) / logicalScreen.height)),
                space: "screen_norm",
              };
            }
          }
          endPoint = {
            x: step.endPointNorm.x,
            y: step.endPointNorm.y,
            space: "screen_norm",
          };
        }

        await host.executeAction(
          MobileCuaActionParamsSchema.parse({
            deviceId: device.deviceId,
            action: "swipe",
            ...(startPoint ? { point: startPoint } : {}),
            ...(endPoint ? { endPoint } : {}),
            ...(step.direction ? { direction: step.direction } : {}),
            ...(step.durationMs !== undefined ? { durationMs: step.durationMs } : {}),
            finalObserve: "none",
          }),
        );
        invalidateSnapshotCache();
        stepsExecuted += 1;
        continue;
      }

      if (step.op === "type_text") {
        const interpolated = interpolateMobileFlowTemplate(step.value!, resolvedInputs);
        if (interpolated.length >= 2) {
          inputSecrets.add(interpolated);
        }

        let targetRef: string | undefined;
        let snapshotId: string | undefined;

        if (step.locators && step.locators.length > 0) {
          const timeoutMs =
            step.timeoutMs ??
            (step.optional ? DEFAULT_OPTIONAL_STEP_TIMEOUT_MS : DEFAULT_LOCATOR_TIMEOUT_MS);
          const resolved = await resolveLocators(step.locators, {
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
              error: `Unable to locate input element for type_text step "${step.id}"`,
              triedLocators: resolved.triedLocators,
              recoverySnapshot: resolved.lastSnapshot,
            });
          }
          if (isPasswordMobileNode(resolved.target.node)) {
            throw new MobileCuaError(
              "PASSWORD_FIELD_BLOCKED",
              `Refusing type_text into password field "${resolved.target.node.ref}" in flow step "${step.id}"`,
            );
          }
          targetRef = resolved.target.node.ref;
          snapshotId = resolved.target.snapshotId;
        }

        await host.executeAction(
          MobileCuaActionParamsSchema.parse({
            deviceId: device.deviceId,
            action: "type_text",
            text: interpolated,
            ...(targetRef ? { target: targetRef } : {}),
            ...(snapshotId ? { snapshotId } : {}),
            finalObserve: "none",
          }),
        );
        invalidateSnapshotCache();
        stepsExecuted += 1;
        continue;
      }

      // tap | double_tap | long_press
      if (step.op === "tap" || step.op === "double_tap" || step.op === "long_press") {
        const locators = step.locators ?? [];
        const timeoutMs =
          step.timeoutMs ??
          (step.optional ? DEFAULT_OPTIONAL_STEP_TIMEOUT_MS : DEFAULT_LOCATOR_TIMEOUT_MS);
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
            error: `Unable to locate target element for ${step.op} step "${step.id}"`,
            triedLocators: resolved.triedLocators,
            recoverySnapshot: resolved.lastSnapshot,
          });
        }

        if (resolved.target.kind === "node") {
          await host.executeAction(
            MobileCuaActionParamsSchema.parse({
              deviceId: device.deviceId,
              action: step.op,
              target: resolved.target.node.ref,
              snapshotId: resolved.target.snapshotId,
              ...(step.durationMs !== undefined ? { durationMs: step.durationMs } : {}),
              finalObserve: "none",
            }),
          );
        } else {
          await host.executeAction(
            MobileCuaActionParamsSchema.parse({
              deviceId: device.deviceId,
              action: step.op,
              point: resolved.target.point,
              ...(step.durationMs !== undefined ? { durationMs: step.durationMs } : {}),
              finalObserve: "none",
            }),
          );
        }
        invalidateSnapshotCache();
        stepsExecuted += 1;
        continue;
      }
    }

    // 2. Run deterministic assertions
    for (let assertIdx = 0; assertIdx < flow.assertions.length; assertIdx++) {
      const assertion = flow.assertions[assertIdx]!;
      checkAbortAndDeadline();
      const assertRes = await evaluateMobileAssertion(assertion, {
        resolvedInputs,
        outputs,
        deadline,
        signal,
        fallbackScreenSize: device.screenSize,
        getFreshSnapshot,
        getForegroundApp: async () => {
          const fg = await host.getForegroundApp();
          if (fg) currentForegroundApp = fg;
          return currentForegroundApp;
        },
      });
      if (!assertRes.passed) {
        return await buildNeedsHealResult({
          failedStepIndex: Math.max(0, flow.steps.length - 1),
          failedStepId: flow.steps[flow.steps.length - 1]?.id,
          op: `assertion:${assertion.kind}`,
          error: assertRes.reason,
          triedLocators: assertRes.triedLocators,
          recoverySnapshot: assertRes.lastSnapshot,
        });
      }
      assertionsPassed += 1;
    }

    // 3. Final observation
    let finalSnapshot: MobileCuaSnapshotResult | undefined;
    let finalScreenshot: MobileCuaScreenshotResult | undefined;

    if (parsed.finalObserve === "snapshot" || parsed.finalObserve === "delta_snapshot") {
      finalSnapshot = await host.takeSnapshot(
        MobileCuaSnapshotParamsSchema.parse({
          deviceId: device.deviceId,
          maxDepth: defaultMaxDepth,
          interactiveOnly: defaultInteractiveOnly,
          delta: parsed.finalObserve === "delta_snapshot",
        }),
      );
      lastSnapshotId = finalSnapshot.snapshotId;
      if (finalSnapshot.foregroundApp) {
        currentForegroundApp = finalSnapshot.foregroundApp;
      }
    } else if (parsed.finalObserve === "screenshot") {
      finalScreenshot = await host.takeScreenshot(
        MobileCuaScreenshotParamsSchema.parse({
          deviceId: device.deviceId,
          format: parsed.screenshotFormat ?? "png",
          ...(parsed.screenshotQuality !== undefined ? { quality: parsed.screenshotQuality } : {}),
          ...(parsed.screenshotMaxWidth !== undefined
            ? { maxWidth: parsed.screenshotMaxWidth }
            : {}),
          ...(parsed.inlineImage !== undefined ? { inlineImage: parsed.inlineImage } : {}),
        }),
      );
      if (finalScreenshot.foregroundApp) {
        currentForegroundApp = finalScreenshot.foregroundApp;
      }
    }

    const durationMs = Math.max(0, Date.now() - startedAt);
    const driverCalls = host.getDriverCallCount();
    const driverUsed = host.getLastDriverUsed();

    return MobileCuaFlowRunResultSchema.parse({
      status: "completed",
      slug: flow.slug,
      version: flow.version,
      deviceId: device.deviceId,
      platform: device.platform,
      kind: device.kind,
      ...(currentForegroundApp ? { foregroundApp: currentForegroundApp } : {}),
      stepsExecuted,
      totalSteps: flow.steps.length,
      assertionsPassed,
      totalAssertions: flow.assertions.length,
      driverCalls,
      durationMs,
      outputs,
      stateSummary: {
        deviceId: device.deviceId,
        platform: device.platform,
        kind: device.kind,
        ...(currentForegroundApp ? { foregroundApp: currentForegroundApp } : {}),
        driverUsed,
        opsExecuted: stepsExecuted,
        driverCalls,
        durationMs,
        ...(lastSnapshotId ? { lastSnapshotId } : {}),
      },
      ...(finalSnapshot ? { finalSnapshot } : {}),
      ...(finalScreenshot ? { finalScreenshot } : {}),
    });
  } catch (err) {
    if (isHardMobileSecurityOrAbortError(err, host, signal)) {
      throw host.scrubError(err, inputSecrets);
    }
    throw host.scrubError(err, inputSecrets);
  }
}

async function evaluateMobileAssertion(
  assertion: MobileCuaFlowAssertion,
  ctx: {
    resolvedInputs: Record<string, string>;
    outputs: Record<string, unknown>;
    deadline: number;
    signal?: AbortSignal;
    fallbackScreenSize?: MobileCuaScreenSize;
    getFreshSnapshot: (forceRefresh: boolean) => Promise<{
      snapshot: MobileCuaSnapshotResult;
      flattened: FlattenedMobileNode[];
    }>;
    getForegroundApp: () => Promise<string | undefined>;
  },
): Promise<{
  passed: boolean;
  reason: string;
  triedLocators: string[];
  lastSnapshot?: MobileCuaSnapshotResult;
}> {
  const triedLocators = (assertion.locators ?? []).map(formatMobileLocatorDescription);

  if (assertion.kind === "output_non_empty") {
    const val = ctx.outputs[assertion.outputKey!];
    const ok =
      val !== undefined &&
      val !== null &&
      (typeof val !== "string" || val.trim().length > 0);
    return {
      passed: ok,
      reason: ok ? "" : `Assertion output_non_empty failed for key "${assertion.outputKey}"`,
      triedLocators,
    };
  }

  if (assertion.kind === "foreground_app_equals") {
    const expected = normalizeMobileCuaAppId(
      interpolateMobileFlowTemplate(assertion.expected!, ctx.resolvedInputs),
    );
    const timeoutMs = Math.min(
      assertion.timeoutMs ?? DEFAULT_ASSERTION_TIMEOUT_MS,
      Math.max(1, ctx.deadline - Date.now()),
    );
    const assertDeadline = Date.now() + timeoutMs;
    while (true) {
      const actual = normalizeMobileCuaAppId((await ctx.getForegroundApp()) ?? "");
      if (actual === expected) {
        return { passed: true, reason: "", triedLocators };
      }
      const left = Math.min(assertDeadline - Date.now(), ctx.deadline - Date.now());
      if (left <= 0) {
        return {
          passed: false,
          reason: `Assertion foreground_app_equals failed: expected "${expected}", got "${actual || "unknown"}"`,
          triedLocators,
        };
      }
      await sleepAbortable(
        Math.min(POLL_INTERVAL_MS, left),
        ctx.signal ?? new AbortController().signal,
      );
    }
  }

  const locators = assertion.locators ?? [];
  const timeoutMs = Math.min(
    assertion.timeoutMs ?? DEFAULT_ASSERTION_TIMEOUT_MS,
    Math.max(1, ctx.deadline - Date.now()),
  );
  const assertDeadline = Date.now() + timeoutMs;
  let firstPoll = true;
  let lastSnapshot: MobileCuaSnapshotResult | undefined;

  while (true) {
    const { snapshot, flattened } = await ctx.getFreshSnapshot(!firstPoll);
    firstPoll = false;
    lastSnapshot = snapshot;

    let matchedNode: MobileCuaElementNode | null = null;
    for (const loc of locators) {
      const hit = resolveMobileSemanticLocatorInSnapshot(
        snapshot,
        flattened,
        loc,
        ctx.fallbackScreenSize,
      );
      if (hit) {
        matchedNode = hit;
        break;
      }
    }

    if (assertion.kind === "element_visible" && matchedNode) {
      return { passed: true, reason: "", triedLocators, lastSnapshot };
    }
    if (assertion.kind === "element_hidden" && !matchedNode) {
      return { passed: true, reason: "", triedLocators, lastSnapshot };
    }
    if (assertion.kind === "element_text_contains" && matchedNode) {
      if (isPasswordMobileNode(matchedNode)) {
        throw new MobileCuaError(
          "PASSWORD_FIELD_BLOCKED",
          `Refusing element_text_contains assertion on password field "${matchedNode.ref}"`,
        );
      }
      const expected = interpolateMobileFlowTemplate(assertion.expected!, ctx.resolvedInputs);
      const actualText = `${matchedNode.text ?? ""} ${matchedNode.contentDesc ?? ""}`;
      if (actualText.toLowerCase().includes(expected.toLowerCase())) {
        return { passed: true, reason: "", triedLocators, lastSnapshot };
      }
    }

    const left = Math.min(assertDeadline - Date.now(), ctx.deadline - Date.now());
    if (left <= 0) {
      return {
        passed: false,
        reason: `Assertion ${assertion.kind} failed after ${timeoutMs}ms`,
        triedLocators,
        lastSnapshot,
      };
    }
    await sleepAbortable(
      Math.min(POLL_INTERVAL_MS, left),
      ctx.signal ?? new AbortController().signal,
    );
  }
}
