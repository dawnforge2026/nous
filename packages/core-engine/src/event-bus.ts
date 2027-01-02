import type { CanonicalTurnEvent, EphemeralDeltaEvent } from "@nous/protocol";

export interface LiveDeltaBroadcast {
  sessionId: string;
  rootSessionId?: string;
  runId: string;
  generation: number;
  delta: EphemeralDeltaEvent;
  timestamp: number;
}

export interface DurableEventBroadcast {
  seq: number;
  eventId: string;
  sessionId: string;
  runId?: string;
  turnIndex: number;
  generation: number;
  kind: string;
  payload: unknown;
  createdAt: number;
}

export type DeltaListener = (msg: LiveDeltaBroadcast) => void;
export type DurableListener = (msg: DurableEventBroadcast) => void;

/**
 * In-memory EventBus for hot streaming deltas & live step_usage (never persisted per-chunk to SQLite)
 * and post-commit durable event notifications.
 */
export class CoreEventBus {
  private readonly deltaListeners = new Set<DeltaListener>();
  private readonly durableListeners = new Set<DurableListener>();

  public onDelta(listener: DeltaListener): () => void {
    this.deltaListeners.add(listener);
    return () => {
      this.deltaListeners.delete(listener);
    };
  }

  public onDurable(listener: DurableListener): () => void {
    this.durableListeners.add(listener);
    return () => {
      this.durableListeners.delete(listener);
    };
  }

  public emitDelta(msg: LiveDeltaBroadcast): void {
    for (const fn of this.deltaListeners) {
      try {
        fn(msg);
      } catch {
        // Isolate subscriber errors so hot stream never breaks
      }
    }
  }

  public emitDurable(msg: DurableEventBroadcast): void {
    for (const fn of this.durableListeners) {
      try {
        fn(msg);
      } catch {
        // Isolate subscriber errors
      }
    }
  }

  public static isEphemeralDelta(event: CanonicalTurnEvent): event is EphemeralDeltaEvent {
    return (
      event.type === "text_delta" ||
      event.type === "thinking_delta" ||
      event.type === "step_usage" ||
      event.type === "native_meta" ||
      (event.type === "acp_extension" && event.ephemeral === true)
    );
  }
}
