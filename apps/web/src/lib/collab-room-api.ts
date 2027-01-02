import type {
  AddCollabMemberInput,
  CollabBoardPost,
  CollabBoardPostKind,
  CollabCouncilStage,
  CollabDecisionRecord,
  CollabFloorPolicy,
  CollabGoalBlackboard,
  CollabMemberRecord,
  CollabMemberRole,
  CollabMemberRuntime,
  CollabMemberState,
  CollabMemberUsage,
  CollabOpenQuestion,
  CollabPrivateTraceRef,
  CollabRoomConfig,
  CollabRoomEvent,
  CollabRoomKind,
  CollabRoomRecord,
  CollabRoomStatus,
  CollabTaskNode,
  CollabTaskStatus,
  CreateCollabRoomInput,
  PostCollabBoardInput,
  UpdateCollabGoalInput,
  UpsertCollabTaskInput,
} from "@nous/protocol";
import { hubFetch } from "./api.js";

export type {
  AddCollabMemberInput,
  CollabBoardPost,
  CollabBoardPostKind,
  CollabCouncilStage,
  CollabDecisionRecord,
  CollabFloorPolicy,
  CollabGoalBlackboard,
  CollabMemberRecord,
  CollabMemberRole,
  CollabMemberRuntime,
  CollabMemberState,
  CollabMemberUsage,
  CollabOpenQuestion,
  CollabPrivateTraceRef,
  CollabRoomConfig,
  CollabRoomEvent,
  CollabRoomKind,
  CollabRoomRecord,
  CollabRoomStatus,
  CollabTaskNode,
  CollabTaskStatus,
  CreateCollabRoomInput,
  PostCollabBoardInput,
  UpdateCollabGoalInput,
  UpsertCollabTaskInput,
};

export interface CollabRoomSummary extends CollabRoomRecord {
  memberCount: number;
  postCount: number;
  openTaskCount: number;
}

export interface CollabRoomUsageTotals {
  inputTokens: number;
  cachedTokens: number;
  outputTokens: number;
  costUsd: number;
}

export interface CollabRoomDetail {
  room: CollabRoomRecord;
  members: CollabMemberRecord[];
  posts: CollabBoardPost[];
  tasks: CollabTaskNode[];
  usageTotals: CollabRoomUsageTotals;
}

export type AddCollabMemberRequestPayload = Omit<
  AddCollabMemberInput,
  "displayName" | "role" | "runtimeKind"
> & {
  displayName?: string;
  role?: CollabMemberRole;
  runtimeKind?: CollabMemberRuntime;
};

export interface CreateCollabRoomRequestPayload extends CreateCollabRoomInput {
  members?: AddCollabMemberRequestPayload[];
}

export interface UpdateCollabRoomRequestPayload {
  title?: string;
  floorPolicy?: CollabFloorPolicy;
  status?: CollabRoomStatus;
  workstreamId?: string | null;
  projectId?: string | null;
  config?: Partial<CollabRoomConfig>;
}

export interface PostCollabBoardRequestPayload extends Omit<PostCollabBoardInput, "authorId"> {
  authorId?: string;
  wake?: boolean;
}

export interface PostCollabBoardResponse {
  accepted: boolean;
  post?: CollabBoardPost;
  wakeTargetHandles: string[];
  room: CollabRoomRecord;
}

export interface AdvanceCouncilRequestPayload {
  action: "start_blind" | "reveal" | "start_synthesis" | "decide" | "reset";
  roundId?: string;
  participantHandles?: string[];
  prompt?: string;
  chairHandle?: string;
  summary?: string;
  decidedBy?: string;
  wake?: boolean;
}

export interface AdvanceCouncilResponse {
  room: CollabRoomRecord;
  councilStage: CollabCouncilStage;
  wakeTargetHandles: string[];
  revealedSeqs?: number[];
  instruction?: string;
}

export interface PromoteSessionToRoomRequestPayload {
  kind?: CollabRoomKind;
  title?: string;
  floorPolicy?: CollabFloorPolicy;
  workstreamId?: string;
  projectId?: string;
  bots?: string[];
  members?: AddCollabMemberRequestPayload[];
  briefNote?: string;
  objective?: string;
}

export interface PromoteSessionToRoomResponse {
  room: CollabRoomRecord;
  members: CollabMemberRecord[];
  sourceSessionId: string;
  briefPost: CollabBoardPost;
}

export interface PromoteRaceToCouncilRequestPayload {
  title?: string;
  chairHandle?: string;
  includeDiffs?: boolean;
  autoWakeCritique?: boolean;
}

export interface PromoteRaceToCouncilResponse {
  room: CollabRoomRecord;
  members: CollabMemberRecord[];
  seededPosts: CollabBoardPost[];
  raceId: string;
}

export interface DispatchRoomTasksResponse {
  room: CollabRoomRecord;
  dispatched: Array<{
    taskId: string;
    title: string;
    assigneeHandle: string;
    sessionId: string;
    runId: string;
    worktreeBranch?: string;
  }>;
  skipped: Array<{
    taskId: string;
    reason: string;
  }>;
}

export async function fetchCollabRooms(
  hubUrl: string,
  filter?: {
    status?: CollabRoomStatus | "all";
    kind?: CollabRoomKind;
    workstreamId?: string;
    projectId?: string;
    parentSessionId?: string;
    limit?: number;
  },
  signal?: AbortSignal,
): Promise<CollabRoomSummary[]> {
  const qs = new URLSearchParams();
  if (filter?.status) qs.set("status", filter.status);
  if (filter?.kind) qs.set("kind", filter.kind);
  if (filter?.workstreamId) qs.set("workstreamId", filter.workstreamId);
  if (filter?.projectId) qs.set("projectId", filter.projectId);
  if (filter?.parentSessionId) qs.set("parentSessionId", filter.parentSessionId);
  if (filter?.limit) qs.set("limit", String(filter.limit));
  const suffix = qs.toString() ? `?${qs.toString()}` : "";
  const res = await hubFetch<{ rooms: CollabRoomSummary[] }>(
    hubUrl,
    `/api/v1/rooms${suffix}`,
    { signal },
  );
  return res.rooms ?? [];
}

export async function fetchCollabRoomDetail(
  hubUrl: string,
  roomId: string,
  opts?: {
    viewerMemberId?: string;
    includeUnrevealed?: boolean;
    signal?: AbortSignal;
  },
): Promise<CollabRoomDetail> {
  const qs = new URLSearchParams();
  if (opts?.viewerMemberId) qs.set("viewerMemberId", opts.viewerMemberId);
  if (opts?.includeUnrevealed !== undefined) {
    qs.set("includeUnrevealed", opts.includeUnrevealed ? "1" : "0");
  }
  const suffix = qs.toString() ? `?${qs.toString()}` : "";
  return hubFetch<CollabRoomDetail>(
    hubUrl,
    `/api/v1/rooms/${encodeURIComponent(roomId)}${suffix}`,
    { signal: opts?.signal },
  );
}

export async function createCollabRoom(
  hubUrl: string,
  body: CreateCollabRoomRequestPayload,
): Promise<{ room: CollabRoomRecord; members: CollabMemberRecord[] }> {
  return hubFetch(hubUrl, "/api/v1/rooms", {
    method: "POST",
    body: JSON.stringify(body),
  });
}

export async function updateCollabRoom(
  hubUrl: string,
  roomId: string,
  patch: UpdateCollabRoomRequestPayload,
): Promise<CollabRoomRecord> {
  const res = await hubFetch<{ room: CollabRoomRecord }>(
    hubUrl,
    `/api/v1/rooms/${encodeURIComponent(roomId)}`,
    {
      method: "PATCH",
      body: JSON.stringify(patch),
    },
  );
  return res.room;
}

export async function addCollabRoomMember(
  hubUrl: string,
  roomId: string,
  body: AddCollabMemberRequestPayload,
): Promise<CollabMemberRecord> {
  const res = await hubFetch<{ member: CollabMemberRecord }>(
    hubUrl,
    `/api/v1/rooms/${encodeURIComponent(roomId)}/members`,
    {
      method: "POST",
      body: JSON.stringify(body),
    },
  );
  return res.member;
}

export async function removeCollabRoomMember(
  hubUrl: string,
  roomId: string,
  memberId: string,
  reason?: string,
): Promise<void> {
  const qs = reason ? `?reason=${encodeURIComponent(reason)}` : "";
  await hubFetch(
    hubUrl,
    `/api/v1/rooms/${encodeURIComponent(roomId)}/members/${encodeURIComponent(memberId)}${qs}`,
    { method: "DELETE" },
  );
}

export async function postCollabRoomBoard(
  hubUrl: string,
  roomId: string,
  body: PostCollabBoardRequestPayload,
): Promise<PostCollabBoardResponse> {
  return hubFetch(hubUrl, `/api/v1/rooms/${encodeURIComponent(roomId)}/posts`, {
    method: "POST",
    body: JSON.stringify(body),
  });
}

export async function advanceCollabRoomCouncil(
  hubUrl: string,
  roomId: string,
  body: AdvanceCouncilRequestPayload,
): Promise<AdvanceCouncilResponse> {
  return hubFetch(
    hubUrl,
    `/api/v1/rooms/${encodeURIComponent(roomId)}/council/advance`,
    {
      method: "POST",
      body: JSON.stringify(body),
    },
  );
}

export async function updateCollabRoomGoal(
  hubUrl: string,
  roomId: string,
  body: UpdateCollabGoalInput,
): Promise<{ room: CollabRoomRecord; goal: CollabGoalBlackboard }> {
  return hubFetch(hubUrl, `/api/v1/rooms/${encodeURIComponent(roomId)}/goal`, {
    method: "PATCH",
    body: JSON.stringify(body),
  });
}

export async function upsertCollabRoomTask(
  hubUrl: string,
  roomId: string,
  body: UpsertCollabTaskInput,
): Promise<{
  room: CollabRoomRecord;
  task: CollabTaskNode;
  readyTasks: CollabTaskNode[];
  transitionedToReview: boolean;
}> {
  return hubFetch(hubUrl, `/api/v1/rooms/${encodeURIComponent(roomId)}/tasks`, {
    method: "POST",
    body: JSON.stringify(body),
  });
}

export async function dispatchCollabRoomTasks(
  hubUrl: string,
  roomId: string,
  opts?: { taskIds?: string[] },
): Promise<DispatchRoomTasksResponse> {
  return hubFetch(
    hubUrl,
    `/api/v1/rooms/${encodeURIComponent(roomId)}/tasks/dispatch`,
    {
      method: "POST",
      body: JSON.stringify(opts ?? {}),
    },
  );
}

export async function pauseCollabRoom(
  hubUrl: string,
  roomId: string,
): Promise<CollabRoomRecord> {
  const res = await hubFetch<{ room: CollabRoomRecord }>(
    hubUrl,
    `/api/v1/rooms/${encodeURIComponent(roomId)}/pause`,
    { method: "POST" },
  );
  return res.room;
}

export async function resumeCollabRoom(
  hubUrl: string,
  roomId: string,
): Promise<CollabRoomRecord> {
  const res = await hubFetch<{ room: CollabRoomRecord }>(
    hubUrl,
    `/api/v1/rooms/${encodeURIComponent(roomId)}/resume`,
    { method: "POST" },
  );
  return res.room;
}

export async function archiveCollabRoom(
  hubUrl: string,
  roomId: string,
  reason?: string,
): Promise<CollabRoomRecord> {
  const res = await hubFetch<{ room: CollabRoomRecord }>(
    hubUrl,
    `/api/v1/rooms/${encodeURIComponent(roomId)}/archive`,
    {
      method: "POST",
      body: JSON.stringify(reason ? { reason } : {}),
    },
  );
  return res.room;
}

export async function promoteSessionToCollabRoom(
  hubUrl: string,
  sessionId: string,
  body: PromoteSessionToRoomRequestPayload,
): Promise<PromoteSessionToRoomResponse> {
  return hubFetch(
    hubUrl,
    `/api/v1/sessions/${encodeURIComponent(sessionId)}/promote-to-room`,
    {
      method: "POST",
      body: JSON.stringify(body),
    },
  );
}

export async function promoteRaceToCouncilRoom(
  hubUrl: string,
  raceId: string,
  body?: PromoteRaceToCouncilRequestPayload,
): Promise<PromoteRaceToCouncilResponse> {
  return hubFetch(
    hubUrl,
    `/api/v1/races/${encodeURIComponent(raceId)}/promote-to-council`,
    {
      method: "POST",
      body: JSON.stringify(body ?? {}),
    },
  );
}
