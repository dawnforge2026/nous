import { useCallback, useEffect, useState } from "react";
import {
  fetchCollabRoomDetail,
  fetchCollabRooms,
  type CollabMemberRecord,
  type CollabRoomDetail,
  type CollabRoomEvent,
  type CollabRoomKind,
  type CollabRoomStatus,
  type CollabRoomSummary,
  type CollabRoomUsageTotals,
} from "./collab-room-api.js";

export const COLLAB_ROOM_WS_EVENT = "nous:collab-room-event";
export const OPEN_COLLAB_ROOM_EVENT = "nous:open-collab-room";

export interface CollabRoomWsEventDetail {
  roomId: string;
  event: CollabRoomEvent;
  sessionId?: string | null;
}

export function dispatchCollabRoomWsEvent(detail: CollabRoomWsEventDetail): void {
  if (typeof window === "undefined") return;
  window.dispatchEvent(
    new CustomEvent<CollabRoomWsEventDetail>(COLLAB_ROOM_WS_EVENT, { detail }),
  );
}

export function dispatchOpenCollabRoom(roomId: string): void {
  if (typeof window === "undefined" || !roomId.trim()) return;
  window.dispatchEvent(
    new CustomEvent<{ roomId: string }>(OPEN_COLLAB_ROOM_EVENT, {
      detail: { roomId: roomId.trim() },
    }),
  );
}

export function computeUsageTotalsFromMembers(
  members: readonly CollabMemberRecord[],
): CollabRoomUsageTotals {
  let inputTokens = 0;
  let cachedTokens = 0;
  let outputTokens = 0;
  let costUsd = 0;
  for (const m of members) {
    if (!m.usage) continue;
    inputTokens += m.usage.inputTokens ?? 0;
    cachedTokens += m.usage.cachedTokens ?? 0;
    outputTokens += m.usage.outputTokens ?? 0;
    costUsd += m.usage.costUsd ?? 0;
  }
  return { inputTokens, cachedTokens, outputTokens, costUsd };
}

/**
 * Pure reducer that applies a live `CollabRoomEvent` to a loaded `CollabRoomDetail` snapshot.
 * Strictly idempotent for duplicate `seq` posts and out-of-order `member_upsert` frames.
 */
export function reduceCollabRoomDetail(
  prev: CollabRoomDetail | null,
  event: CollabRoomEvent,
): CollabRoomDetail | null {
  if (!prev) return prev;
  const roomId = prev.room.id;

  switch (event.type) {
    case "room_state": {
      if (event.room.id !== roomId) return prev;
      const nextMembers = event.members ? [...event.members] : prev.members;
      return {
        ...prev,
        room: event.room,
        members: nextMembers,
        tasks: event.room.goal.tasks ?? prev.tasks,
        usageTotals: event.members
          ? computeUsageTotalsFromMembers(nextMembers)
          : prev.usageTotals,
      };
    }

    case "member_upsert": {
      if (event.member.roomId !== roomId) return prev;
      const idx = prev.members.findIndex((m) => m.memberId === event.member.memberId);
      const nextMembers =
        idx >= 0
          ? prev.members.map((m, i) => (i === idx ? event.member : m))
          : [...prev.members, event.member];
      return {
        ...prev,
        members: nextMembers,
        usageTotals: computeUsageTotalsFromMembers(nextMembers),
      };
    }

    case "member_removed": {
      if (event.roomId !== roomId) return prev;
      const nextMembers = prev.members.filter((m) => m.memberId !== event.memberId);
      return {
        ...prev,
        members: nextMembers,
        usageTotals: computeUsageTotalsFromMembers(nextMembers),
      };
    }

    case "board_post": {
      if (event.post.roomId !== roomId) return prev;
      const existsIdx = prev.posts.findIndex((p) => p.seq === event.post.seq);
      const nextPosts =
        existsIdx >= 0
          ? prev.posts.map((p, i) => (i === existsIdx ? event.post : p))
          : [...prev.posts, event.post].sort((a, b) => a.seq - b.seq);
      const nextSeq = Math.max(prev.room.nextSeq, event.post.seq + 1);
      return {
        ...prev,
        room: {
          ...prev.room,
          nextSeq,
          updatedAt: Math.max(prev.room.updatedAt, event.post.createdAt),
        },
        posts: nextPosts,
      };
    }

    case "council_revealed": {
      if (event.roomId !== roomId) return prev;
      const revealedSet = new Set(event.revealedSeqs);
      const nextPosts = prev.posts.map((p) =>
        revealedSet.has(p.seq) ||
        (event.blindRoundId && p.blindRoundId === event.blindRoundId)
          ? { ...p, revealed: true }
          : p,
      );
      return {
        ...prev,
        room: {
          ...prev.room,
          councilStage: event.councilStage,
          updatedAt: Math.max(prev.room.updatedAt, event.timestamp ?? Date.now()),
        },
        posts: nextPosts,
      };
    }

    case "goal_updated": {
      if (event.roomId !== roomId) return prev;
      return {
        ...prev,
        room: {
          ...prev.room,
          goal: event.goal,
          updatedAt: Math.max(prev.room.updatedAt, event.timestamp ?? Date.now()),
        },
        tasks: event.goal.tasks ?? prev.tasks,
      };
    }

    case "task_updated": {
      if (event.roomId !== roomId) return prev;
      const exists = prev.tasks.some((t) => t.taskId === event.task.taskId);
      const nextTasks = exists
        ? prev.tasks.map((t) => (t.taskId === event.task.taskId ? event.task : t))
        : [...prev.tasks, event.task];
      return {
        ...prev,
        room: {
          ...prev.room,
          goal: {
            ...prev.room.goal,
            tasks: nextTasks,
            revision: Math.max(prev.room.goal.revision, event.revision),
          },
          updatedAt: Math.max(prev.room.updatedAt, event.timestamp ?? Date.now()),
        },
        tasks: nextTasks,
      };
    }

    case "room_closed": {
      if (event.roomId !== roomId) return prev;
      return {
        ...prev,
        room: {
          ...prev.room,
          status: event.status,
          updatedAt: Math.max(prev.room.updatedAt, event.timestamp ?? Date.now()),
        },
      };
    }

    case "stall_nudge":
      return prev;
  }
}

/**
 * Pure reducer that keeps the sidebar `CollabRoomSummary[]` list live-updated
 * from incoming `/ws/ui` `collab_room_event` frames.
 */
export function reduceCollabRoomList(
  prev: readonly CollabRoomSummary[],
  roomId: string,
  event: CollabRoomEvent,
  opts?: { includeArchived?: boolean },
): CollabRoomSummary[] {
  const includeArchived = Boolean(opts?.includeArchived);
  const existingIdx = prev.findIndex((r) => r.id === roomId);

  if (event.type === "room_state") {
    const r = event.room;
    if (!includeArchived && r.status === "archived") {
      return existingIdx >= 0 ? prev.filter((item) => item.id !== roomId) : [...prev];
    }
    const existing = existingIdx >= 0 ? prev[existingIdx]! : null;
    const nextItem: CollabRoomSummary = {
      ...r,
      memberCount: event.members
        ? event.members.filter((m) => m.state !== "killed").length
        : (existing?.memberCount ?? 0),
      postCount: existing?.postCount ?? Math.max(0, r.nextSeq - 1),
      openTaskCount: (r.goal.tasks ?? []).filter(
        (t) => t.status === "todo" || t.status === "running",
      ).length,
    };
    const next =
      existingIdx >= 0
        ? prev.map((item, i) => (i === existingIdx ? nextItem : item))
        : [nextItem, ...prev];
    return [...next].sort((a, b) => b.updatedAt - a.updatedAt);
  }

  if (existingIdx < 0) return [...prev];
  const current = prev[existingIdx]!;

  if (event.type === "room_closed") {
    if (!includeArchived && event.status === "archived") {
      return prev.filter((item) => item.id !== roomId);
    }
    return prev.map((item, i) =>
      i === existingIdx
        ? { ...item, status: event.status, updatedAt: event.timestamp ?? Date.now() }
        : item,
    );
  }

  if (event.type === "board_post") {
    const updated: CollabRoomSummary = {
      ...current,
      nextSeq: Math.max(current.nextSeq, event.post.seq + 1),
      postCount: Math.max(current.postCount + 1, event.post.seq),
      updatedAt: Math.max(current.updatedAt, event.post.createdAt),
    };
    return prev
      .map((item, i) => (i === existingIdx ? updated : item))
      .sort((a, b) => b.updatedAt - a.updatedAt);
  }

  if (event.type === "goal_updated") {
    const openTaskCount = (event.goal.tasks ?? []).filter(
      (t) => t.status === "todo" || t.status === "running",
    ).length;
    return prev.map((item, i) =>
      i === existingIdx
        ? {
            ...item,
            goal: event.goal,
            openTaskCount,
            updatedAt: Math.max(item.updatedAt, event.timestamp ?? Date.now()),
          }
        : item,
    );
  }

  if (event.type === "task_updated") {
    const prevTasks = current.goal.tasks ?? [];
    const exists = prevTasks.some((t) => t.taskId === event.task.taskId);
    const nextTasks = exists
      ? prevTasks.map((t) => (t.taskId === event.task.taskId ? event.task : t))
      : [...prevTasks, event.task];
    const openTaskCount = nextTasks.filter(
      (t) => t.status === "todo" || t.status === "running",
    ).length;
    return prev.map((item, i) =>
      i === existingIdx
        ? {
            ...item,
            goal: { ...item.goal, tasks: nextTasks, revision: Math.max(item.goal.revision, event.revision) },
            openTaskCount,
            updatedAt: Math.max(item.updatedAt, event.timestamp ?? Date.now()),
          }
        : item,
    );
  }

  return [...prev];
}

export function formatCollabKindLabel(kind: CollabRoomKind): string {
  switch (kind) {
    case "swarm":
      return "Swarm";
    case "council":
      return "Council";
    case "group":
    default:
      return "Group";
  }
}

export function formatCollabFloorLabel(policy: CollabRoomSummary["floorPolicy"]): string {
  switch (policy) {
    case "council":
      return "Council";
    case "open":
      return "Open";
    case "directed":
    default:
      return "Directed";
  }
}

/**
 * Live-synced hook for listing active CollabRooms in Sidebar / Navigation.
 */
export function useCollabRoomsList(
  hubUrl: string,
  opts?: {
    status?: CollabRoomStatus | "all";
    includeArchived?: boolean;
    limit?: number;
  },
): {
  rooms: CollabRoomSummary[];
  loading: boolean;
  refresh: () => Promise<void>;
} {
  const [rooms, setRooms] = useState<CollabRoomSummary[]>([]);
  const [loading, setLoading] = useState(false);
  const statusFilter = opts?.status;
  const includeArchived = Boolean(opts?.includeArchived || statusFilter === "all");
  const limit = opts?.limit ?? 50;

  const refresh = useCallback(async () => {
    if (!hubUrl) return;
    setLoading(true);
    try {
      const list = await fetchCollabRooms(hubUrl, {
        status: statusFilter ?? "all",
        limit,
      });
      setRooms(
        includeArchived ? list : list.filter((r) => r.status !== "archived"),
      );
    } catch {
      // Graceful fallback on older Hub without /api/v1/rooms
    } finally {
      setLoading(false);
    }
  }, [hubUrl, statusFilter, includeArchived, limit]);

  useEffect(() => {
    if (!hubUrl) return;
    const ctrl = new AbortController();
    void fetchCollabRooms(hubUrl, { status: statusFilter ?? "all", limit }, ctrl.signal)
      .then((list) => {
        if (ctrl.signal.aborted) return;
        setRooms(includeArchived ? list : list.filter((r) => r.status !== "archived"));
      })
      .catch(() => undefined);
    return () => ctrl.abort();
  }, [hubUrl, statusFilter, includeArchived, limit]);

  useEffect(() => {
    if (typeof window === "undefined") return undefined;
    const onWs = (evt: Event) => {
      const detail = (evt as CustomEvent<CollabRoomWsEventDetail>).detail;
      if (!detail?.roomId || !detail?.event) return;
      setRooms((prev) => {
        const next = reduceCollabRoomList(prev, detail.roomId, detail.event, {
          includeArchived,
        });
        return next;
      });
      if (detail.event.type === "member_upsert" || detail.event.type === "member_removed") {
        void refresh();
      }
    };
    window.addEventListener(COLLAB_ROOM_WS_EVENT, onWs);
    return () => window.removeEventListener(COLLAB_ROOM_WS_EVENT, onWs);
  }, [includeArchived, refresh]);

  return { rooms, loading, refresh };
}

/**
 * Live-synced hook for CollabRooms attached to a 1v1 parent session (e.g. projected `/swarm` rooms).
 */
export function useParentSessionCollabRooms(
  hubUrl: string,
  parentSessionId: string | null | undefined,
): {
  rooms: CollabRoomSummary[];
  refresh: () => Promise<void>;
} {
  const [rooms, setRooms] = useState<CollabRoomSummary[]>([]);

  const refresh = useCallback(async () => {
    if (!hubUrl || !parentSessionId) {
      setRooms([]);
      return;
    }
    try {
      const list = await fetchCollabRooms(hubUrl, {
        parentSessionId,
        status: "all",
        limit: 10,
      });
      setRooms(list.filter((r) => r.status !== "archived"));
    } catch {
      // ignore older Hub
    }
  }, [hubUrl, parentSessionId]);

  useEffect(() => {
    if (!hubUrl || !parentSessionId) {
      setRooms([]);
      return;
    }
    const ctrl = new AbortController();
    void fetchCollabRooms(
      hubUrl,
      { parentSessionId, status: "all", limit: 10 },
      ctrl.signal,
    )
      .then((list) => {
        if (!ctrl.signal.aborted) {
          setRooms(list.filter((r) => r.status !== "archived"));
        }
      })
      .catch(() => undefined);
    return () => ctrl.abort();
  }, [hubUrl, parentSessionId]);

  useEffect(() => {
    if (typeof window === "undefined" || !parentSessionId) return undefined;
    const onWs = (evt: Event) => {
      const detail = (evt as CustomEvent<CollabRoomWsEventDetail>).detail;
      if (!detail?.roomId || !detail?.event) return;
      if (detail.event.type === "room_state") {
        if (detail.event.room.parentSessionId === parentSessionId) {
          setRooms((prev) => reduceCollabRoomList(prev, detail.roomId, detail.event));
        }
        return;
      }
      if (detail.sessionId === parentSessionId) {
        void refresh();
        return;
      }
      setRooms((prev) => {
        if (!prev.some((r) => r.id === detail.roomId)) return prev;
        return reduceCollabRoomList(prev, detail.roomId, detail.event);
      });
    };
    window.addEventListener(COLLAB_ROOM_WS_EVENT, onWs);
    return () => window.removeEventListener(COLLAB_ROOM_WS_EVENT, onWs);
  }, [parentSessionId, refresh]);

  return { rooms, refresh };
}

/**
 * Live-synced hook for full CollabRoomDetail inside `CollabRoomStage`.
 */
export function useCollabRoomDetail(
  hubUrl: string,
  roomId: string | null | undefined,
  reconnectTick = 0,
): {
  detail: CollabRoomDetail | null;
  loading: boolean;
  error: string | null;
  setDetail: React.Dispatch<React.SetStateAction<CollabRoomDetail | null>>;
  refresh: () => Promise<void>;
} {
  const [detail, setDetail] = useState<CollabRoomDetail | null>(null);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState<string | null>(null);

  const refresh = useCallback(async () => {
    if (!hubUrl || !roomId) {
      setDetail(null);
      setLoading(false);
      return;
    }
    try {
      const res = await fetchCollabRoomDetail(hubUrl, roomId, {
        includeUnrevealed: true,
      });
      setDetail(res);
      setError(null);
    } catch (err) {
      setError(err instanceof Error ? err.message : "加载协作室失败");
    } finally {
      setLoading(false);
    }
  }, [hubUrl, roomId]);

  useEffect(() => {
    if (!hubUrl || !roomId) {
      setDetail(null);
      setLoading(false);
      return;
    }
    const ctrl = new AbortController();
    setLoading(true);
    setError(null);
    void fetchCollabRoomDetail(hubUrl, roomId, {
      includeUnrevealed: true,
      signal: ctrl.signal,
    })
      .then((res) => {
        if (!ctrl.signal.aborted) {
          setDetail(res);
          setError(null);
        }
      })
      .catch((err) => {
        if (!ctrl.signal.aborted) {
          setError(err instanceof Error ? err.message : "加载协作室失败");
        }
      })
      .finally(() => {
        if (!ctrl.signal.aborted) setLoading(false);
      });
    return () => ctrl.abort();
  }, [hubUrl, roomId, reconnectTick]);

  useEffect(() => {
    if (typeof window === "undefined" || !roomId) return undefined;
    const onWs = (evt: Event) => {
      const wsDetail = (evt as CustomEvent<CollabRoomWsEventDetail>).detail;
      if (!wsDetail || wsDetail.roomId !== roomId) return;
      setDetail((prev) => reduceCollabRoomDetail(prev, wsDetail.event));
      if (wsDetail.event.type === "council_revealed") {
        // Re-fetch so unmasked post contents are hydrated cleanly if server filtered anything
        void refresh();
      }
    };
    window.addEventListener(COLLAB_ROOM_WS_EVENT, onWs);
    return () => window.removeEventListener(COLLAB_ROOM_WS_EVENT, onWs);
  }, [roomId, refresh]);

  return { detail, loading, error, setDetail, refresh };
}
