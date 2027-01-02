import { resolve } from "node:path";
import type {
  PluginActionInvokeRequest,
  PluginActionInvokeResponse,
  PluginApproveResponse,
  PluginListResponse,
  PluginReloadResponse,
  PluginSnapshotResponse,
  PluginSourceTestResponse,
  PluginStatePatchResponse,
  PluginSummaryItem,
} from "@nous/protocol";
import { CliError, printOut, type CliContext } from "../cli-helpers.js";

function collectRepeatableOption(value: string, prev: string[] = []): string[] {
  return [...prev, value];
}

export function parsePluginActionArgs(
  rawPairs: readonly string[],
  rawArgsJson?: string,
): Record<string, string> | undefined {
  const args: Record<string, string> = {};

  if (rawArgsJson !== undefined) {
    let parsed: unknown;
    try {
      parsed = JSON.parse(rawArgsJson);
    } catch (err) {
      throw new CliError(
        `Invalid --args-json: ${err instanceof Error ? err.message : String(err)}`,
        { code: "CLI_USAGE_ERROR", exitCode: 2 },
      );
    }
    if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) {
      throw new CliError("Invalid --args-json: expected a JSON object of string values.", {
        code: "CLI_USAGE_ERROR",
        exitCode: 2,
      });
    }
    for (const [k, v] of Object.entries(parsed as Record<string, unknown>)) {
      const trimmedKey = k.trim();
      if (!trimmedKey) {
        throw new CliError("Invalid --args-json: argument keys cannot be empty.", {
          code: "CLI_USAGE_ERROR",
          exitCode: 2,
        });
      }
      if (typeof v !== "string") {
        throw new CliError(
          `Invalid --args-json value for "${k}": expected a string value.`,
          { code: "CLI_USAGE_ERROR", exitCode: 2 },
        );
      }
      args[trimmedKey] = v;
    }
  }

  for (const pair of rawPairs) {
    const eqIdx = pair.indexOf("=");
    if (eqIdx <= 0) {
      throw new CliError(`Invalid --arg "${pair}": expected key=value format.`, {
        code: "CLI_USAGE_ERROR",
        exitCode: 2,
      });
    }
    const key = pair.slice(0, eqIdx).trim();
    const val = pair.slice(eqIdx + 1);
    if (!key) {
      throw new CliError(`Invalid --arg "${pair}": key cannot be empty.`, {
        code: "CLI_USAGE_ERROR",
        exitCode: 2,
      });
    }
    args[key] = val;
  }

  return Object.keys(args).length > 0 ? args : undefined;
}

function formatPluginLine(p: PluginSummaryItem): string {
  const ver = p.version ? `v${p.version}` : "invalid";
  const badges =
    p.summaryBadges.length > 0
      ? ` · ${p.summaryBadges.map((b) => (b.count !== undefined ? `${b.label}:${b.count}` : b.label)).join(", ")}`
      : "";
  const errPart = p.error ? ` — ${p.error}` : "";
  return `${p.id} (${p.name} ${ver}) [${p.status}] · surfaces=${p.surfaces.length} sources=${p.dataSources.length}${badges}${errPart}`;
}

export function registerPluginCommands(ctx: CliContext): void {
  const { program, hubApi } = ctx;

  const pluginsCmd = program
    .command("plugins")
    .alias("plugin")
    .description("Discover, validate, approve, and query Hub plugins");

  pluginsCmd
    .command("list")
    .description("List discovered plugins, approval state, surfaces, and summary badges")
    .action(async () => {
      const g = program.opts<{ json: boolean }>();
      const res = (await hubApi("/api/v1/plugins")) as PluginListResponse;
      if (g.json) {
        printOut(res, true);
        return;
      }
      if (!res.plugins || res.plugins.length === 0) {
        printOut(`No plugins discovered in ${res.pluginsDir}.`, false);
        return;
      }
      printOut(res.plugins.map(formatPluginLine).join("\n"), false);
    });

  pluginsCmd
    .command("validate <dir>")
    .description("Validate a local plugin directory (nous-plugin.json, surface entries, and collector scripts)")
    .action(async (dir: string) => {
      const g = program.opts<{ json: boolean }>();
      const absDir = resolve(dir);
      const { validatePluginDirectory } = await import("@nous/hub");
      const result = validatePluginDirectory(absDir);
      if (!result.valid) {
        const payload = {
          ok: false,
          valid: false,
          pluginDir: absDir,
          pluginId: result.id,
          error: result.error,
        };
        if (g.json) {
          printOut(payload, true);
          process.exitCode = 1;
          return;
        }
        throw new CliError(`Plugin validation failed (${result.id}): ${result.error}`, {
          code: "PLUGIN_INVALID",
          exitCode: 1,
        });
      }
      const payload = {
        ok: true,
        valid: true,
        pluginDir: result.realPluginDir,
        pluginId: result.id,
        name: result.manifest.name,
        version: result.manifest.version,
        permissionsHash: result.permissionsHash,
        permissions: result.manifest.permissions,
        surfaces: result.manifest.surfaces.length,
        dataSources: result.manifest.dataSources.length,
        actions: (result.manifest.actions ?? []).length,
      };
      if (g.json) {
        printOut(payload, true);
        return;
      }
      printOut(
        `Valid plugin "${result.id}" (${result.manifest.name} v${result.manifest.version}) · hash=${result.permissionsHash.slice(0, 12)} · surfaces=${result.manifest.surfaces.length} sources=${result.manifest.dataSources.length}`,
        false,
      );
    });

  pluginsCmd
    .command("reload")
    .description("Rescan the Hub plugins directory and broadcast plugins_updated")
    .action(async () => {
      const g = program.opts<{ json: boolean }>();
      const res = (await hubApi("/api/v1/plugins/reload", {
        method: "POST",
      })) as PluginReloadResponse;
      if (g.json) {
        printOut(res, true);
        return;
      }
      printOut(
        `Reloaded ${res.plugins.length} plugin(s) from ${res.pluginsDir}.`,
        false,
      );
    });

  pluginsCmd
    .command("approve <id>")
    .description("Approve a plugin's current permissions hash (optionally enabling it)")
    .option("--enable", "Also enable the plugin upon approval")
    .option("--no-enable", "Keep the plugin disabled after approval")
    .option("--hash <sha256>", "Optional expected permissionsHash to guard against TOCTOU manifest changes")
    .action(async (id: string, opts) => {
      const g = program.opts<{ json: boolean }>();
      const body: Record<string, unknown> = {};
      if (opts.enable !== undefined) {
        body.enable = Boolean(opts.enable);
      }
      if (opts.hash) {
        body.permissionsHash = String(opts.hash).trim();
      }
      const res = (await hubApi(`/api/v1/plugins/${encodeURIComponent(id)}/approve`, {
        method: "POST",
        body: JSON.stringify(body),
      })) as PluginApproveResponse;
      if (g.json) {
        printOut(res, true);
        return;
      }
      printOut(`Approved plugin: ${formatPluginLine(res.plugin)}`, false);
    });

  pluginsCmd
    .command("enable <id>")
    .description("Enable an approved plugin")
    .action(async (id: string) => {
      const g = program.opts<{ json: boolean }>();
      const res = (await hubApi(`/api/v1/plugins/${encodeURIComponent(id)}/state`, {
        method: "PATCH",
        body: JSON.stringify({ enabled: true }),
      })) as PluginStatePatchResponse;
      if (g.json) {
        printOut(res, true);
        return;
      }
      printOut(`Enabled plugin: ${formatPluginLine(res.plugin)}`, false);
    });

  pluginsCmd
    .command("disable <id>")
    .description("Disable a plugin without revoking its approval")
    .action(async (id: string) => {
      const g = program.opts<{ json: boolean }>();
      const res = (await hubApi(`/api/v1/plugins/${encodeURIComponent(id)}/state`, {
        method: "PATCH",
        body: JSON.stringify({ enabled: false }),
      })) as PluginStatePatchResponse;
      if (g.json) {
        printOut(res, true);
        return;
      }
      printOut(`Disabled plugin: ${formatPluginLine(res.plugin)}`, false);
    });

  pluginsCmd
    .command("test-source <id> <sourceId>")
    .description("Execute a plugin data source once and return its redacted sample payload")
    .option("--scope-key <key>", "Optional scope key for parameterized snapshots")
    .action(async (id: string, sourceId: string, opts) => {
      const g = program.opts<{ json: boolean }>();
      const res = (await hubApi(
        `/api/v1/plugins/${encodeURIComponent(id)}/sources/${encodeURIComponent(sourceId)}/test`,
        {
          method: "POST",
          body: JSON.stringify({
            ...(opts.scopeKey ? { scopeKey: String(opts.scopeKey).trim() } : {}),
          }),
        },
      )) as PluginSourceTestResponse;
      if (g.json) {
        printOut(res, true);
        return;
      }
      if (!res.ok) {
        printOut(`Test failed (${res.durationMs}ms): ${res.error ?? "unknown error"}`, false);
        return;
      }
      printOut(
        `Test succeeded (${res.durationMs}ms):\n${JSON.stringify(res.payload, null, 2)}`,
        false,
      );
    });

  pluginsCmd
    .command("snapshot <id> <sourceId>")
    .description("Read an SWR-cached snapshot for an approved plugin data source")
    .option("--refresh", "Force a synchronous refresh instead of serving stale cache")
    .option("--scope-key <key>", "Optional scope key for parameterized snapshots")
    .action(async (id: string, sourceId: string, opts) => {
      const g = program.opts<{ json: boolean }>();
      const qs = new URLSearchParams();
      if (opts.refresh) qs.set("refresh", "1");
      if (opts.scopeKey) qs.set("scopeKey", String(opts.scopeKey).trim());
      const suffix = qs.toString() ? `?${qs.toString()}` : "";
      const res = (await hubApi(
        `/api/v1/plugins/${encodeURIComponent(id)}/sources/${encodeURIComponent(sourceId)}${suffix}`,
      )) as PluginSnapshotResponse;
      if (g.json) {
        printOut(res, true);
        return;
      }
      printOut(
        `Snapshot ${res.pluginId}/${res.sourceId} [${res.status}, stale=${res.stale}${res.staleReason ? `:${res.staleReason}` : ""}]\n${JSON.stringify(res.payload, null, 2)}`,
        false,
      );
    });

  pluginsCmd
    .command("run-action <id> <actionId>")
    .description("Invoke a declared plugin action (L1 direct execution or L2 owner-approved execution)")
    .option("--arg <key=value>", "Repeatable action argument (key=value; overrides --args-json)", collectRepeatableOption, [])
    .option("--args-json <json>", "Optional JSON object string of string action arguments")
    .option("--approval-id <approvalId>", "Optional approved single-use L2 approvalId")
    .action(async (id: string, actionId: string, opts) => {
      const g = program.opts<{ json: boolean }>();
      const args = parsePluginActionArgs(
        Array.isArray(opts.arg) ? opts.arg : [],
        opts.argsJson !== undefined ? String(opts.argsJson) : undefined,
      );
      const approvalId = opts.approvalId ? String(opts.approvalId).trim() : undefined;
      const body: PluginActionInvokeRequest = {
        ...(args ? { args } : {}),
        ...(approvalId ? { approvalId } : {}),
      };
      const res = (await hubApi(
        `/api/v1/plugins/${encodeURIComponent(id)}/actions/${encodeURIComponent(actionId)}`,
        {
          method: "POST",
          body: JSON.stringify(body),
        },
      )) as PluginActionInvokeResponse;
      if (g.json) {
        printOut(res, true);
        return;
      }
      if (res.status === "pending_approval") {
        const apprId = res.approvalId ?? "<approvalId>";
        const lines = [
          `Action ${res.pluginId}/${res.actionId} [${res.level}] requires owner approval (approvalId: ${apprId}).`,
          ...(res.confirmPrompt ? [`Prompt: ${res.confirmPrompt}`] : []),
          `Approve in Needs You (or POST /api/v1/approvals/${apprId}/resolve) and re-run with --approval-id ${apprId}.`,
        ];
        printOut(lines.join("\n"), false);
        return;
      }
      if (!res.ok) {
        const dur = typeof res.durationMs === "number" ? ` (${res.durationMs}ms)` : "";
        printOut(
          `Action ${res.pluginId}/${res.actionId} [${res.level}] failed${dur}: ${res.error ?? "unknown error"}`,
          false,
        );
        return;
      }
      const dur = typeof res.durationMs === "number" ? ` (${res.durationMs}ms)` : "";
      printOut(
        `Action ${res.pluginId}/${res.actionId} [${res.level}] succeeded${dur}:\n${JSON.stringify(res.payload ?? null, null, 2)}`,
        false,
      );
    });
}
