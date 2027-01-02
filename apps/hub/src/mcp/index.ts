import type { HubContext } from "../context.js";
import { registerBrowserCuaMcpTools } from "./browser-cua.js";
import { registerChannelScheduleDecisionMcpTools } from "./channel-schedule-decision.js";
import { registerCollabRoomMcpTools } from "./collab-rooms.js";
import { registerDelegationMcpTools } from "./delegation.js";
import { registerDesktopCuaMcpTools } from "./desktop-cua.js";
import { registerKnowledgeCoreMcpTools } from "./knowledge-core.js";
import { registerLifecycleMcpTools } from "./lifecycle.js";
import { registerMemoryMcpTools } from "./memory.js";
import { registerMobileCuaMcpTools } from "./mobile-cua.js";
import { registerPluginsMcpTools } from "./plugins.js";
import { registerRaceMcpTools } from "./race.js";
import { registerRecipeMcpTools } from "./recipes.js";
import { registerVisualGroundingMcpTools } from "./visual-grounding.js";
import { registerWorkstreamMcpTools } from "./workstream.js";
import { registerWorktreeMcpTools } from "./worktree.js";

export type HubMcpRegistrar = (ctx: HubContext) => void;

export interface HubMcpRegistrarEntry {
  readonly id: string;
  readonly group: string;
  readonly register: HubMcpRegistrar;
}

/**
 * Declarative canonical registry of built-in credential-isolated Hub MCP tool registrars.
 * Order is intentionally pinned to preserve deterministic KV-cache MCP tool ordering.
 * (`ControlledToolGateway.listToolsForSession` additionally enforces frozen `toolGroups`
 * and deterministic ASCII sorting.)
 */
export const MCP_REGISTRARS: readonly HubMcpRegistrarEntry[] = [
  // Core knowledge & bounded memory
  { id: "knowledge-core", group: "core", register: registerKnowledgeCoreMcpTools },
  { id: "memory", group: "core", register: registerMemoryMcpTools },

  // Delegation, multi-lane races, collab rooms & workflow recipes
  { id: "delegation", group: "delegation", register: registerDelegationMcpTools },
  { id: "race", group: "delegation", register: registerRaceMcpTools },
  { id: "collab-rooms", group: "delegation", register: registerCollabRoomMcpTools },
  { id: "recipes", group: "delegation", register: registerRecipeMcpTools },

  // Workstreams & git worktrees
  { id: "workstream", group: "workstream", register: registerWorkstreamMcpTools },
  { id: "worktree", group: "git", register: registerWorktreeMcpTools },

  // Channels, scheduling & decisions
  {
    id: "channel-schedule-decision",
    group: "channel-schedule-decision",
    register: registerChannelScheduleDecisionMcpTools,
  },

  // CUA (browser, desktop, mobile, optional visual grounding)
  { id: "browser-cua", group: "browser", register: registerBrowserCuaMcpTools },
  { id: "desktop-cua", group: "computer", register: registerDesktopCuaMcpTools },
  { id: "mobile-cua", group: "mobile", register: registerMobileCuaMcpTools },
  { id: "visual-grounding", group: "browser", register: registerVisualGroundingMcpTools },

  // Plugins authoring & inspection
  { id: "plugins", group: "plugins", register: registerPluginsMcpTools },

  // Lifecycle opt-in
  { id: "lifecycle", group: "lifecycle", register: registerLifecycleMcpTools },
];

/**
 * Registers all built-in credential-isolated Hub MCP tools in fixed canonical order.
 */
export function registerAllBuiltinMcpTools(ctx: HubContext): void {
  for (const entry of MCP_REGISTRARS) {
    entry.register(ctx);
  }
}
