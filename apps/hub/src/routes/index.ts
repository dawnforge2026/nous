import { Hono } from "hono";
import type { HubContext } from "../context.js";
import { registerBotRoutes } from "./bots.js";
import { registerBrowserCuaRoutes } from "./browser-cua.js";
import { registerBudgetRoutes } from "./budgets.js";
import { registerChannelRoutes } from "./channels.js";
import { registerCliQuotaRoutes } from "./cli-quota.js";
import { registerCronDecisionsLifecycleRoutes } from "./cron-decisions-lifecycle.js";
import { registerDesktopCuaRoutes } from "./desktop-cua.js";
import { registerDevicesAndSyncRoutes } from "./devices-and-sync.js";
import {
  registerFederationCallbackRoute,
  registerFederationRoutes,
} from "./federation.js";
import { registerFilesPreviewRoutes } from "./files-preview.js";
import {
  registerHealthBootstrapRoutes,
  registerSpaCatchAllRoute,
} from "./health-bootstrap.js";
import { registerHookRoutes } from "./hooks.js";
import { registerKnowledgeRoutes } from "./knowledge.js";
import { registerMemoryRoutes } from "./memory.js";
import { registerMiddlewareAndPreAuthRoutes } from "./middleware.js";
import { registerMobileCuaRoutes } from "./mobile-cua.js";
import {
  registerNodeProxyControlRoutes,
  registerNodeProxyDataRoutes,
} from "./node-proxy.js";
import { registerNodeRoutes } from "./nodes.js";
import { registerObservatoryRoutes } from "./observatory.js";
import { registerProjectsAndWorkstreamsRoutes } from "./projects-workstreams.js";
import { registerPluginRoutes } from "./plugins.js";
import { registerProviderRoutes } from "./providers.js";
import { registerRaceRoutes } from "./races.js";
import { registerCollabRoomRoutes } from "./collab-rooms.js";
import { registerRecipeRoutes } from "./recipes.js";
import { registerRelayRoutes } from "./relay.js";
import { registerSessionRoutes } from "./sessions.js";
import { registerVisualGroundingRoutes } from "./visual-grounding.js";
import { registerWorktreesGitPtyRoutes } from "./worktrees-git-pty.js";

export type HubRouteRegistrar = (app: Hono, ctx: HubContext) => void;

export interface HubRouteRegistrarEntry {
  readonly id: string;
  readonly phase: "pre-auth" | "api" | "fallback";
  readonly register: HubRouteRegistrar;
}

/**
 * Declarative canonical registry of Hub HTTP route registrars.
 * Registration order is intentionally pinned to preserve strict middleware and route precedence:
 * 1. Pre-auth routes, global error handler, CORS, gzip middleware, mandatory `/api/v1/*` auth
 * 2. Domain REST route registrars (with static `/search` before `:id`)
 * 3. Optional built Web PWA SPA `*` catch-all LAST
 */
export const ROUTE_REGISTRARS: readonly HubRouteRegistrarEntry[] = [
  // Phase 1: Pre-auth callbacks, streaming data proxy & auth middleware
  { id: "federation-callback", phase: "pre-auth", register: registerFederationCallbackRoute },
  { id: "node-proxy-data", phase: "pre-auth", register: registerNodeProxyDataRoutes },
  { id: "middleware-pre-auth", phase: "pre-auth", register: registerMiddlewareAndPreAuthRoutes },
  { id: "health-bootstrap", phase: "pre-auth", register: registerHealthBootstrapRoutes },

  // Phase 2: Core platform topology (devices, nodes, bots, providers, quotas)
  { id: "devices-and-sync", phase: "api", register: registerDevicesAndSyncRoutes },
  { id: "nodes", phase: "api", register: registerNodeRoutes },
  { id: "node-proxy-control", phase: "api", register: registerNodeProxyControlRoutes },
  { id: "bots", phase: "api", register: registerBotRoutes },
  { id: "providers", phase: "api", register: registerProviderRoutes },
  { id: "cli-quota", phase: "api", register: registerCliQuotaRoutes },

  // Phase 2: Sessions, races, workstreams, workspaces & file previews
  { id: "sessions", phase: "api", register: registerSessionRoutes },
  { id: "races", phase: "api", register: registerRaceRoutes },
  { id: "collab-rooms", phase: "api", register: registerCollabRoomRoutes },
  { id: "projects-workstreams", phase: "api", register: registerProjectsAndWorkstreamsRoutes },
  { id: "worktrees-git-pty", phase: "api", register: registerWorktreesGitPtyRoutes },
  { id: "files-preview", phase: "api", register: registerFilesPreviewRoutes },

  // Phase 2: Knowledge, memory, scheduling, observatory & budgets
  { id: "knowledge", phase: "api", register: registerKnowledgeRoutes },
  { id: "memory", phase: "api", register: registerMemoryRoutes },
  { id: "cron-decisions-lifecycle", phase: "api", register: registerCronDecisionsLifecycleRoutes },
  { id: "observatory", phase: "api", register: registerObservatoryRoutes },
  { id: "budgets", phase: "api", register: registerBudgetRoutes },

  // Phase 2: CUA (browser, desktop, mobile, optional visual grounding)
  { id: "browser-cua", phase: "api", register: registerBrowserCuaRoutes },
  { id: "desktop-cua", phase: "api", register: registerDesktopCuaRoutes },
  { id: "mobile-cua", phase: "api", register: registerMobileCuaRoutes },
  { id: "visual-grounding", phase: "api", register: registerVisualGroundingRoutes },

  // Phase 2: Channels, hooks, recipes, relay & federation
  { id: "channels", phase: "api", register: registerChannelRoutes },
  { id: "hooks", phase: "api", register: registerHookRoutes },
  { id: "recipes", phase: "api", register: registerRecipeRoutes },
  { id: "plugins", phase: "api", register: registerPluginRoutes },
  { id: "relay", phase: "api", register: registerRelayRoutes },
  { id: "federation", phase: "api", register: registerFederationRoutes },

  // Phase 3: Built Web PWA SPA catch-all (MUST remain strictly last)
  { id: "spa-catch-all", phase: "fallback", register: registerSpaCatchAllRoute },
];

/**
 * Composes the Hub Hono application in strict middleware and route precedence order.
 */
export function buildHubHttpApp(ctx: HubContext): Hono {
  const app = new Hono();

  for (const entry of ROUTE_REGISTRARS) {
    entry.register(app, ctx);
  }

  return app;
}
