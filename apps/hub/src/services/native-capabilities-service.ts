import type { SessionRecord } from "@nous/core-engine";
import type {
  NativeMetaEvent,
  ProviderExtraConfigOption,
  ProviderNativeCapabilitiesSnapshot,
} from "@nous/protocol";
import type { HubContext } from "../context.js";

function providerCacheKey(nodeId: string, provider: string): string {
  return `${nodeId.trim()}\0${provider.trim()}`;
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
    availableCommands,
    availableModes,
    currentModeId,
    extraConfigOptions,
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
    const pKey = providerCacheKey(params.nodeId, params.snapshot.provider);
    const mergedProvider = mergeSnapshots(this.providerSnapshots.get(pKey), params.snapshot);
    this.providerSnapshots.set(pKey, mergedProvider);

    const resolvedSessionId =
      params.sessionId?.trim() ||
      this.resolveSessionIdByNativeRef(params.nodeId, params.nativeSessionRef);

    let effectiveSnapshot = mergedProvider;
    if (resolvedSessionId) {
      const mergedSession = mergeSnapshots(
        this.sessionSnapshots.get(resolvedSessionId) ?? mergedProvider,
        params.snapshot,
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
        ...(evt.supportsCompact !== undefined ? { supportsCompact: evt.supportsCompact } : {}),
        ...(evt.goalState !== undefined ? { goalState: evt.goalState } : {}),
        updatedAt: evt.updatedAt,
      },
    });
  }

  public getSessionSnapshot(sess: SessionRecord): ProviderNativeCapabilitiesSnapshot {
    const provSnap = this.providerSnapshots.get(providerCacheKey(sess.nodeId, sess.provider));
    const sessSnap = this.sessionSnapshots.get(sess.id);

    const merged = mergeSnapshots(provSnap, {
      provider: sess.provider,
      ...(sessSnap ? sessSnap : {}),
      updatedAt: Math.max(provSnap?.updatedAt ?? 0, sessSnap?.updatedAt ?? 0, sess.updatedAt),
    });

    // Reflect persisted session mode & extraConfigOptions overrides
    const persistedMode = sess.currentModeId ?? merged.currentModeId ?? null;
    const persistedExtra = sess.extraConfigOptions ?? {};
    const extraConfigOptions: ProviderExtraConfigOption[] = merged.extraConfigOptions.map((opt) => {
      if (Object.prototype.hasOwnProperty.call(persistedExtra, opt.id)) {
        return { ...opt, currentValue: persistedExtra[opt.id]! };
      }
      return opt;
    });

    return {
      ...merged,
      currentModeId: persistedMode,
      extraConfigOptions,
    };
  }
}
