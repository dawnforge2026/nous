export const OPEN_BROADCAST_MODAL_EVENT = "nous:open-broadcast-modal";

export type RaceModalMode = "same_bot" | "mixed";
export type BroadcastModalIntent = "race" | "collab_room";

export interface RaceForkSourcePrefill {
  sessionId: string;
  atTurn: number;
  title?: string | null;
  botId: string;
  projectId?: string | null;
  workstreamId?: string | null;
  hasGitWorkspace?: boolean;
  provider: string;
  model: string;
  effort?: string;
}

export interface OpenBroadcastModalOptions {
  intent?: BroadcastModalIntent;
  mode?: RaceModalMode;
  forkSource?: RaceForkSourcePrefill;
  projectId?: string | null;
  workstreamId?: string | null;
}

export function dispatchOpenBroadcastModal(opts?: OpenBroadcastModalOptions): void {
  if (typeof window === "undefined") return;
  window.dispatchEvent(
    new CustomEvent<OpenBroadcastModalOptions | undefined>(OPEN_BROADCAST_MODAL_EVENT, {
      detail: opts,
    }),
  );
}
