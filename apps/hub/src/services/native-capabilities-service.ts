import type { SessionRecord } from "@nous/core-engine";
import {
  getBuiltinProviderNativeCapabilitiesFallback,
  type NativeMetaEvent,
  type ProviderExtraConfigOption,
  type ProviderNativeCapabilitiesSnapshot,
} from "@nous/protocol";
import type { HubContext } from "../context.js";

function normalizeNativeProviderId(provider: string): string {
  const trimmed = provider.trim();
  return trimmed === "claude-code-acp" ? "claude-acp" : trimmed;
}

function providerCacheKey(nodeId: string, provider: string): string {
  return `${nodeId.trim()}\0${normalizeNativeProviderId(provider)}`;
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
  const supportsSteer =
    incoming.supportsSteer !== undefined ? incoming.supportsSteer : base?.supportsSteer;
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
    ...(supportsSteer !== undefined ? { supportsSteer } : {}),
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
    const resolvedSessionId =
      params.sessionId?.trim() ||
      this.resolveSessionIdByNativeRef(params.nodeId, params.nativeSessionRef);
    const normalizedIncomingProvider = normalizeNativeProviderId(params.snapshot.provider);
    const pKey = providerCacheKey(params.nodeId, normalizedIncomingProvider);

    // Defensive guard: never promote a fallback snapshot to live or poison node-wide providerSnapshots.
    if (params.snapshot.source === "fallback") {
      const existingSess = resolvedSessionId
        ? this.sessionSnapshots.get(resolvedSessionId)
        : undefined;
      const base =
        existingSess &&
        normalizeNativeProviderId(existingSess.provider) === normalizedIncomingProvider
          ? existingSess
          : undefined;
      const fallbackSnap = mergeSnapshots(base, {
        ...params.snapshot,
        provider: normalizedIncomingProvider,
        source: "fallback",
      });
      if (resolvedSessionId) {
        this.sessionSnapshots.set(resolvedSessionId, fallbackSnap);
      }
      this.ctx.broadcastUi({
        scope: "durable",
        event: {
          kind: "session_native_meta",
          ...(resolvedSessionId ? { sessionId: resolvedSessionId } : {}),
          payload: {
            nodeId: params.nodeId,
            ...(resolvedSessionId ? { sessionId: resolvedSessionId } : {}),
            provider: fallbackSnap.provider,
            snapshot: fallbackSnap,
          },
          createdAt: fallbackSnap.updatedAt,
        },
      });
      return fallbackSnap;
    }

    const liveIncoming = {
      ...params.snapshot,
      provider: normalizedIncomingProvider,
      source: "live" as const,
    };
    const mergedProvider = mergeSnapshots(this.providerSnapshots.get(pKey), liveIncoming);
    this.providerSnapshots.set(pKey, mergedProvider);

    let effectiveSnapshot = mergedProvider;
    if (resolvedSessionId) {
      const existingSess = this.sessionSnapshots.get(resolvedSessionId);
      const sessBase =
        existingSess &&
        normalizeNativeProviderId(existingSess.provider) === normalizedIncomingProvider &&
        existingSess.source === "live"
          ? existingSess
          : mergedProvider;
      const mergedSession = mergeSnapshots(sessBase, liveIncoming);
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

  /**
   * Records a session-scoped mode / configOption update without mutating node-wide
   * `providerSnapshots`. Cold (`fallback`) sessions remain `source: "fallback"` and never
   * poison sibling sessions on the same node.
   */
  public recordSessionLocalUpdate(params: {
    session: SessionRecord;
    appliedLive?: boolean;
    snapshot?: Partial<ProviderNativeCapabilitiesSnapshot>;
    updatedAt?: number;
  }): ProviderNativeCapabilitiesSnapshot {
    const now = params.updatedAt ?? Date.now();
    const sess = params.session;
    const pKey = providerCacheKey(sess.nodeId, sess.provider);
    const existingProv = this.providerSnapshots.get(pKey);
    const baseline = this.getSessionSnapshot(sess);
    const incomingIsLive = params.appliedLive === true && params.snapshot?.source === "live";
    const effectiveSource: "live" | "fallback" =
      existingProv?.source === "live" || baseline.source === "live" || incomingIsLive
        ? "live"
        : "fallback";

    const merged = mergeSnapshots(baseline, {
      ...(params.snapshot ?? {}),
      provider: sess.provider,
      source: effectiveSource,
      updatedAt: now,
    });
    const persistedMode = sess.currentModeId ?? merged.currentModeId ?? null;
    const persistedExtra = sess.extraConfigOptions ?? {};
    const extraConfigOptions: ProviderExtraConfigOption[] = merged.extraConfigOptions.map((opt) =>
      Object.prototype.hasOwnProperty.call(persistedExtra, opt.id)
        ? { ...opt, currentValue: persistedExtra[opt.id]! }
        : opt,
    );
    const nextSessionSnap: ProviderNativeCapabilitiesSnapshot = {
      ...merged,
      source: effectiveSource,
      currentModeId: persistedMode,
      extraConfigOptions,
    };

    this.sessionSnapshots.set(sess.id, nextSessionSnap);

    this.ctx.broadcastUi({
      scope: "durable",
      event: {
        kind: "session_native_meta",
        sessionId: sess.id,
        payload: {
          nodeId: sess.nodeId,
          sessionId: sess.id,
          provider: nextSessionSnap.provider,
          snapshot: nextSessionSnap,
        },
        createdAt: nextSessionSnap.updatedAt,
      },
    });

    return nextSessionSnap;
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
        ...(evt.supportsSteer !== undefined ? { supportsSteer: evt.supportsSteer } : {}),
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
    const normalizedSessProv = normalizeNativeProviderId(sess.provider);
    const provSnap = this.providerSnapshots.get(providerCacheKey(sess.nodeId, normalizedSessProv));
    const rawSessSnap = this.sessionSnapshots.get(sess.id);
    const sessSnap =
      rawSessSnap && normalizeNativeProviderId(rawSessSnap.provider) === normalizedSessProv
        ? rawSessSnap
        : undefined;
    const hasLiveProv = provSnap?.source === "live";
    const hasLiveSess = sessSnap?.source === "live";
    const hasLive = Boolean(hasLiveProv || hasLiveSess);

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
      // Only overlay session-scoped snapshot when it is itself live so stale fallback
      // snapshots never shadow a fresher live provider snapshot.
      const merged = hasLiveSess
        ? mergeSnapshots(provSnap, {
            ...sessSnap,
            provider: sess.provider,
            source: "live",
            updatedAt: Math.max(provSnap?.updatedAt ?? 0, sessSnap.updatedAt, sess.updatedAt),
          })
        : {
            ...provSnap!,
            provider: sess.provider,
            source: "live" as const,
            updatedAt: Math.max(provSnap!.updatedAt, sess.updatedAt),
          };
      return applySessionOverrides({ ...merged, source: "live" });
    }

    if (sessSnap) {
      return applySessionOverrides({ ...sessSnap, source: "fallback" });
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
