import type { SessionRecord } from "@nous/core-engine";
import {
  getBuiltinProviderNativeCapabilitiesFallback,
  type NativeMetaEvent,
  type ProviderExtraConfigOption,
  type ProviderNativeCapabilitiesSnapshot,
} from "@nous/protocol";
import type { HubContext } from "../context.js";

function providerCacheKey(nodeId: string, provider: string): string {
  return `${nodeId.trim()}\0${provider.trim()}`;
}

function mergeCapabilityModels(
  baseModels: ProviderNativeCapabilitiesSnapshot["availableModels"],
  incomingModels: ProviderNativeCapabilitiesSnapshot["availableModels"],
): ProviderNativeCapabilitiesSnapshot["availableModels"] {
  if (!incomingModels || incomingModels.length === 0) return baseModels;
  if (!baseModels || baseModels.length === 0) return incomingModels;
  const baseById = new Map(baseModels.map((m) => [m.id, m]));
  return incomingModels.map((m) => {
    const prev = baseById.get(m.id);
    if (!prev) return m;
    return {
      ...prev,
      ...m,
      ...(m.contextWindowTokens !== undefined
        ? { contextWindowTokens: m.contextWindowTokens }
        : prev.contextWindowTokens !== undefined
          ? { contextWindowTokens: prev.contextWindowTokens }
          : {}),
      ...(m.supportedEfforts !== undefined
        ? { supportedEfforts: m.supportedEfforts }
        : prev.supportedEfforts !== undefined
          ? { supportedEfforts: prev.supportedEfforts }
          : {}),
      ...(m.supportsEffort !== undefined
        ? { supportsEffort: m.supportsEffort }
        : prev.supportsEffort !== undefined
          ? { supportsEffort: prev.supportsEffort }
          : {}),
    };
  });
}

function mergeSnapshots(
  base: ProviderNativeCapabilitiesSnapshot | undefined,
  incoming: Partial<ProviderNativeCapabilitiesSnapshot> & {
    provider: string;
    updatedAt: number;
  },
): ProviderNativeCapabilitiesSnapshot {
  const availableCommands =
    incoming.availableCommands !== undefined &&
    (incoming.availableCommands.length > 0 || !base?.availableCommands.length)
      ? incoming.availableCommands
      : (base?.availableCommands ?? []);
  const availableModes =
    incoming.availableModes !== undefined &&
    (incoming.availableModes.length > 0 || !base?.availableModes.length)
      ? incoming.availableModes
      : (base?.availableModes ?? []);
  const extraConfigOptions =
    incoming.extraConfigOptions !== undefined &&
    (incoming.extraConfigOptions.length > 0 || !base?.extraConfigOptions.length)
      ? incoming.extraConfigOptions
      : (base?.extraConfigOptions ?? []);
  const availableModels = mergeCapabilityModels(base?.availableModels, incoming.availableModels);
  const supportsEffort =
    incoming.supportsEffort !== undefined
      ? incoming.supportsEffort
      : incoming.availableEfforts !== undefined && incoming.availableEfforts.length > 0
        ? true
        : base?.supportsEffort;
  const availableEfforts =
    supportsEffort === false
      ? undefined
      : incoming.availableEfforts !== undefined && incoming.availableEfforts.length > 0
        ? incoming.availableEfforts
        : base?.availableEfforts;
  const currentModeId =
    incoming.currentModeId !== undefined ? incoming.currentModeId : (base?.currentModeId ?? null);
  const supportsCompact =
    incoming.supportsCompact !== undefined
      ? incoming.supportsCompact ||
        availableCommands.some(
          (c) => c.name.toLowerCase() === "compact" || c.semanticTags.includes("compact"),
        )
      : availableCommands.some(
          (c) => c.name.toLowerCase() === "compact" || c.semanticTags.includes("compact"),
        ) || Boolean(base?.supportsCompact);
  const goalState =
    incoming.goalState !== undefined ? incoming.goalState : (base?.goalState ?? undefined);

  return {
    provider: incoming.provider,
    source: incoming.source ?? base?.source ?? "live",
    availableCommands,
    availableModes,
    currentModeId,
    extraConfigOptions,
    ...(availableModels && availableModels.length > 0 ? { availableModels } : {}),
    ...(availableEfforts && availableEfforts.length > 0 ? { availableEfforts } : {}),
    ...(supportsEffort !== undefined ? { supportsEffort } : {}),
    supportsCompact,
    ...(goalState !== undefined ? { goalState } : {}),
    updatedAt: incoming.updatedAt,
  };
}

/**
 * In-memory Hub cache & UI broadcaster for provider-native ACP capabilities
 * (`availableCommands`, `availableModes`, `currentModeId`, `extraConfigOptions`, `goalState`),
 * keyed both by `(nodeId, provider)` and by `sessionId`.
 */
export class HubNativeCapabilitiesService {
  private readonly providerSnapshots = new Map<string, ProviderNativeCapabilitiesSnapshot>();
  private readonly sessionSnapshots = new Map<string, ProviderNativeCapabilitiesSnapshot>();

  constructor(private readonly ctx: HubContext) {}

  private resolveSessionIdByNativeRef(nodeId: string, nativeSessionRef?: string): string | undefined {
    const cleanRef = nativeSessionRef?.trim();
    if (!cleanRef) return undefined;
    try {
      const row = this.ctx.coreDb.db
        .prepare(
          `SELECT id FROM sessions
           WHERE node_id = ? AND native_session_ref = ?
           ORDER BY updated_at DESC LIMIT 1`,
        )
        .get(nodeId, cleanRef) as { id?: string } | undefined;
      return typeof row?.id === "string" && row.id ? row.id : undefined;
    } catch {
      return undefined;
    }
  }

  public recordSnapshot(params: {
    nodeId: string;
    sessionId?: string;
    nativeSessionRef?: string;
    snapshot: Partial<ProviderNativeCapabilitiesSnapshot> & {
      provider: string;
      updatedAt: number;
    };
  }): ProviderNativeCapabilitiesSnapshot {
    const liveIncoming = { ...params.snapshot, source: "live" as const };
    const pKey = providerCacheKey(params.nodeId, liveIncoming.provider);
    const mergedProvider = mergeSnapshots(this.providerSnapshots.get(pKey), liveIncoming);
    this.providerSnapshots.set(pKey, mergedProvider);

    const resolvedSessionId =
      params.sessionId?.trim() ||
      this.resolveSessionIdByNativeRef(params.nodeId, params.nativeSessionRef);

    let effectiveSnapshot = mergedProvider;
    if (resolvedSessionId) {
      const mergedSession = mergeSnapshots(
        this.sessionSnapshots.get(resolvedSessionId) ?? mergedProvider,
        liveIncoming,
      );
      this.sessionSnapshots.set(resolvedSessionId, mergedSession);
      effectiveSnapshot = mergedSession;
    }

    this.ctx.broadcastUi({
      scope: "durable",
      event: {
        kind: "session_native_meta",
        ...(resolvedSessionId ? { sessionId: resolvedSessionId } : {}),
        payload: {
          nodeId: params.nodeId,
          ...(resolvedSessionId ? { sessionId: resolvedSessionId } : {}),
          provider: effectiveSnapshot.provider,
          snapshot: effectiveSnapshot,
        },
        createdAt: effectiveSnapshot.updatedAt,
      },
    });

    return effectiveSnapshot;
  }

  public recordFromTurnEvent(
    sess: SessionRecord,
    evt: NativeMetaEvent,
  ): ProviderNativeCapabilitiesSnapshot {
    return this.recordSnapshot({
      nodeId: sess.nodeId,
      sessionId: sess.id,
      nativeSessionRef: evt.nativeSessionRef ?? sess.nativeSessionRef ?? undefined,
      snapshot: {
        provider: evt.provider || sess.provider,
        ...(evt.availableCommands !== undefined ? { availableCommands: evt.availableCommands } : {}),
        ...(evt.availableModes !== undefined ? { availableModes: evt.availableModes } : {}),
        ...(evt.currentModeId !== undefined ? { currentModeId: evt.currentModeId } : {}),
        ...(evt.extraConfigOptions !== undefined
          ? { extraConfigOptions: evt.extraConfigOptions }
          : {}),
        ...(evt.availableModels !== undefined ? { availableModels: evt.availableModels } : {}),
        ...(evt.availableEfforts !== undefined ? { availableEfforts: evt.availableEfforts } : {}),
        ...(evt.supportsEffort !== undefined ? { supportsEffort: evt.supportsEffort } : {}),
        ...(evt.supportsCompact !== undefined ? { supportsCompact: evt.supportsCompact } : {}),
        ...(evt.goalState !== undefined ? { goalState: evt.goalState } : {}),
        updatedAt: evt.updatedAt,
      },
    });
  }

  public clearSessionSnapshot(sessionId: string): void {
    this.sessionSnapshots.delete(sessionId);
  }

  public listLiveProviderSnapshots(): Array<{
    nodeId: string;
    provider: string;
    snapshot: ProviderNativeCapabilitiesSnapshot;
  }> {
    const out: Array<{
      nodeId: string;
      provider: string;
      snapshot: ProviderNativeCapabilitiesSnapshot;
    }> = [];
    for (const [key, snapshot] of this.providerSnapshots.entries()) {
      const sepIdx = key.indexOf("\0");
      if (sepIdx <= 0) continue;
      out.push({
        nodeId: key.slice(0, sepIdx),
        provider: key.slice(sepIdx + 1),
        snapshot,
      });
    }
    return out;
  }

  public getSessionSnapshot(sess: SessionRecord): ProviderNativeCapabilitiesSnapshot {
    const provSnap = this.providerSnapshots.get(providerCacheKey(sess.nodeId, sess.provider));
    const rawSessSnap = this.sessionSnapshots.get(sess.id);
    const sessSnap = rawSessSnap?.provider === sess.provider ? rawSessSnap : undefined;
    const hasLive = Boolean(provSnap || sessSnap);

    const applySessionOverrides = (
      snap: ProviderNativeCapabilitiesSnapshot,
    ): ProviderNativeCapabilitiesSnapshot => {
      const persistedMode = sess.currentModeId ?? snap.currentModeId ?? null;
      const persistedExtra = sess.extraConfigOptions ?? {};
      const extraConfigOptions: ProviderExtraConfigOption[] = snap.extraConfigOptions.map((opt) => {
        if (Object.prototype.hasOwnProperty.call(persistedExtra, opt.id)) {
          return { ...opt, currentValue: persistedExtra[opt.id]! };
        }
        return opt;
      });
      return {
        ...snap,
        currentModeId: persistedMode,
        extraConfigOptions,
      };
    };

    if (hasLive) {
      const merged = mergeSnapshots(provSnap, {
        provider: sess.provider,
        source: "live",
        ...(sessSnap ? sessSnap : {}),
        updatedAt: Math.max(provSnap?.updatedAt ?? 0, sessSnap?.updatedAt ?? 0, sess.updatedAt),
      });
      return applySessionOverrides({ ...merged, source: "live" });
    }

    const fallback = getBuiltinProviderNativeCapabilitiesFallback(sess.provider, sess.updatedAt);
    if (fallback) {
      return applySessionOverrides(fallback);
    }

    return applySessionOverrides({
      provider: sess.provider,
      source: "fallback",
      availableCommands: [],
      availableModes: [],
      currentModeId: null,
      extraConfigOptions: [],
      supportsCompact: false,
      updatedAt: sess.updatedAt,
    });
  }
}
