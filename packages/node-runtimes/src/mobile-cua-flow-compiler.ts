import {
  MOBILE_CUA_EPHEMERAL_REF_REGEX,
  MOBILE_CUA_FLOW_INPUT_KEY_REGEX,
  MobileCuaFlowCompileParamsSchema,
  MobileCuaFlowSchema,
  type MobileCuaActionParams,
  type MobileCuaElementNode,
  type MobileCuaFlow,
  type MobileCuaFlowCompileInput,
  type MobileCuaFlowInputField,
  type MobileCuaFlowLocator,
  type MobileCuaFlowNormPoint,
  type MobileCuaFlowPlatform,
  type MobileCuaFlowStep,
  type MobileCuaFlowStepOp,
  type MobileCuaPlatform,
  type MobileCuaRect,
  type MobileCuaScreenSize,
  type MobileCuaSnapshotResult,
  type MobileCuaSwipeDirection,
  normalizeMobileCuaDeviceId,
} from "@nous/protocol";

export const MAX_MOBILE_CUA_TRAJECTORY_ENTRIES = 64;
export const MAX_CACHED_MOBILE_SNAPSHOT_INDEXES_PER_DEVICE = 8;

const COMPILABLE_MOBILE_ACTION_OPS = new Set<string>([
  "tap",
  "double_tap",
  "long_press",
  "swipe",
  "type_text",
  "press_key",
  "back",
  "home",
]);

const PASSWORD_ROLE_RE = /(?:secure_text_field|password)/i;

export interface MobileCuaIndexedNodeMeta {
  ref: string;
  role: string;
  resourceId?: string;
  accessibilityId?: string;
  text?: string;
  contentDesc?: string;
  rolePath: string[];
  bounds?: MobileCuaRect;
  pointNorm?: MobileCuaFlowNormPoint;
  isPassword: boolean;
  resourceIdIndex: number;
  accessibilityIdIndex: number;
  roleTextIndex: number;
  rolePathIndex: number;
}

export interface MobileCuaSnapshotNodeIndex {
  snapshotId: string;
  screenSize?: MobileCuaScreenSize;
  byRef: Map<string, MobileCuaIndexedNodeMeta>;
}

/**
 * Secret-free recorded mobile action stored in the bounded per-device trajectory ring buffer.
 * NEVER retains raw typed text, secrets, or password values.
 */
export interface MobileCuaTrajectoryEntry {
  timestamp: number;
  op: Exclude<MobileCuaFlowStepOp, "wait_for" | "read_value" | "sleep">;
  nodeMeta?: MobileCuaIndexedNodeMeta;
  pointNorm?: MobileCuaFlowNormPoint;
  endPointNorm?: MobileCuaFlowNormPoint;
  direction?: MobileCuaSwipeDirection;
  durationMs?: number;
  key?: string;
  /** True for `type_text` — raw typed text is NEVER stored in the trajectory buffer. */
  parameterizedText?: boolean;
  /** Non-secret hint derived solely from element resourceId/accessibilityId/label/role. */
  inputHint?: string;
}

export function normalizeMobileRoleName(role: string): string {
  return role.trim().toLowerCase();
}

function isEphemeralRefString(val: string | undefined): boolean {
  return typeof val === "string" && MOBILE_CUA_EPHEMERAL_REF_REGEX.test(val.trim());
}

function clampNorm(n: number): number {
  if (!Number.isFinite(n)) return 0.5;
  return Number(Math.max(0, Math.min(1, n)).toFixed(4));
}

export function computeMobileNodeCenterPointNorm(
  nodeBounds: MobileCuaRect | undefined,
  screenSize: MobileCuaScreenSize | undefined,
): MobileCuaFlowNormPoint | undefined {
  if (
    !nodeBounds ||
    !screenSize ||
    !Number.isFinite(screenSize.width) ||
    !Number.isFinite(screenSize.height) ||
    screenSize.width <= 0 ||
    screenSize.height <= 0
  ) {
    return undefined;
  }
  const centerX = nodeBounds.x + nodeBounds.width / 2;
  const centerY = nodeBounds.y + nodeBounds.height / 2;
  return {
    x: clampNorm(centerX / screenSize.width),
    y: clampNorm(centerY / screenSize.height),
  };
}

/**
 * Indexes a password-redacted mobile snapshot tree by `@mN` ref, recording each node's
 * `resourceId`, `accessibilityId`, `role`, `text`, `contentDesc`, ancestor `rolePath`,
 * normalized center `pointNorm`, and sibling disambiguation indices.
 */
export function indexMobileCuaSnapshotNodes(
  snapshot: MobileCuaSnapshotResult,
): MobileCuaSnapshotNodeIndex {
  const byRef = new Map<string, MobileCuaIndexedNodeMeta>();
  const resourceIdCounts = new Map<string, number>();
  const accessibilityIdCounts = new Map<string, number>();
  const roleTextCounts = new Map<string, number>();
  const rolePathCounts = new Map<string, number>();

  const walk = (nodes: readonly MobileCuaElementNode[], ancestors: string[]): void => {
    for (const node of nodes) {
      const normRole = normalizeMobileRoleName(node.role) || "view";
      const rolePath = [...ancestors, normRole].slice(-24);
      const rolePathKey = rolePath.join(">");
      const rolePathIndex = rolePathCounts.get(rolePathKey) ?? 0;
      rolePathCounts.set(rolePathKey, rolePathIndex + 1);

      const cleanResourceId =
        typeof node.resourceId === "string" && node.resourceId.trim().length > 0
          ? node.resourceId.trim()
          : undefined;
      let resourceIdIndex = 0;
      if (cleanResourceId) {
        const key = cleanResourceId.toLowerCase();
        resourceIdIndex = resourceIdCounts.get(key) ?? 0;
        resourceIdCounts.set(key, resourceIdIndex + 1);
      }

      const cleanAccessibilityId =
        typeof node.accessibilityId === "string" && node.accessibilityId.trim().length > 0
          ? node.accessibilityId.trim()
          : undefined;
      let accessibilityIdIndex = 0;
      if (cleanAccessibilityId) {
        const key = cleanAccessibilityId.toLowerCase();
        accessibilityIdIndex = accessibilityIdCounts.get(key) ?? 0;
        accessibilityIdCounts.set(key, accessibilityIdIndex + 1);
      }

      const isPassword = node.isPassword === true || PASSWORD_ROLE_RE.test(node.role);
      const cleanText =
        !isPassword && typeof node.text === "string" && node.text.trim().length > 0
          ? node.text.trim()
          : undefined;
      let roleTextIndex = 0;
      if (cleanText) {
        const key = `${normRole}::${cleanText.toLowerCase()}`;
        roleTextIndex = roleTextCounts.get(key) ?? 0;
        roleTextCounts.set(key, roleTextIndex + 1);
      }

      const cleanDesc =
        !isPassword && typeof node.contentDesc === "string" && node.contentDesc.trim().length > 0
          ? node.contentDesc.trim()
          : undefined;

      const pointNorm = computeMobileNodeCenterPointNorm(node.bounds, snapshot.screenSize);

      byRef.set(node.ref, {
        ref: node.ref,
        role: node.role,
        ...(cleanResourceId ? { resourceId: cleanResourceId } : {}),
        ...(cleanAccessibilityId ? { accessibilityId: cleanAccessibilityId } : {}),
        ...(cleanText ? { text: cleanText } : {}),
        ...(cleanDesc ? { contentDesc: cleanDesc } : {}),
        rolePath,
        ...(node.bounds ? { bounds: node.bounds } : {}),
        ...(pointNorm ? { pointNorm } : {}),
        isPassword,
        resourceIdIndex,
        accessibilityIdIndex,
        roleTextIndex,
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
    ...(snapshot.screenSize ? { screenSize: snapshot.screenSize } : {}),
    byRef,
  };
}

function deriveSafeMobileInputHint(nodeMeta: MobileCuaIndexedNodeMeta | undefined): string | undefined {
  if (!nodeMeta) return undefined;
  const rawCandidates: Array<string | undefined> = [
    nodeMeta.resourceId?.split(":id/").pop()?.split("/").pop(),
    nodeMeta.accessibilityId,
    nodeMeta.contentDesc,
    nodeMeta.text,
    nodeMeta.role,
  ];
  for (const raw of rawCandidates) {
    if (!raw || isEphemeralRefString(raw)) continue;
    const normalized = raw
      .trim()
      .toLowerCase()
      .replace(/[^a-z0-9_]+/g, "_")
      .replace(/^_+|_+$/g, "")
      .slice(0, 32);
    if (!normalized) continue;
    const candidate = /^[a-zA-Z_]/.test(normalized) ? normalized : `field_${normalized}`;
    if (MOBILE_CUA_FLOW_INPUT_KEY_REGEX.test(candidate)) {
      return candidate;
    }
  }
  return undefined;
}

/**
 * Bounded per-device snapshot node metadata & secret-free trajectory recorder.
 */
export class MobileCuaTrajectoryStore {
  private readonly snapshotIndexes = new Map<string, MobileCuaSnapshotNodeIndex[]>();
  private readonly trajectories = new Map<string, MobileCuaTrajectoryEntry[]>();

  public recordSnapshot(snapshot: MobileCuaSnapshotResult): void {
    const key = normalizeMobileCuaDeviceId(snapshot.deviceId);
    const idx = indexMobileCuaSnapshotNodes(snapshot);
    const list = this.snapshotIndexes.get(key) ?? [];
    list.push(idx);
    while (list.length > MAX_CACHED_MOBILE_SNAPSHOT_INDEXES_PER_DEVICE) {
      list.shift();
    }
    this.snapshotIndexes.set(key, list);
  }

  public lookupNodeMeta(
    deviceId: string,
    ref: string,
    snapshotId?: string,
  ): MobileCuaIndexedNodeMeta | undefined {
    const list = this.snapshotIndexes.get(normalizeMobileCuaDeviceId(deviceId));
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

  public recordAction(params: MobileCuaActionParams): void {
    if (!params.deviceId || !COMPILABLE_MOBILE_ACTION_OPS.has(params.action)) {
      return;
    }
    const op = params.action as MobileCuaTrajectoryEntry["op"];
    const nodeMeta = params.target
      ? this.lookupNodeMeta(params.deviceId, params.target, params.snapshotId)
      : undefined;

    // Never record actions targeting password fields
    if (nodeMeta?.isPassword) {
      return;
    }

    let pointNorm: MobileCuaFlowNormPoint | undefined = nodeMeta?.pointNorm;
    if (!pointNorm && params.point?.space === "screen_norm") {
      pointNorm = {
        x: clampNorm(params.point.x),
        y: clampNorm(params.point.y),
      };
    }

    let endPointNorm: MobileCuaFlowNormPoint | undefined;
    if (params.endPoint?.space === "screen_norm") {
      endPointNorm = {
        x: clampNorm(params.endPoint.x),
        y: clampNorm(params.endPoint.y),
      };
    }

    const isTextAction = op === "type_text";
    const inputHint = isTextAction ? deriveSafeMobileInputHint(nodeMeta) : undefined;

    const entry: MobileCuaTrajectoryEntry = {
      timestamp: Date.now(),
      op,
      ...(nodeMeta ? { nodeMeta: { ...nodeMeta, rolePath: [...nodeMeta.rolePath] } } : {}),
      ...(pointNorm ? { pointNorm } : {}),
      ...(endPointNorm ? { endPointNorm } : {}),
      ...(params.direction ? { direction: params.direction } : {}),
      ...(params.durationMs !== undefined ? { durationMs: params.durationMs } : {}),
      ...(params.key ? { key: params.key } : {}),
      ...(isTextAction ? { parameterizedText: true } : {}),
      ...(inputHint ? { inputHint } : {}),
    };

    const key = normalizeMobileCuaDeviceId(params.deviceId);
    const list = this.trajectories.get(key) ?? [];
    list.push(entry);
    while (list.length > MAX_MOBILE_CUA_TRAJECTORY_ENTRIES) {
      list.shift();
    }
    this.trajectories.set(key, list);
  }

  public getTrajectory(
    deviceId: string,
    maxEntries = MAX_MOBILE_CUA_TRAJECTORY_ENTRIES,
  ): MobileCuaTrajectoryEntry[] {
    const list = this.trajectories.get(normalizeMobileCuaDeviceId(deviceId)) ?? [];
    const cap = Math.max(1, Math.min(MAX_MOBILE_CUA_TRAJECTORY_ENTRIES, Math.trunc(maxEntries)));
    return list.slice(-cap);
  }

  public clearDevice(deviceId: string): void {
    const key = normalizeMobileCuaDeviceId(deviceId);
    this.snapshotIndexes.delete(key);
    this.trajectories.delete(key);
  }

  public clearAll(): void {
    this.snapshotIndexes.clear();
    this.trajectories.clear();
  }
}

/**
 * Builds ranked multi-candidate stable mobile locators from recorded node metadata and/or
 * normalized coordinates. Strictly rejects ephemeral `@mN` references.
 */
export function buildRankedStableMobileLocators(
  nodeMeta: MobileCuaIndexedNodeMeta | undefined,
  fallbackPointNorm?: MobileCuaFlowNormPoint,
): MobileCuaFlowLocator[] {
  const locators: MobileCuaFlowLocator[] = [];
  const seenKeys = new Set<string>();

  const pushUnique = (loc: MobileCuaFlowLocator): void => {
    if (locators.length >= 6) return;
    const key = JSON.stringify(loc);
    if (seenKeys.has(key)) return;
    seenKeys.add(key);
    locators.push(loc);
  };

  if (nodeMeta) {
    const safeResourceId =
      nodeMeta.resourceId && !isEphemeralRefString(nodeMeta.resourceId)
        ? nodeMeta.resourceId.trim()
        : undefined;
    const safeAccessibilityId =
      nodeMeta.accessibilityId && !isEphemeralRefString(nodeMeta.accessibilityId)
        ? nodeMeta.accessibilityId.trim()
        : undefined;
    const safeRole =
      nodeMeta.role && !isEphemeralRefString(nodeMeta.role) ? nodeMeta.role.trim() : undefined;
    const safeText =
      nodeMeta.text && !isEphemeralRefString(nodeMeta.text) ? nodeMeta.text.trim() : undefined;
    const safeDesc =
      nodeMeta.contentDesc && !isEphemeralRefString(nodeMeta.contentDesc)
        ? nodeMeta.contentDesc.trim()
        : undefined;
    const safeRolePath = nodeMeta.rolePath
      .map((s) => s.trim())
      .filter((s) => s.length > 0 && !isEphemeralRefString(s))
      .slice(0, 24);

    // 1. resource_id (highest stability on Android)
    if (safeResourceId) {
      pushUnique({
        strategy: "resource_id",
        resourceId: safeResourceId,
        ...(nodeMeta.resourceIdIndex > 0 ? { index: nodeMeta.resourceIdIndex } : {}),
      });
    }

    // 2. accessibility_id (highest stability on iOS)
    if (safeAccessibilityId) {
      pushUnique({
        strategy: "accessibility_id",
        accessibilityId: safeAccessibilityId,
        ...(nodeMeta.accessibilityIdIndex > 0 ? { index: nodeMeta.accessibilityIdIndex } : {}),
      });
    }

    // 3. role_text (exact semantic label)
    if (safeRole && safeText) {
      pushUnique({
        strategy: "role_text",
        role: safeRole,
        text: safeText,
        ...(nodeMeta.roleTextIndex > 0 ? { index: nodeMeta.roleTextIndex } : {}),
      });
    }

    // 4. role_text_contains (resilient to badge/count suffix drift)
    if (safeRole && safeText) {
      pushUnique({
        strategy: "role_text_contains",
        role: safeRole,
        textContains: safeText,
        ...(nodeMeta.roleTextIndex > 0 ? { index: nodeMeta.roleTextIndex } : {}),
      });
    }

    // 5. role_desc (contentDescription / accessibility label)
    if (safeRole && safeDesc) {
      pushUnique({
        strategy: "role_desc",
        role: safeRole,
        contentDescContains: safeDesc,
      });
    }

    // 6. path_roles (structural hierarchy fallback)
    if (safeRolePath.length > 0) {
      pushUnique({
        strategy: "path_roles",
        rolePath: safeRolePath,
        ...(nodeMeta.rolePathIndex > 0 ? { index: nodeMeta.rolePathIndex } : {}),
      });
    }
  }

  // 7. screen_norm_point (DPI-independent normalized coordinate fallback when slot remains)
  const pt = nodeMeta?.pointNorm ?? fallbackPointNorm;
  if (pt) {
    pushUnique({
      strategy: "screen_norm_point",
      pointNorm: {
        x: clampNorm(pt.x),
        y: clampNorm(pt.y),
      },
    });
  }

  return locators;
}

export interface CompileMobileCuaFlowContext {
  platform?: MobileCuaPlatform;
  foregroundApp?: string;
  trajectory: readonly MobileCuaTrajectoryEntry[];
}

function toMobileFlowPlatform(platform?: MobileCuaPlatform): MobileCuaFlowPlatform {
  if (platform === "android" || platform === "ios" || platform === "harmony") {
    return platform;
  }
  return "any";
}

/**
 * Compiles a bounded per-device Mobile CUA trajectory into a validated, secret-free,
 * parameterized `MobileCuaFlow` with ranked stable locators and zero `@mN` references.
 */
export function compileMobileCuaFlow(
  paramsInput: MobileCuaFlowCompileInput,
  ctx: CompileMobileCuaFlowContext,
): MobileCuaFlow {
  const params = MobileCuaFlowCompileParamsSchema.parse(paramsInput);
  const entries = ctx.trajectory.slice(-params.maxTrajectoryEntries);

  const declaredInputs: MobileCuaFlowInputField[] = (params.inputs ?? []).map((f) => ({ ...f }));
  const usedInputKeys = new Set<string>(declaredInputs.map((f) => f.key));
  const declaredQueue = [...declaredInputs];
  const boundDeclaredKeys = new Set<string>();

  const allocateInputKey = (hint?: string): string => {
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
    const nextDeclared = declaredQueue.find((f) => !boundDeclaredKeys.has(f.key));
    if (nextDeclared) {
      boundDeclaredKeys.add(nextDeclared.key);
      return nextDeclared.key;
    }
    const base = hint && MOBILE_CUA_FLOW_INPUT_KEY_REGEX.test(hint) ? hint : "input";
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

  const steps: MobileCuaFlowStep[] = [];

  for (const entry of entries) {
    if (steps.length >= 80) break;

    const locators = buildRankedStableMobileLocators(entry.nodeMeta, entry.pointNorm);

    if (entry.op === "tap" || entry.op === "double_tap" || entry.op === "long_press") {
      if (locators.length === 0) continue;
      steps.push({
        id: `step_${steps.length + 1}_${entry.op}`,
        op: entry.op,
        locators,
        ...(entry.durationMs !== undefined ? { durationMs: entry.durationMs } : {}),
        optional: false,
      });
      continue;
    }

    if (entry.op === "type_text") {
      const inputKey = allocateInputKey(entry.inputHint);
      steps.push({
        id: `step_${steps.length + 1}_type_text`,
        op: "type_text",
        ...(locators.length > 0 ? { locators } : {}),
        value: `{{inputs.${inputKey}}}`,
        optional: false,
      });
      continue;
    }

    if (entry.op === "press_key") {
      if (!entry.key) continue;
      steps.push({
        id: `step_${steps.length + 1}_press_key`,
        op: "press_key",
        key: entry.key,
        optional: false,
      });
      continue;
    }

    if (entry.op === "swipe") {
      if (!entry.direction && (locators.length === 0 || !entry.endPointNorm)) {
        continue;
      }
      steps.push({
        id: `step_${steps.length + 1}_swipe`,
        op: "swipe",
        ...(locators.length > 0 ? { locators } : {}),
        ...(entry.direction ? { direction: entry.direction } : {}),
        ...(entry.endPointNorm ? { endPointNorm: entry.endPointNorm } : {}),
        ...(entry.durationMs !== undefined ? { durationMs: entry.durationMs } : {}),
        optional: false,
      });
      continue;
    }

    if (entry.op === "back" || entry.op === "home") {
      steps.push({
        id: `step_${steps.length + 1}_${entry.op}`,
        op: entry.op,
        optional: false,
      });
    }
  }

  if (steps.length === 0) {
    throw new Error(
      `NO_TRAJECTORY_ACTIONS: No compilable mobile actions recorded for device "${params.deviceId}"`,
    );
  }

  const now = Date.now();
  const effectiveAppId = params.appId?.trim() || ctx.foregroundApp?.trim() || undefined;
  const title =
    params.title?.trim() ||
    (effectiveAppId ? `${params.slug} (${effectiveAppId.slice(0, 64)})` : params.slug);

  return MobileCuaFlowSchema.parse({
    slug: params.slug,
    version: 1,
    title,
    ...(params.description ? { description: params.description } : {}),
    platform: toMobileFlowPlatform(ctx.platform),
    ...(effectiveAppId ? { appId: effectiveAppId } : {}),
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
