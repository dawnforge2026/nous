import type { HubContext } from "../context.js";
import { registerBrowserCuaMcpTools } from "./browser-cua.js";
import { registerChannelScheduleDecisionMcpTools } from "./channel-schedule-decision.js";
import { registerDelegationMcpTools } from "./delegation.js";
import { registerDesktopCuaMcpTools } from "./desktop-cua.js";
import { registerKnowledgeCoreMcpTools } from "./knowledge-core.js";
import { registerLifecycleMcpTools } from "./lifecycle.js";
import { registerMemoryMcpTools } from "./memory.js";
import { registerMobileCuaMcpTools } from "./mobile-cua.js";
import { registerRaceMcpTools } from "./race.js";
import { registerRecipeMcpTools } from "./recipes.js";
import { registerWorkstreamMcpTools } from "./workstream.js";
import { registerWorktreeMcpTools } from "./worktree.js";

/**
 * Registers all built-in credential-isolated Hub MCP tools in fixed canonical order.
 * (`ControlledToolGateway.listToolsForSession` additionally enforces frozen `toolGroups`
 * and deterministic ASCII sorting.)
 */
export function registerAllBuiltinMcpTools(ctx: HubContext): void {
  registerKnowledgeCoreMcpTools(ctx); // core (5)
  registerMemoryMcpTools(ctx); // core (4)
  registerDelegationMcpTools(ctx); // delegation (6)
  registerRaceMcpTools(ctx); // delegation / multi-lane race (4)
  registerRecipeMcpTools(ctx); // delegation / workflow recipes v2 (4)
  registerWorkstreamMcpTools(ctx); // workstream (8)
  registerWorktreeMcpTools(ctx); // git (3)
  registerChannelScheduleDecisionMcpTools(ctx); // channel (1) + scheduling (3) + decisions (1) = 5
  registerBrowserCuaMcpTools(ctx); // browser (6)
  registerDesktopCuaMcpTools(ctx); // computer (14)
  registerMobileCuaMcpTools(ctx); // mobile (6)
  registerLifecycleMcpTools(ctx); // lifecycle opt-in (1)
}
