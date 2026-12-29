import { Hono } from "hono";
import type { HubContext } from "../context.js";
import { registerBotRoutes } from "./bots.js";
import { registerBrowserCuaRoutes } from "./browser-cua.js";
import { registerBudgetRoutes } from "./budgets.js";
import { registerChannelRoutes } from "./channels.js";
import { registerCronDecisionsLifecycleRoutes } from "./cron-decisions-lifecycle.js";
import { registerDesktopCuaRoutes } from "./desktop-cua.js";
import { registerDevicesAndSyncRoutes } from "./devices-and-sync.js";
import { registerFilesPreviewRoutes } from "./files-preview.js";
import { registerMobileCuaRoutes } from "./mobile-cua.js";
import {
  registerFederationCallbackRoute,
  registerFederationRoutes,
} from "./federation.js";
import {
  registerHealthBootstrapRoutes,
  registerSpaCatchAllRoute,
} from "./health-bootstrap.js";
import { registerHookRoutes } from "./hooks.js";
import { registerKnowledgeRoutes } from "./knowledge.js";
import { registerMemoryRoutes } from "./memory.js";
import { registerMiddlewareAndPreAuthRoutes } from "./middleware.js";
import {
  registerNodeProxyControlRoutes,
  registerNodeProxyDataRoutes,
} from "./node-proxy.js";
import { registerNodeRoutes } from "./nodes.js";
import { registerCliQuotaRoutes } from "./cli-quota.js";
import { registerObservatoryRoutes } from "./observatory.js";
import { registerProjectsAndWorkstreamsRoutes } from "./projects-workstreams.js";
import { registerProviderRoutes } from "./providers.js";
import { registerRaceRoutes } from "./races.js";
import { registerRecipeRoutes } from "./recipes.js";
import { registerRelayRoutes } from "./relay.js";
import { registerSessionRoutes } from "./sessions.js";
import { registerWorktreesGitPtyRoutes } from "./worktrees-git-pty.js";

/**
 * Composes the Hub Hono application in strict middleware and route precedence order:
 * 1. Global error handler, CORS, pre-auth routes, gzip middleware, mandatory `/api/v1/*` auth
 * 2. Domain REST route registrars (with static `/search` before `:id`)
 * 3. Optional built Web PWA SPA `*` catch-all LAST
 */
export function buildHubHttpApp(ctx: HubContext): Hono {
  const app = new Hono();

  registerFederationCallbackRoute(app, ctx);
  registerNodeProxyDataRoutes(app, ctx);
  registerMiddlewareAndPreAuthRoutes(app, ctx);
  registerHealthBootstrapRoutes(app, ctx);
  registerDevicesAndSyncRoutes(app, ctx);
  registerNodeRoutes(app, ctx);
  registerNodeProxyControlRoutes(app, ctx);
  registerBotRoutes(app, ctx);
  registerProviderRoutes(app, ctx);
  registerCliQuotaRoutes(app, ctx);
  registerSessionRoutes(app, ctx);
  registerRaceRoutes(app, ctx);
  registerProjectsAndWorkstreamsRoutes(app, ctx);
  registerWorktreesGitPtyRoutes(app, ctx);
  registerFilesPreviewRoutes(app, ctx);
  registerKnowledgeRoutes(app, ctx);
  registerMemoryRoutes(app, ctx);
  registerCronDecisionsLifecycleRoutes(app, ctx);
  registerObservatoryRoutes(app, ctx);
  registerBudgetRoutes(app, ctx);
  registerBrowserCuaRoutes(app, ctx);
  registerDesktopCuaRoutes(app, ctx);
  registerMobileCuaRoutes(app, ctx);
  registerChannelRoutes(app, ctx);
  registerHookRoutes(app, ctx);
  registerRecipeRoutes(app, ctx);
  registerRelayRoutes(app, ctx);
  registerFederationRoutes(app, ctx);
  registerSpaCatchAllRoute(app, ctx);

  return app;
}
