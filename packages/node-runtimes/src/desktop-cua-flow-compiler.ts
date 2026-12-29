import {
  DESKTOP_CUA_EPHEMERAL_REF_REGEX,
  DESKTOP_CUA_FLOW_INPUT_KEY_REGEX,
  DesktopCuaFlowCompileParamsSchema,
  DesktopCuaFlowSchema,
  type DesktopCuaA11yNode,
  type DesktopCuaActionParams,
  type DesktopCuaFlow,
  type DesktopCuaFlowCompileInput,
  type DesktopCuaFlowInputField,
  type DesktopCuaFlowLocator,
  type DesktopCuaFlowNormPoint,
  type DesktopCuaFlowPlatform,
  type DesktopCuaFlowStep,
  type DesktopCuaFlowStepOp,
  type DesktopCuaFocusPolicy,
  type DesktopCuaRect,
  type DesktopCuaScrollDirection,
  type DesktopCuaSnapshotResult,
} from "@nous/protocol";

export const MAX_DESKTOP_CUA_TRAJECTORY_ENTRIES = 64;
export const MAX_CACHED_SNAPSHOT_INDEXES_PER_WINDOW = 8;

const COMPILABLE_ACTION_OPS = new Set<string>([
  "click",
  "double_click",
  "right_click",
  "type_text",
  "set_value",
  "press_key",
  "scroll",
  "focus",
]);

const PASSWORD_ROLE_RE = /(?:secure|password)/i;

export interface DesktopCuaIndexedNodeMeta {
  ref: string;
  role: string;
  name?: string;
  description?: string;
  rolePath: string[];
  bounds?: DesktopCuaRect;
  pointNorm?: DesktopCuaFlowNormPoint;
  isPassword: boolean;
  roleNameIndex: number;
  rolePathIndex: number;
}

export interface DesktopCuaSnapshotNodeIndex {
  snapshotId: string;
  windowBounds: DesktopCuaRect;
  byRef: Map<string, DesktopCuaIndexedNodeMeta>;
}

/**
 * Secret-free recorded desktop action stored in the per-window trajectory ring buffer.
 * NEVER retains raw typed text, secrets, or password values.
 */
export interface DesktopCuaTrajectoryEntry {
  timestamp: number;
  op: Exclude<DesktopCuaFlowStepOp, "wait_for" | "read_value" | "sleep">;
  nodeMeta?: DesktopCuaIndexedNodeMeta;
  pointNorm?: DesktopCuaFlowNormPoint;
  keys?: string[];
  direction?: DesktopCuaScrollDirection;
  amount?: number;
  focusPolicy?: DesktopCuaFocusPolicy;
  /** True for `type_text`/`set_value` — raw text is NEVER persisted in the trajectory buffer. */
  parameterizedText?: boolean;
  /** Non-secret hint derived solely from target UI control label/role for input key naming. */
  inputHint?: string;
}

export function normalizeA11yRoleName(role: string): string {
  return role.trim().toLowerCase().replace(/^ax/, "");
}

function isEphemeralRefString(val: string | undefined): boolean {
  return typeof val === "string" && DESKTOP_CUA_EPHEMERAL_REF_REGEX.test(val.trim());
}

function clampNorm(n: number): number {
  if (!Number.isFinite(n)) return 0.5;
  return Number(Math.max(0, Math.min(1, n)).toFixed(4));
}

export function computeNodeCenterPointNorm(
  nodeBounds: DesktopCuaRect | undefined,
  windowBounds: DesktopCuaRect | undefined,
): DesktopCuaFlowNormPoint | undefined {
  if (
    !nodeBounds ||
    !windowBounds ||
    !Number.isFinite(windowBounds.width) ||
    !Number.isFinite(windowBounds.height) ||
    windowBounds.width <= 0 ||
    windowBounds.height <= 0
  ) {
    return undefined;
  }
  const centerX = nodeBounds.x + nodeBounds.width / 2;
  const centerY = nodeBounds.y + nodeBounds.height / 2;
  // Support both window-relative and screen-absolute coordinates safely
  const relX =
    nodeBounds.x >= windowBounds.x && nodeBounds.x <= windowBounds.x + windowBounds.width
      ? centerX - windowBounds.x
      : centerX;
  const relY =
    nodeBounds.y >= windowBounds.y && nodeBounds.y <= windowBounds.y + windowBounds.height
      ? centerY - windowBounds.y
      : centerY;
  return {
    x: clampNorm(relX / windowBounds.width),
    y: clampNorm(relY / windowBounds.height),
  };
}

/**
 * Indexes a scrubbed snapshot tree by `@uN` ref, recording each node's ancestor-to-node
 * `rolePath`, normalized center `pointNorm`, and sibling disambiguation indices.
 */
export function indexDesktopCuaSnapshotNodes(
  snapshot: DesktopCuaSnapshotResult,
): DesktopCuaSnapshotNodeIndex {
  const byRef = new Map<string, DesktopCuaIndexedNodeMeta>();
  const roleNameCounts = new Map<string, number>();
  const rolePathCounts = new Map<string, number>();

  const walk = (nodes: readonly DesktopCuaA11yNode[], ancestors: string[]): void => {
    for (const node of nodes) {
      const normRole = normalizeA11yRoleName(node.role) || "unknown";
      const rolePath = [...ancestors, normRole].slice(-16);
      const rolePathKey = rolePath.join(">");
      const rolePathIndex = rolePathCounts.get(rolePathKey) ?? 0;
      rolePathCounts.set(rolePathKey, rolePathIndex + 1);

      const cleanName = typeof node.name === "string" ? node.name.trim() : undefined;
      let roleNameIndex = 0;
      if (cleanName) {
        const rnKey = `${normRole}::${cleanName.toLowerCase()}`;
        roleNameIndex = roleNameCounts.get(rnKey) ?? 0;
        roleNameCounts.set(rnKey, roleNameIndex + 1);
      }

      const isPassword = node.isPassword === true || PASSWORD_ROLE_RE.test(node.role);
      const pointNorm = computeNodeCenterPointNorm(node.bounds, snapshot.bounds);

      byRef.set(node.ref, {
        ref: node.ref,
        role: node.role,
        ...(cleanName ? { name: cleanName } : {}),
        ...(typeof node.description === "string" && node.description.trim().length > 0
          ? { description: node.description.trim() }
          : {}),
        rolePath,
        ...(node.bounds ? { bounds: node.bounds } : {}),
        ...(pointNorm ? { pointNorm } : {}),
        isPassword,
        roleNameIndex,
        rolePathIndex,
      });

      if (node.children && node.children.length > 0) {
        walk(node.children, rolePath);
      }
    }
  };

  walk(snapshot.tree, []);

  return {
    snapshotId: snapshot.snapshotId,
    windowBounds: snapshot.bounds,
    byRef,
  };
}

/**
 * Bounded per-window snapshot metadata & trajectory recorder.
 */
export class DesktopCuaTrajectoryStore {
  private readonly snapshotIndexes = new Map<string, DesktopCuaSnapshotNodeIndex[]>();
  private readonly trajectories = new Map<string, DesktopCuaTrajectoryEntry[]>();

  public recordSnapshot(snapshot: DesktopCuaSnapshotResult): void {
    const idx = indexDesktopCuaSnapshotNodes(snapshot);
    const list = this.snapshotIndexes.get(snapshot.windowId) ?? [];
    list.push(idx);
    while (list.length > MAX_CACHED_SNAPSHOT_INDEXES_PER_WINDOW) {
      list.shift();
    }
    this.snapshotIndexes.set(snapshot.windowId, list);
  }

  public lookupNodeMeta(
    windowId: string,
    ref: string,
    snapshotId?: string,
  ): DesktopCuaIndexedNodeMeta | undefined {
    const list = this.snapshotIndexes.get(windowId);
    if (!list || list.length === 0) return undefined;
    if (snapshotId) {
      for (let i = list.length - 1; i >= 0; i--) {
        if (list[i]!.snapshotId === snapshotId) {
          return list[i]!.byRef.get(ref);
        }
      }
    }
    for (let i = list.length - 1; i >= 0; i--) {
      const hit = list[i]!.byRef.get(ref);
      if (hit) return hit;
    }
    return undefined;
  }

  public recordAction(params: DesktopCuaActionParams): void {
    if (!params.windowId || !COMPILABLE_ACTION_OPS.has(params.action)) {
      return;
    }
    const op = params.action as DesktopCuaTrajectoryEntry["op"];
    const nodeMeta = params.target
      ? this.lookupNodeMeta(params.windowId, params.target, params.snapshotId)
      : undefined;

    // Never record actions targeting password fields
    if (nodeMeta?.isPassword) {
      return;
    }

    let pointNorm: DesktopCuaFlowNormPoint | undefined = nodeMeta?.pointNorm;
    if (!pointNorm && params.point?.space === "window_norm") {
      pointNorm = {
        x: clampNorm(params.point.x),
        y: clampNorm(params.point.y),
      };
    }

    const isTextAction = op === "type_text" || op === "set_value";
    const inputHint = isTextAction
      ? deriveSafeInputHint(nodeMeta?.name ?? nodeMeta?.description ?? nodeMeta?.role)
      : undefined;

    const entry: DesktopCuaTrajectoryEntry = {
      timestamp: Date.now(),
      op,
      ...(nodeMeta ? { nodeMeta: { ...nodeMeta, rolePath: [...nodeMeta.rolePath] } } : {}),
      ...(pointNorm ? { pointNorm } : {}),
      ...(params.keys ? { keys: [...params.keys] } : {}),
      ...(params.direction ? { direction: params.direction } : {}),
      ...(params.amount !== undefined ? { amount: params.amount } : {}),
      ...(params.focusPolicy ? { focusPolicy: params.focusPolicy } : {}),
      ...(isTextAction ? { parameterizedText: true } : {}),
      ...(inputHint ? { inputHint } : {}),
    };

    const list = this.trajectories.get(params.windowId) ?? [];
    list.push(entry);
    while (list.length > MAX_DESKTOP_CUA_TRAJECTORY_ENTRIES) {
      list.shift();
    }
    this.trajectories.set(params.windowId, list);
  }

  public getTrajectory(windowId: string, maxEntries = MAX_DESKTOP_CUA_TRAJECTORY_ENTRIES): DesktopCuaTrajectoryEntry[] {
    const list = this.trajectories.get(windowId) ?? [];
    const cap = Math.max(1, Math.min(MAX_DESKTOP_CUA_TRAJECTORY_ENTRIES, Math.trunc(maxEntries)));
    return list.slice(-cap);
  }

  public clearWindow(windowId: string): void {
    this.snapshotIndexes.delete(windowId);
    this.trajectories.delete(windowId);
  }

  public clearAll(): void {
    this.snapshotIndexes.clear();
    this.trajectories.clear();
  }
}

function deriveSafeInputHint(rawLabel: string | undefined): string | undefined {
  if (!rawLabel) return undefined;
  const normalized = rawLabel
    .trim()
    .toLowerCase()
    .replace(/[^a-z0-9_]+/g, "_")
    .replace(/^_+|_+$/g, "")
    .slice(0, 32);
  if (!normalized) return undefined;
  const candidate = /^[a-zA-Z_]/.test(normalized) ? normalized : `field_${normalized}`;
  return DESKTOP_CUA_FLOW_INPUT_KEY_REGEX.test(candidate) ? candidate : undefined;
}

/**
 * Builds ranked multi-candidate stable AX/UIA locators from recorded node metadata and/or
 * normalized coordinates. Strictly rejects ephemeral `@uN` references.
 */
export function buildRankedStableLocators(
  nodeMeta: DesktopCuaIndexedNodeMeta | undefined,
  fallbackPointNorm?: DesktopCuaFlowNormPoint,
): DesktopCuaFlowLocator[] {
  const locators: DesktopCuaFlowLocator[] = [];
  const seenKeys = new Set<string>();

  const pushUnique = (loc: DesktopCuaFlowLocator): void => {
    if (locators.length >= 6) return;
    const key = JSON.stringify(loc);
    if (seenKeys.has(key)) return;
    seenKeys.add(key);
    locators.push(loc);
  };

  if (nodeMeta) {
    const role = nodeMeta.role.trim();
    const safeRole = role && !isEphemeralRefString(role) ? role : undefined;
    const safeName =
      nodeMeta.name && !isEphemeralRefString(nodeMeta.name) ? nodeMeta.name.trim() : undefined;
    const safeDesc =
      nodeMeta.description && !isEphemeralRefString(nodeMeta.description)
        ? nodeMeta.description.trim()
        : undefined;
    const safeRolePath = nodeMeta.rolePath
      .map((s) => s.trim())
      .filter((s) => s.length > 0 && !isEphemeralRefString(s))
      .slice(0, 16);

    // 1. role_name (highest semantic precision)
    if (safeRole && safeName) {
      pushUnique({
        strategy: "role_name",
        role: safeRole,
        name: safeName,
        ...(nodeMeta.roleNameIndex > 0 ? { index: nodeMeta.roleNameIndex } : {}),
      });
    }

    // 2. role_name_contains (resilient to minor label suffix/prefix decoration)
    if (safeRole && safeName) {
      pushUnique({
        strategy: "role_name_contains",
        role: safeRole,
        nameContains: safeName,
        ...(nodeMeta.roleNameIndex > 0 ? { index: nodeMeta.roleNameIndex } : {}),
      });
    }

    // 3. role_description
    if (safeRole && safeDesc) {
      pushUnique({
        strategy: "role_description",
        role: safeRole,
        descriptionContains: safeDesc,
      });
    }

    // 4. path_roles (structural accessibility hierarchy fallback)
    if (safeRolePath.length > 0) {
      pushUnique({
        strategy: "path_roles",
        rolePath: safeRolePath,
        ...(nodeMeta.rolePathIndex > 0 ? { index: nodeMeta.rolePathIndex } : {}),
      });
    }
  }

  // 5. window_norm_point (DPI-independent normalized coordinates fallback)
  const pt = nodeMeta?.pointNorm ?? fallbackPointNorm;
  if (pt) {
    pushUnique({
      strategy: "window_norm_point",
      pointNorm: {
        x: clampNorm(pt.x),
        y: clampNorm(pt.y),
      },
    });
  }

  return locators;
}

export interface CompileDesktopCuaFlowContext {
  appId: string;
  windowTitle?: string;
  platform?: NodeJS.Platform;
  defaultFocusPolicy?: DesktopCuaFocusPolicy;
  trajectory: readonly DesktopCuaTrajectoryEntry[];
}

function toFlowPlatform(platform?: NodeJS.Platform): DesktopCuaFlowPlatform {
  if (platform === "darwin" || platform === "win32" || platform === "linux") {
    return platform;
  }
  return "any";
}

/**
 * Compiles a bounded per-window Desktop CUA trajectory into a validated, secret-free,
 * parameterized `DesktopCuaFlow` with ranked stable locators and zero `@uN` references.
 */
export function compileDesktopCuaFlow(
  paramsInput: DesktopCuaFlowCompileInput,
  ctx: CompileDesktopCuaFlowContext,
): DesktopCuaFlow {
  const params = DesktopCuaFlowCompileParamsSchema.parse(paramsInput);
  const entries = ctx.trajectory.slice(-params.maxTrajectoryEntries);

  const declaredInputs: DesktopCuaFlowInputField[] = (params.inputs ?? []).map((f) => ({ ...f }));
  const usedInputKeys = new Set<string>(declaredInputs.map((f) => f.key));
  const declaredQueue = [...declaredInputs];
  const boundDeclaredKeys = new Set<string>();

  const allocateInputKey = (hint?: string): string => {
    // 1. Prefer an unbound declared input whose key matches the hint
    if (hint) {
      const exactIdx = declaredQueue.findIndex(
        (f) => !boundDeclaredKeys.has(f.key) && f.key.toLowerCase() === hint.toLowerCase(),
      );
      if (exactIdx >= 0) {
        const key = declaredQueue[exactIdx]!.key;
        boundDeclaredKeys.add(key);
        return key;
      }
    }
    // 2. Otherwise consume next unbound declared input in order
    const nextDeclared = declaredQueue.find((f) => !boundDeclaredKeys.has(f.key));
    if (nextDeclared) {
      boundDeclaredKeys.add(nextDeclared.key);
      return nextDeclared.key;
    }
    // 3. Auto-generate a clean deterministic input key
    const base = hint && DESKTOP_CUA_FLOW_INPUT_KEY_REGEX.test(hint) ? hint : "input";
    let candidate = base;
    let suffix = 1;
    while (usedInputKeys.has(candidate)) {
      suffix += 1;
      candidate = `${base}_${suffix}`;
    }
    usedInputKeys.add(candidate);
    declaredInputs.push({
      key: candidate,
      type: "string",
      required: true,
    });
    return candidate;
  };

  const steps: DesktopCuaFlowStep[] = [];
  let prevWasFocus = false;

  for (const entry of entries) {
    if (steps.length >= 80) break;

    // Deduplicate trivial consecutive `focus` calls
    if (entry.op === "focus") {
      if (prevWasFocus) continue;
      prevWasFocus = true;
      steps.push({
        id: `step_${steps.length + 1}_focus`,
        op: "focus",
        optional: false,
      });
      continue;
    }

    prevWasFocus = false;
    const locators = buildRankedStableLocators(entry.nodeMeta, entry.pointNorm);

    if (entry.op === "click" || entry.op === "double_click" || entry.op === "right_click") {
      if (locators.length === 0) {
        // Cannot compile a click step without any stable locator or normalized point
        continue;
      }
      steps.push({
        id: `step_${steps.length + 1}_${entry.op}`,
        op: entry.op,
        locators,
        optional: false,
        ...(entry.focusPolicy ? { focusPolicy: entry.focusPolicy } : {}),
      });
      continue;
    }

    if (entry.op === "type_text" || entry.op === "set_value") {
      const inputKey = allocateInputKey(entry.inputHint);
      steps.push({
        id: `step_${steps.length + 1}_${entry.op}`,
        op: entry.op,
        ...(locators.length > 0 ? { locators } : {}),
        value: `{{inputs.${inputKey}}}`,
        optional: false,
        ...(entry.focusPolicy ? { focusPolicy: entry.focusPolicy } : {}),
      });
      continue;
    }

    if (entry.op === "press_key") {
      if (!entry.keys || entry.keys.length === 0) continue;
      steps.push({
        id: `step_${steps.length + 1}_press_key`,
        op: "press_key",
        keys: [...entry.keys],
        optional: false,
        ...(entry.focusPolicy ? { focusPolicy: entry.focusPolicy } : {}),
      });
      continue;
    }

    if (entry.op === "scroll") {
      if (!entry.direction) continue;
      steps.push({
        id: `step_${steps.length + 1}_scroll`,
        op: "scroll",
        ...(locators.length > 0 ? { locators } : {}),
        direction: entry.direction,
        ...(entry.amount !== undefined ? { amount: entry.amount } : {}),
        optional: false,
        ...(entry.focusPolicy ? { focusPolicy: entry.focusPolicy } : {}),
      });
      continue;
    }
  }

  if (steps.length === 0) {
    throw new Error(
      `NO_TRAJECTORY_ACTIONS: No compilable desktop actions recorded for window "${params.windowId}"`,
    );
  }

  const now = Date.now();
  const title =
    params.title?.trim() ||
    (ctx.windowTitle ? `${params.slug} (${ctx.windowTitle.slice(0, 64)})` : params.slug);

  return DesktopCuaFlowSchema.parse({
    slug: params.slug,
    version: 1,
    title,
    ...(params.description ? { description: params.description } : {}),
    appId: ctx.appId,
    platform: toFlowPlatform(ctx.platform),
    ...(ctx.defaultFocusPolicy ? { defaultFocusPolicy: ctx.defaultFocusPolicy } : {}),
    inputs: declaredInputs,
    steps,
    assertions: params.assertions ?? [],
    metadata: {
      compiledFromTrajectory: true,
      createdAt: now,
      updatedAt: now,
      healCount: 0,
    },
  });
}
