import type { SessionSummary } from "./api.js";
import type { BrowserTakeoverRouteParams } from "./browser-takeover-ux.js";
import type { FoldedSessionChain } from "./rollover-chains.js";
import type { BotHubSubTab } from "../views/BotHubView.js";

export type MainRoute =
  | { kind: "inbox" }
  | { kind: "workstreams" }
  | { kind: "workstream"; workstreamId: string }
  | { kind: "room"; roomId: string }
  | { kind: "session"; sessionId: string }
  | { kind: "bot"; botId: string; subTab?: BotHubSubTab }
  | { kind: "project"; projectId: string }
  | { kind: "nodes" }
  | { kind: "cua"; nodeId?: string }
  | ({ kind: "browser" } & BrowserTakeoverRouteParams)
  | { kind: "observatory" }
  | { kind: "settings" }
  | { kind: "spotlight" }
  | { kind: "plugin"; pluginId: string; surfaceId: string; slot?: string };

export type Route = MainRoute;

export type SidebarSection = "workstream" | "temp" | "bot" | "project";
export type ConnectionState = "booting" | "connected" | "auth_required" | "connection_error";

const VALID_BOT_SUBTABS = new Set<BotHubSubTab>(["chats", "knowledge", "cron", "settings"]);

/**
 * Serializes a cockpit `Route` into a deterministic URL hash (`#/needs-you`, `#/workstreams`,
 * `#/workstreams/<id>`, `#/session/<id>`, `#/bot/<id>`, `#/project/<id>`, `#/nodes`,
 * `#/browser[?node=...&profile=...&lease=...&takeover=...&mode=...]`, `#/observatory`, `#/settings`)
 * for Web reload persistence & browser history navigation (PR-C-1 / PR-2).
 */
export function routeToHash(route: MainRoute): string {
  switch (route.kind) {
    case "inbox":
      return "#/needs-you";
    case "workstreams":
      return "#/workstreams";
    case "workstream":
      return `#/workstreams/${encodeURIComponent(route.workstreamId)}`;
    case "room":
      return `#/rooms/${encodeURIComponent(route.roomId)}`;
    case "session":
      return `#/session/${encodeURIComponent(route.sessionId)}`;
    case "bot": {
      const base = `#/bot/${encodeURIComponent(route.botId)}`;
      if (route.subTab && route.subTab !== "chats" && VALID_BOT_SUBTABS.has(route.subTab)) {
        return `${base}?tab=${encodeURIComponent(route.subTab)}`;
      }
      return base;
    }
    case "project":
      return `#/project/${encodeURIComponent(route.projectId)}`;
    case "nodes":
      return "#/nodes";
    case "cua":
      return route.nodeId?.trim()
        ? `#/nodes/${encodeURIComponent(route.nodeId.trim())}/cua`
        : "#/cua";
    case "browser": {
      const qs = new URLSearchParams();
      if (route.nodeId?.trim()) qs.set("node", route.nodeId.trim());
      if (route.profileId?.trim()) qs.set("profile", route.profileId.trim());
      if (route.leaseId?.trim()) qs.set("lease", route.leaseId.trim());
      if (route.takeoverId?.trim()) qs.set("takeover", route.takeoverId.trim());
      if (route.mode === "spectate" || route.mode === "interactive") {
        qs.set("mode", route.mode);
      }
      const query = qs.toString();
      return query ? `#/browser?${query}` : "#/browser";
    }
    case "observatory":
      return "#/observatory";
    case "settings":
      return "#/settings";
    case "spotlight":
      return "#/spotlight";
    case "plugin":
      return route.slot === "workstreams.tab"
        ? `#/workstreams/canvas/${encodeURIComponent(route.pluginId)}/${encodeURIComponent(route.surfaceId)}`
        : `#/plugins/${encodeURIComponent(route.pluginId)}/${encodeURIComponent(route.surfaceId)}`;
  }
}

/**
 * Parses a URL hash back into a valid cockpit `Route`, or returns `null` for empty/unknown/malformed hashes.
 */
export function hashToRoute(hash: string): MainRoute | null {
  if (!hash) return null;
  const trimmed = hash.trim();
  const withoutHash = trimmed.startsWith("#") ? trimmed.slice(1) : trimmed;
  if (!withoutHash.startsWith("/")) return null;

  const qIdx = withoutHash.indexOf("?");
  const rawPath = qIdx >= 0 ? withoutHash.slice(0, qIdx) : withoutHash;
  const rawQuery = qIdx >= 0 ? withoutHash.slice(qIdx + 1) : "";
  const normalizedPath = rawPath.replace(/\/+$/, "") || "/";
  const parts = normalizedPath.slice(1).split("/").filter(Boolean);
  if (parts.length === 0) return null;

  const decodePart = (segment: string | undefined): string | null => {
    if (!segment) return null;
    try {
      const decoded = decodeURIComponent(segment).trim();
      return decoded.length > 0 ? decoded : null;
    } catch {
      return null;
    }
  };

  const head = parts[0];
  if (parts.length === 1) {
    if (head === "needs-you" || head === "inbox") return { kind: "inbox" };
    if (head === "workstreams") return { kind: "workstreams" };
    if (head === "nodes") return { kind: "nodes" };
    if (head === "cua") {
      if (!rawQuery) return { kind: "cua" };
      const params = new URLSearchParams(rawQuery);
      const nodeId = params.get("node")?.trim() || undefined;
      return nodeId ? { kind: "cua", nodeId } : { kind: "cua" };
    }
    if (head === "browser") {
      if (!rawQuery) return { kind: "browser" };
      const params = new URLSearchParams(rawQuery);
      const nodeId = params.get("node")?.trim() || undefined;
      const profileId = params.get("profile")?.trim() || undefined;
      const leaseId = params.get("lease")?.trim() || undefined;
      const takeoverId = params.get("takeover")?.trim() || undefined;
      const rawMode = params.get("mode")?.trim();
      const mode =
        rawMode === "spectate" || rawMode === "interactive" ? rawMode : undefined;
      return {
        kind: "browser",
        ...(nodeId ? { nodeId } : {}),
        ...(profileId ? { profileId } : {}),
        ...(leaseId ? { leaseId } : {}),
        ...(takeoverId ? { takeoverId } : {}),
        ...(mode ? { mode } : {}),
      };
    }
    if (head === "observatory") return { kind: "observatory" };
    if (head === "settings") return { kind: "settings" };
    if (head === "spotlight") return { kind: "spotlight" };
    return null;
  }

  if (parts.length === 2) {
    const id = decodePart(parts[1]);
    if (!id) return null;
    if (head === "workstreams" || head === "workstream") {
      return { kind: "workstream", workstreamId: id };
    }
    if (head === "rooms" || head === "room") {
      return { kind: "room", roomId: id };
    }
    if (head === "session") {
      return { kind: "session", sessionId: id };
    }
    if (head === "project") {
      return { kind: "project", projectId: id };
    }
    if (head === "bot") {
      if (rawQuery) {
        const params = new URLSearchParams(rawQuery);
        const tab = params.get("tab") as BotHubSubTab | null;
        if (tab && VALID_BOT_SUBTABS.has(tab)) {
          return { kind: "bot", botId: id, subTab: tab };
        }
      }
      return { kind: "bot", botId: id };
    }
    return null;
  }

  if (parts.length === 3) {
    if (head === "nodes" && parts[2] === "cua") {
      const nodeId = decodePart(parts[1]);
      if (!nodeId) return null;
      return { kind: "cua", nodeId };
    }
    if (head === "plugins") {
      const pluginId = decodePart(parts[1]);
      const surfaceId = decodePart(parts[2]);
      if (!pluginId || !surfaceId) return null;
      return { kind: "plugin", pluginId, surfaceId };
    }
    return null;
  }

  if (parts.length === 4) {
    if (head === "workstreams" && parts[1] === "canvas") {
      const pluginId = decodePart(parts[2]);
      const surfaceId = decodePart(parts[3]);
      if (!pluginId || !surfaceId) return null;
      return { kind: "plugin", pluginId, surfaceId, slot: "workstreams.tab" };
    }
    return null;
  }

  return null;
}

export function routesEqual(a: MainRoute, b: MainRoute): boolean {
  if (a.kind !== b.kind) return false;
  switch (a.kind) {
    case "workstream":
      return b.kind === "workstream" && a.workstreamId === b.workstreamId;
    case "room":
      return b.kind === "room" && a.roomId === b.roomId;
    case "session":
      return b.kind === "session" && a.sessionId === b.sessionId;
    case "bot":
      return (
        b.kind === "bot" &&
        a.botId === b.botId &&
        (a.subTab ?? "chats") === (b.subTab ?? "chats")
      );
    case "project":
      return b.kind === "project" && a.projectId === b.projectId;
    case "cua":
      return b.kind === "cua" && (a.nodeId ?? "") === (b.nodeId ?? "");
    case "browser":
      return (
        b.kind === "browser" &&
        (a.nodeId ?? "") === (b.nodeId ?? "") &&
        (a.profileId ?? "") === (b.profileId ?? "") &&
        (a.leaseId ?? "") === (b.leaseId ?? "") &&
        (a.takeoverId ?? "") === (b.takeoverId ?? "") &&
        (a.mode ?? "") === (b.mode ?? "")
      );
    case "plugin":
      return (
        b.kind === "plugin" &&
        a.pluginId === b.pluginId &&
        a.surfaceId === b.surfaceId &&
        (a.slot ?? "") === (b.slot ?? "")
      );
    default:
      return true;
  }
}

export const WS_BACKOFF_BASE_MS = 1000;
export const WS_BACKOFF_MAX_MS = 15000;

/**
 * Computes capped exponential reconnect backoff for `/ws/ui`:
 * `1000 -> 2000 -> 4000 -> 8000 -> 15000ms` (PR-A-P0-8).
 */
export function nextWsReconnectDelayMs(attempt: number): number {
  const safeAttempt = Number.isFinite(attempt) && attempt > 0 ? Math.floor(attempt) : 0;
  return Math.min(WS_BACKOFF_BASE_MS * 2 ** safeAttempt, WS_BACKOFF_MAX_MS);
}

/**
 * Detects whether a DOM element is an editable field, CodeMirror editor, or xterm terminal
 * where global `Esc` or `Cmd/Ctrl+N` shortcuts must not hijack user input (PR-A-P0-4 / PR-A-P0-7).
 */
export function isEditableOrTerminalElement(el: Element | null): boolean {
  if (!el) return false;
  const tag = el.tagName.toLowerCase();
  if (tag === "input" || tag === "textarea" || tag === "select") return true;
  const ce = el.getAttribute("contenteditable");
  if (ce !== null && ce !== "false") return true;
  if (
    typeof el.closest === "function" &&
    Boolean(el.closest('[contenteditable="true"], [contenteditable=""], .cm-editor, .xterm'))
  ) {
    return true;
  }
  return false;
}

export interface LiveRolloverEvent {
  fromSessionId: string;
  toSessionId: string;
  logicalLaneId?: string;
  generationIndex?: number;
  rolloverReason?: string | null;
  continuityBrief?: string | null;
  rolloverCount?: number;
  timestamp?: number;
}

/**
 * Pure route-transition retention policy for `liveRolloverEvent` (FE-R2-P1-1).
 * Only retains a pending live rollover event when navigating to its destination `toSessionId`;
 * navigating back to `fromSessionId` (e.g. inspecting Gen#1 via「历史前序」) or any other route
 * ALWAYS clears the event so it can never re-trigger and bounce the user forward.
 */
export function retainLiveRolloverOnRouteChange(
  prevEv: LiveRolloverEvent | null,
  routeKind: MainRoute["kind"],
  routeSessionId: string | null,
): LiveRolloverEvent | null {
  if (!prevEv || routeKind !== "session" || !routeSessionId) return null;
  return prevEv.toSessionId === routeSessionId ? prevEv : null;
}

/**
 * Resolves the stable React key for a session's logical rollover lane so `<ConversationStage>`
 * NEVER unmounts or flashes blank when a session rolls over from Gen#N to Gen#(N+1) (§4.3).
 */
export function resolveLogicalLaneKey(
  session: Pick<SessionSummary, "id" | "logicalLaneId"> | null | undefined,
  chain?: Pick<FoldedSessionChain<SessionSummary>, "logicalLaneId" | "rootId"> | null,
): string {
  if (!session) return "";
  const explicit = session.logicalLaneId?.trim();
  if (explicit) return explicit;
  const chainLane = chain?.logicalLaneId?.trim();
  if (chainLane) return chainLane;
  return chain?.rootId || session.id;
}

export type UiWsRefreshScope =
  | "sessions"
  | "workstreams"
  | "inbox"
  | "nodes"
  | "projects"
  | "observatory"
  | "all";

export interface UiWsDurableEventClassification {
  scopes: UiWsRefreshScope[];
  incrementEventTick: boolean;
  incrementWorkstreamEventTick: boolean;
  incrementCronEventTick?: boolean;
  workstreamId: string | null;
}

/**
 * Classifies durable `/ws/ui` frames so node heartbeats (`node_status` / `node_heartbeat` /
 * `node_deleted`) NEVER pollute session-level `eventTick` or trigger idle 10s polling storms,
 * while workstream events route cleanly to `workstreamEventTick` + `lastEventWorkstreamId` (FE-P1-1).
 */
export function classifyDurableWsEvent(event: {
  kind?: string;
  sessionId?: string;
  workstreamId?: string | null;
  payload?: {
    state?: string;
    workstreamId?: string | null;
  };
}): UiWsDurableEventClassification {
  const kind = event.kind;
  const rawWsId = event.workstreamId ?? event.payload?.workstreamId ?? null;
  const explicitWsId = typeof rawWsId === "string" && rawWsId.trim().length > 0 ? rawWsId.trim() : null;
  const hasExplicitWsField =
    event.workstreamId !== undefined || event.payload?.workstreamId !== undefined;
  const isTerminalCancel =
    kind === "cancelled" || (kind === "job_state" && event.payload?.state === "cancelled");

  if (
    kind === "web_bundle_updated" ||
    kind === "plugins_updated" ||
    kind === "plugin_snapshot_updated" ||
    kind === "collab_room_event"
  ) {
    return {
      scopes: [],
      incrementEventTick: false,
      incrementWorkstreamEventTick: false,
      workstreamId: null,
    };
  }
  if (kind === "node_status" || kind === "node_heartbeat") {
    return {
      scopes: ["nodes"],
      incrementEventTick: false,
      incrementWorkstreamEventTick: false,
      workstreamId: null,
    };
  }
  if (kind === "nodes_updated") {
    return {
      scopes: ["nodes", "inbox"],
      incrementEventTick: false,
      incrementWorkstreamEventTick: false,
      workstreamId: null,
    };
  }
  if (kind === "node_deleted") {
    return {
      scopes: ["nodes", "projects", "sessions", "inbox"],
      incrementEventTick: false,
      incrementWorkstreamEventTick: false,
      workstreamId: null,
    };
  }
  if (kind === "workstream_updated") {
    return {
      scopes: ["workstreams", "sessions"],
      incrementEventTick: false,
      incrementWorkstreamEventTick: true,
      workstreamId: explicitWsId,
    };
  }
  if (kind === "plan_update") {
    return {
      scopes: hasExplicitWsField ? ["sessions", "workstreams"] : ["sessions"],
      incrementEventTick: true,
      incrementWorkstreamEventTick: hasExplicitWsField,
      workstreamId: explicitWsId,
    };
  }
  if (kind === "session_title_updated" || kind === "session_updated") {
    return {
      scopes: hasExplicitWsField ? ["sessions", "workstreams"] : ["sessions"],
      incrementEventTick: false,
      incrementWorkstreamEventTick: false,
      workstreamId: explicitWsId,
    };
  }
  if (kind === "cron_updated") {
    return {
      scopes: ["sessions", "observatory"],
      incrementEventTick: true,
      incrementWorkstreamEventTick: false,
      incrementCronEventTick: true,
      workstreamId: explicitWsId,
    };
  }
  if (kind === "external_delegation_updated") {
    return {
      scopes: hasExplicitWsField
        ? ["sessions", "workstreams", "observatory"]
        : ["sessions", "observatory"],
      incrementEventTick: true,
      incrementWorkstreamEventTick: hasExplicitWsField,
      workstreamId: explicitWsId,
    };
  }
  if (kind === "race_updated") {
    return {
      scopes: hasExplicitWsField
        ? ["sessions", "inbox", "workstreams"]
        : ["sessions", "inbox"],
      incrementEventTick: true,
      incrementWorkstreamEventTick: hasExplicitWsField,
      workstreamId: explicitWsId,
    };
  }
  if (kind === "session_rolled_over") {
    return {
      scopes: ["sessions", "workstreams", "observatory"],
      incrementEventTick: true,
      incrementWorkstreamEventTick: hasExplicitWsField,
      workstreamId: explicitWsId,
    };
  }
  if (kind === "session_deleted") {
    return {
      scopes: ["sessions", "inbox", "workstreams"],
      incrementEventTick: true,
      incrementWorkstreamEventTick: hasExplicitWsField,
      workstreamId: explicitWsId,
    };
  }
  if (
    kind === "approvals_updated" ||
    kind === "approval_req" ||
    kind === "approval_res" ||
    kind === "decision_requested" ||
    kind === "decision_answered" ||
    kind === "decision_dismissed" ||
    kind === "decisions_updated" ||
    kind === "browser_takeover_req" ||
    kind === "browser_takeover_res" ||
    kind === "browser_takeovers_updated"
  ) {
    return {
      scopes: ["inbox", "sessions"],
      incrementEventTick: true,
      incrementWorkstreamEventTick: false,
      workstreamId: null,
    };
  }
  if (kind === "terminal_attention_updated") {
    return {
      scopes: ["inbox"],
      incrementEventTick: false,
      incrementWorkstreamEventTick: false,
      workstreamId: null,
    };
  }
  if (kind === "jobs_updated" || kind === "draft_proposed") {
    return {
      scopes: ["inbox", "sessions", "observatory"],
      incrementEventTick: Boolean(event.sessionId),
      incrementWorkstreamEventTick: false,
      workstreamId: null,
    };
  }
  if (kind === "assistant_final" || kind === "error" || isTerminalCancel) {
    return {
      scopes: ["sessions", "workstreams", "inbox", "observatory"],
      incrementEventTick: true,
      incrementWorkstreamEventTick: hasExplicitWsField,
      workstreamId: explicitWsId,
    };
  }
  if (kind === "usage") {
    return {
      scopes: hasExplicitWsField
        ? ["sessions", "workstreams", "observatory"]
        : ["sessions", "observatory"],
      incrementEventTick: true,
      incrementWorkstreamEventTick: hasExplicitWsField,
      workstreamId: explicitWsId,
    };
  }
  if (
    kind === "provider_health_updated" ||
    kind === "session_metrics_updated" ||
    kind === "session_native_meta" ||
    kind === "session_queue_updated"
  ) {
    return {
      scopes: [],
      incrementEventTick: false,
      incrementWorkstreamEventTick: false,
      workstreamId: null,
    };
  }
  if (
    kind === "tool_call" ||
    kind === "tool_result" ||
    kind === "subagent_spawn" ||
    kind === "subagent_progress" ||
    kind === "subagent_done" ||
    kind === "subagent_thought" ||
    kind === "subagent_message" ||
    kind === "checkpoint" ||
    kind === "user_msg" ||
    kind === "user_steer" ||
    kind === "steer" ||
    kind === "steer_consumed" ||
    kind === "steer_recovered" ||
    kind === "rollback" ||
    kind === "child_report" ||
    kind === "turn_done" ||
    kind === "provider_failover" ||
    kind === "acp_extension" ||
    kind === "wakeup_cancelled"
  ) {
    return {
      scopes: ["sessions"],
      incrementEventTick: true,
      incrementWorkstreamEventTick: false,
      workstreamId: null,
    };
  }
  if (hasExplicitWsField) {
    return {
      scopes: ["sessions", "workstreams", "inbox"],
      incrementEventTick: Boolean(event.sessionId),
      incrementWorkstreamEventTick: true,
      workstreamId: explicitWsId,
    };
  }
  return {
    scopes: ["sessions", "inbox"],
    incrementEventTick: Boolean(event.sessionId),
    incrementWorkstreamEventTick: false,
    workstreamId: null,
  };
}
