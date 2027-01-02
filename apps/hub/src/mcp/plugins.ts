import { existsSync, realpathSync, statSync } from "node:fs";
import { basename, dirname, isAbsolute, join, relative, resolve } from "node:path";
import { GuardrailError } from "@nous/core-engine";
import { z } from "zod";
import { PluginIdSchema, PluginStatusSchema } from "@nous/protocol";
import type { HubContext } from "../context.js";
import { validatePluginDirectory } from "../services/plugin-service.js";

const PluginListMcpInputSchema = z.object({
  status: z.union([z.literal("all"), PluginStatusSchema]).optional(),
});

const PluginValidateMcpInputSchema = z
  .object({
    pluginDir: z.string().trim().min(1).max(1024).optional(),
    pluginId: PluginIdSchema.optional(),
  })
  .refine((v) => Boolean(v.pluginDir || v.pluginId), {
    message: "Either pluginDir or pluginId must be provided",
  });

const PluginTestSourceMcpInputSchema = z.object({
  pluginId: PluginIdSchema,
  sourceId: PluginIdSchema,
  scopeKey: z.string().trim().max(128).optional(),
});

const PluginReloadMcpInputSchema = z.object({});

function isPathInsideOrSame(candidate: string, root: string): boolean {
  const isCaseInsensitive = process.platform === "win32" || process.platform === "darwin";
  const c = isCaseInsensitive ? candidate.toLowerCase() : candidate;
  const r = isCaseInsensitive ? root.toLowerCase() : root;
  const rel = relative(r, c);
  return rel !== "" && !rel.startsWith("..") && !isAbsolute(rel);
}

function summarizeStatusCounts(
  plugins: readonly { status: "invalid" | "pending_approval" | "disabled" | "enabled" }[],
): {
  total: number;
  enabled: number;
  pending_approval: number;
  disabled: number;
  invalid: number;
} {
  let enabled = 0;
  let pending_approval = 0;
  let disabled = 0;
  let invalid = 0;
  for (const p of plugins) {
    if (p.status === "enabled") enabled += 1;
    else if (p.status === "pending_approval") pending_approval += 1;
    else if (p.status === "disabled") disabled += 1;
    else invalid += 1;
  }
  return {
    total: plugins.length,
    enabled,
    pending_approval,
    disabled,
    invalid,
  };
}

/**
 * Registers the 4 `plugins` Hub MCP tools for AI-native plugin authoring & inspection:
 * - `nous_plugin_list` (`[L0]`)
 * - `nous_plugin_validate` (`[L0]`)
 * - `nous_plugin_test_source` (`[L1]`)
 * - `nous_plugin_reload` (`[L1]`)
 */
export function registerPluginsMcpTools(ctx: HubContext): void {
  // L0: List discovered plugins, status, surfaces, dataSources, summaryBadges, and pluginsDir
  ctx.tools.registerTool(
    {
      name: "nous_plugin_list",
      description:
        "List discovered Hub plugins with status (enabled / pending_approval / disabled / invalid), surfaces, dataSources, summaryBadges, and pluginsDir.",
      level: "L0",
      group: "plugins",
      inputSchema: {
        type: "object",
        properties: {
          status: {
            type: "string",
            enum: ["all", "enabled", "pending_approval", "disabled", "invalid"],
            description: "Optional status filter (defaults to all).",
          },
        },
      },
    },
    async (rawArgs) => {
      const parsed = PluginListMcpInputSchema.safeParse(rawArgs ?? {});
      if (!parsed.success) {
        const msg = parsed.error.issues.map((i) => `${i.path.join(".") || "input"}: ${i.message}`).join("; ");
        throw new Error(`INVALID_INPUT: ${msg}`);
      }
      const list = ctx.services.plugins.listPlugins();
      const statusFilter = parsed.data.status;
      const plugins =
        statusFilter && statusFilter !== "all"
          ? list.plugins.filter((p) => p.status === statusFilter)
          : list.plugins;
      return {
        ok: true,
        pluginsDir: list.pluginsDir,
        generatedAt: list.generatedAt,
        counts: summarizeStatusCounts(list.plugins),
        plugins: plugins.map((p) => ({
          id: p.id,
          name: p.name,
          version: p.version,
          description: p.description,
          icon: p.icon,
          status: p.status,
          enabled: p.enabled,
          approved: p.approved,
          permissionsHash: p.permissionsHash,
          permissions: p.permissions,
          surfaces: p.surfaces,
          dataSources: p.dataSources,
          summaryBadges: p.summaryBadges,
          slotDefaults: p.slotDefaults,
          error: p.error,
        })),
      };
    },
  );

  // L0: Validate a plugin directory under pluginsDir or a specific pluginId without mutating Hub state
  ctx.tools.registerTool(
    {
      name: "nous_plugin_validate",
      description:
        "Validate a plugin directory under the active Hub pluginsDir (or by pluginId) via nous-plugin.json schema, relative path, and symlink checks without modifying Hub state.",
      level: "L0",
      group: "plugins",
      inputSchema: {
        type: "object",
        properties: {
          pluginDir: {
            type: "string",
            description:
              "Relative directory name or absolute path strictly inside the Hub pluginsDir.",
          },
          pluginId: {
            type: "string",
            description: "Plugin directory slug under pluginsDir (e.g. 'my-dashboard').",
          },
        },
      },
    },
    async (rawArgs) => {
      const parsed = PluginValidateMcpInputSchema.safeParse(rawArgs ?? {});
      if (!parsed.success) {
        const msg = parsed.error.issues
          .map((i) => `${i.path.join(".") || "input"}: ${i.message}`)
          .join("; ");
        return {
          ok: false,
          valid: false,
          pluginId: null,
          permissionsHash: null,
          permissions: null,
          surfaces: [],
          dataSources: [],
          error: msg,
        };
      }

      const pluginsRoot = resolve(ctx.services.plugins.pluginsDir);
      let pluginsRootRealDir: string | undefined;
      if (existsSync(pluginsRoot)) {
        try {
          const realRoot = realpathSync(pluginsRoot);
          if (statSync(realRoot).isDirectory()) {
            pluginsRootRealDir = realRoot;
          }
        } catch {
          pluginsRootRealDir = undefined;
        }
      }

      const baseRoot = pluginsRootRealDir ?? pluginsRoot;
      let targetDir: string;
      let expectedId: string | undefined;

      if (parsed.data.pluginId) {
        targetDir = join(baseRoot, parsed.data.pluginId);
        expectedId = parsed.data.pluginId;
      } else {
        const rawDir = parsed.data.pluginDir!;
        targetDir = isAbsolute(rawDir) ? resolve(rawDir) : resolve(baseRoot, rawDir);
        if (!isPathInsideOrSame(targetDir, baseRoot) && !isPathInsideOrSame(targetDir, pluginsRoot)) {
          return {
            ok: false,
            valid: false,
            pluginId: basename(targetDir) || null,
            permissionsHash: null,
            permissions: null,
            surfaces: [],
            dataSources: [],
            error: `pluginDir must reside strictly inside pluginsDir (${pluginsRoot})`,
          };
        }
        const parentDir = dirname(targetDir);
        const parentMatchesRoot =
          process.platform === "win32" || process.platform === "darwin"
            ? parentDir.toLowerCase() === baseRoot.toLowerCase() ||
              parentDir.toLowerCase() === pluginsRoot.toLowerCase()
            : parentDir === baseRoot || parentDir === pluginsRoot;
        if (parentMatchesRoot) {
          expectedId = basename(targetDir);
        }
      }

      const result = validatePluginDirectory(targetDir, {
        ...(expectedId ? { expectedId } : {}),
        ...(pluginsRootRealDir ? { pluginsRootRealDir } : {}),
      });

      if (!result.valid) {
        return {
          ok: false,
          valid: false,
          pluginId: result.id,
          permissionsHash: null,
          permissions: null,
          surfaces: [],
          dataSources: [],
          error: result.error,
        };
      }

      return {
        ok: true,
        valid: true,
        pluginId: result.id,
        permissionsHash: result.permissionsHash,
        permissions: result.manifest.permissions,
        surfaces: result.manifest.surfaces,
        dataSources: result.manifest.dataSources,
      };
    },
  );

  // L1: Execute a plugin dataSource once respecting approval/permission boundaries and secret redaction
  ctx.tools.registerTool(
    {
      name: "nous_plugin_test_source",
      description:
        "Execute a plugin dataSource once (enforcing owner approval, command/node/domain allowlists, SSRF checks, and secret redaction) and return status, durationMs, summary, payload, and error.",
      level: "L1",
      group: "plugins",
      inputSchema: {
        type: "object",
        properties: {
          pluginId: {
            type: "string",
            description: "Target plugin ID.",
          },
          sourceId: {
            type: "string",
            description: "Target dataSource ID declared in nous-plugin.json.",
          },
          scopeKey: {
            type: "string",
            description: "Optional scope key (e.g. workstreamId) passed to the dataSource.",
          },
        },
        required: ["pluginId", "sourceId"],
      },
    },
    async (rawArgs) => {
      const parsed = PluginTestSourceMcpInputSchema.safeParse(rawArgs ?? {});
      if (!parsed.success) {
        const msg = parsed.error.issues
          .map((i) => `${i.path.join(".") || "input"}: ${i.message}`)
          .join("; ");
        throw new Error(`INVALID_INPUT: ${msg}`);
      }
      try {
        const res = await ctx.services.plugins.testSource(
          parsed.data.pluginId,
          parsed.data.sourceId,
          {
            ...(parsed.data.scopeKey !== undefined ? { scopeKey: parsed.data.scopeKey } : {}),
            // Agents must never bypass owner approval boundaries via MCP
            allowUnapprovedByAdmin: false,
          },
        );
        return {
          ok: res.ok,
          pluginId: res.pluginId,
          sourceId: res.sourceId,
          scopeKey: res.scopeKey,
          status: res.status,
          durationMs: res.durationMs,
          summary: res.summary,
          payload: res.payload,
          error: res.error,
          fetchedAt: res.fetchedAt,
        };
      } catch (err) {
        if (err instanceof GuardrailError) {
          throw new Error(`${err.code}: ${err.message}`);
        }
        throw err;
      }
    },
  );

  // L1: Rescan pluginsDir and broadcast plugins_updated over /ws/ui
  ctx.tools.registerTool(
    {
      name: "nous_plugin_reload",
      description:
        "Rescan the Hub pluginsDir, reconcile manifest permission hashes, and broadcast plugins_updated over /ws/ui so open surfaces hot-reload.",
      level: "L1",
      group: "plugins",
      inputSchema: {
        type: "object",
        properties: {},
      },
    },
    async (rawArgs) => {
      const parsed = PluginReloadMcpInputSchema.safeParse(rawArgs ?? {});
      if (!parsed.success) {
        const msg = parsed.error.issues
          .map((i) => `${i.path.join(".") || "input"}: ${i.message}`)
          .join("; ");
        throw new Error(`INVALID_INPUT: ${msg}`);
      }
      const res = ctx.services.plugins.reload({ broadcast: true });
      return {
        ok: res.ok,
        pluginsDir: res.pluginsDir,
        reloadedAt: res.reloadedAt,
        counts: summarizeStatusCounts(res.plugins),
        plugins: res.plugins.map((p) => ({
          id: p.id,
          name: p.name,
          version: p.version,
          status: p.status,
          enabled: p.enabled,
          approved: p.approved,
          permissionsHash: p.permissionsHash,
          error: p.error,
        })),
      };
    },
  );
}
