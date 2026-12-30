import { readFileSync } from "node:fs";
import {
  parseBoundedIntOption,
  parseDelayDurationSeconds,
  printOut,
  type CliContext,
} from "../cli-helpers.js";
import { normalizeRemotePathInput } from "../profile-lite.js";

export function registerCronOpsCommands(ctx: CliContext): void {
  const { program, hubApi } = ctx;

  const cronCmd = program.command("cron").description("Manage Hub scheduled cron jobs and one-shot wakeups");
  cronCmd
    .command("list")
    .option("--mode <mode>", "Filter by schedule mode (recurring|once)")
    .option("--session <sessionId>", "Filter by target session ID")
    .option("--bot <botId>", "Filter by Bot ID")
    .option("--active", "Only show active pending jobs")
    .option("--include-completed", "Include already fired or cancelled one-shot wakeups (with audit metadata)")
    .action(async (opts) => {
      const g = program.opts<{ hub: string; json: boolean }>();
      const qs = new URLSearchParams();
      if (opts.mode) qs.set("mode", String(opts.mode));
      if (opts.session) qs.set("sessionId", String(opts.session));
      if (opts.bot) qs.set("botId", String(opts.bot));
      if (opts.active) qs.set("activeOnly", "true");
      if (opts.includeCompleted) qs.set("includeCompleted", "true");
      const suffix = qs.toString() ? `?${qs.toString()}` : "";
      printOut(await hubApi(`/api/v1/cron${suffix}`), g.json);
    });
  cronCmd
    .command("add")
    .requiredOption("--name <name>")
    .option("--expr <cronExpr>", "5-field cron expression (required for recurring mode; UTC unless --timezone is specified)")
    .option("--kind <kind>", "turn|compaction|webhook_ping", "turn")
    .option("--timezone <iana>", "Optional IANA timezone (e.g. Asia/Shanghai, America/Los_Angeles)")
    .option("--once", "Create a one-shot delayed wakeup instead of a recurring cron job")
    .option("--in <duration>", "Relative delay for --once mode (e.g. 30s, 5m, 2h, 1d)")
    .option("--at <iso>", "Absolute ISO-8601 timestamp for --once mode")
    .option("--session <sessionId>", "Optional target session ID to resume when firing")
    .option("--auto-delete", "Automatically delete the one-shot wakeup row after firing")
    .option("--bot <botId>")
    .option("--cwd <dir>")
    .option("--prompt <text>")
    .action(async (opts) => {
      const g = program.opts<{ hub: string; json: boolean }>();
      const isOnce = Boolean(opts.once || opts.in || opts.at);
      const body: Record<string, unknown> = {
        name: opts.name,
        kind: opts.kind ?? "turn",
        ...(opts.bot ? { botId: opts.bot } : {}),
        ...(opts.session ? { sessionId: opts.session } : {}),
        ...(opts.cwd ? { cwd: normalizeRemotePathInput(opts.cwd) } : {}),
        ...(opts.prompt !== undefined ? { prompt: opts.prompt } : {}),
      };
      if (isOnce) {
        if (Boolean(opts.in) === Boolean(opts.at)) {
          throw new Error("One-shot mode (--once) requires exactly one of --in <duration> or --at <ISO-8601>");
        }
        body.mode = "once";
        if (opts.in) {
          body.delaySeconds = parseDelayDurationSeconds(String(opts.in));
        } else {
          body.runAt = String(opts.at).trim();
        }
        if (opts.autoDelete) {
          body.autoDelete = true;
        }
      } else {
        if (!opts.expr) {
          throw new Error("Recurring cron jobs require --expr <cronExpr> (or pass --once --in|--at)");
        }
        body.mode = "recurring";
        body.cronExpr = opts.expr;
        if (opts.timezone) body.timezone = opts.timezone;
      }
      printOut(
        await hubApi("/api/v1/cron", {
          method: "POST",
          body: JSON.stringify(body),
        }),
        g.json,
      );
    });
  cronCmd
    .command("update <id>")
    .description("Update an existing cron job (schedule, timezone, prompt, cwd, bot, enabled state)")
    .option("--name <name>")
    .option("--expr <cronExpr>", "5-field cron expression")
    .option("--timezone <iana>", "IANA timezone (pass empty string to reset to UTC)")
    .option("--bot <botId>")
    .option("--cwd <dir>")
    .option("--prompt <text>")
    .option("--enable", "Enable the cron job")
    .option("--disable", "Disable the cron job")
    .action(async (id: string, opts) => {
      const g = program.opts<{ hub: string; json: boolean }>();
      const patch: Record<string, unknown> = {};
      if (opts.name !== undefined) patch.name = opts.name;
      if (opts.expr !== undefined) patch.cronExpr = opts.expr;
      if (opts.timezone !== undefined) patch.timezone = opts.timezone === "" ? null : opts.timezone;
      if (opts.bot !== undefined) patch.botId = opts.bot;
      if (opts.cwd !== undefined) patch.cwd = normalizeRemotePathInput(opts.cwd);
      if (opts.prompt !== undefined) patch.prompt = opts.prompt;
      if (opts.enable) patch.enabled = true;
      if (opts.disable) patch.enabled = false;
      printOut(
        await hubApi(`/api/v1/cron/${encodeURIComponent(id)}`, {
          method: "PATCH",
          body: JSON.stringify(patch),
        }),
        g.json,
      );
    });
  cronCmd
    .command("preview")
    .description("Validate a 5-field cron expression and preview its next upcoming fire times")
    .requiredOption("--expr <cronExpr>", "5-field cron expression")
    .option("--timezone <iana>", "Optional IANA timezone (default UTC)")
    .option("--count <n>", "Number of upcoming fire times (1..20)", "5")
    .action(async (opts) => {
      const g = program.opts<{ hub: string; json: boolean }>();
      const qs = new URLSearchParams();
      qs.set("expr", String(opts.expr));
      if (opts.timezone) qs.set("timezone", String(opts.timezone));
      if (opts.count !== undefined) {
        qs.set("count", String(parseBoundedIntOption(opts.count, "--count", 1, 20)));
      }
      printOut(await hubApi(`/api/v1/cron/preview?${qs.toString()}`), g.json);
    });
  cronCmd
    .command("runs <id>")
    .description("List recent execution history runs for a Cron job")
    .option("--limit <n>", "Max history entries to return (1..100)", "20")
    .action(async (id: string, opts) => {
      const g = program.opts<{ hub: string; json: boolean }>();
      const qs = new URLSearchParams();
      if (opts.limit !== undefined) {
        qs.set("limit", String(parseBoundedIntOption(opts.limit, "--limit", 1, 100)));
      }
      const suffix = qs.toString() ? `?${qs.toString()}` : "";
      printOut(await hubApi(`/api/v1/cron/${encodeURIComponent(id)}/runs${suffix}`), g.json);
    });
  cronCmd
    .command("run <id>")
    .description("Manually trigger a Cron job immediately")
    .action(async (id: string) => {
      const g = program.opts<{ json: boolean }>();
      printOut(await hubApi(`/api/v1/cron/${encodeURIComponent(id)}/run`, { method: "POST" }), g.json);
    });
  cronCmd
    .command("cancel <id>")
    .description("Cancel a pending one-shot wakeup with optional audit reason (and notify target session)")
    .option("--reason <text>", "Optional concise reason for cancelling this wakeup (max 500 chars)")
    .option("--session <sessionId>", "Optional caller session ID for cancellation audit attribution")
    .action(async (id: string, opts) => {
      const g = program.opts<{ hub: string; json: boolean }>();
      const body: Record<string, unknown> = {};
      if (opts.reason !== undefined) body.reason = String(opts.reason);
      if (opts.session !== undefined) body.sessionId = String(opts.session);
      printOut(
        await hubApi(`/api/v1/cron/${encodeURIComponent(id)}/cancel`, {
          method: "POST",
          body: JSON.stringify(body),
        }),
        g.json,
      );
    });
  cronCmd.command("tick").action(async () => {
    const g = program.opts<{ hub: string; json: boolean }>();
    printOut(await hubApi("/api/v1/cron/tick", { method: "POST" }), g.json);
  });
  cronCmd.command("delete <id>").action(async (id: string) => {
    const g = program.opts<{ hub: string; json: boolean }>();
    printOut(await hubApi(`/api/v1/cron/${encodeURIComponent(id)}`, { method: "DELETE" }), g.json);
  });
  const providersCmd = program.command("providers").description("Inspect available ACP providers, model catalogs, and circuit-breaker health");
  providersCmd.command("models").action(async () => {
    const g = program.opts<{ json: boolean }>();
    printOut(await hubApi("/api/v1/providers/models"), g.json);
  });
  providersCmd
    .command("health")
    .description("Inspect per-(node, provider, model) circuit-breaker status or manually reset tripped circuits")
    .option("--node <nodeId>", "Filter/reset by Node ID")
    .option("--provider <provider>", "Filter/reset by Provider ID")
    .option("--model <model>", "Filter/reset by Model ID")
    .option("--reset", "Reset matching circuit breakers back to closed", false)
    .action(async (opts) => {
      const g = program.opts<{ json: boolean }>();
      if (opts.reset) {
        const body: Record<string, string> = {};
        if (opts.node) body.nodeId = String(opts.node);
        if (opts.provider) body.provider = String(opts.provider);
        if (opts.model) body.model = String(opts.model);
        printOut(
          await hubApi("/api/v1/providers/health/reset", {
            method: "POST",
            body: JSON.stringify(body),
          }),
          g.json,
        );
        return;
      }
      const qs = new URLSearchParams();
      if (opts.node) qs.set("nodeId", String(opts.node));
      if (opts.provider) qs.set("provider", String(opts.provider));
      if (opts.model) qs.set("model", String(opts.model));
      const suffix = qs.toString() ? `?${qs.toString()}` : "";
      printOut(await hubApi(`/api/v1/providers/health${suffix}`), g.json);
    });
  providersCmd
    .command("quota")
    .description("Inspect account-safe provider plan quota windows & reset timers across nodes")
    .option("--node <nodeId>", "Filter/refresh by Node ID")
    .option(
      "--provider <name>",
      "Filter/refresh by Provider (antigravity|codex|claude, or custom quota provider ID)",
    )
    .option("--refresh", "Trigger an on-demand quota refresh before returning snapshots", false)
    .action(async (opts) => {
      const g = program.opts<{ json: boolean }>();
      if (opts.refresh) {
        const body: Record<string, unknown> = { force: true };
        if (opts.node) body.nodeId = String(opts.node);
        if (opts.provider) body.provider = String(opts.provider);
        printOut(
          await hubApi("/api/v1/providers/quota/refresh", {
            method: "POST",
            body: JSON.stringify(body),
          }),
          g.json,
        );
        return;
      }
      const qs = new URLSearchParams();
      if (opts.node) qs.set("nodeId", String(opts.node));
      if (opts.provider) qs.set("provider", String(opts.provider));
      const suffix = qs.toString() ? `?${qs.toString()}` : "";
      printOut(await hubApi(`/api/v1/providers/quota${suffix}`), g.json);
    });
  const customQuotaCmd = providersCmd
    .command("custom-quota")
    .alias("quota-custom")
    .description("Manage and test generic custom quota providers (HTTP JSON & local command)");
  customQuotaCmd
    .command("list")
    .description("List configured custom quota providers (sensitive headers & token paths redacted)")
    .action(async () => {
      const g = program.opts<{ json: boolean }>();
      printOut(await hubApi("/api/v1/cli-quota/custom-providers"), g.json);
    });
  customQuotaCmd
    .command("upsert")
    .alias("set")
    .description("Create or update a generic custom quota provider (http_json or command)")
    .option("--file <jsonPath>", "Load full custom provider JSON config from a local file")
    .option("--id <id>", "Unique lowercase provider slug (e.g. gateway-pool)")
    .option("--name <displayName>", "Display name shown in ProviderQuotaPopover")
    .option("--kind <kind>", "Adapter kind (http_json|command)")
    .option("--scope <scope>", "Execution scope (hub|node)", "hub")
    .option("--node <nodeId>", "Target Node ID (required when --scope node)")
    .option("--disabled", "Create/update provider in disabled state", false)
    .option("--timeout-ms <ms>", "Probe timeout in milliseconds (1000..60000)")
    .option("--url <httpUrl>", "HTTP(S) endpoint URL (kind=http_json)")
    .option("--method <method>", "HTTP method (GET|POST)")
    .option(
      "--header <keyValue>",
      "Custom HTTP header Key=Value (repeatable; sensitive headers redacted in responses)",
      (val: string, prev: string[]) => [...prev, val],
      [] as string[],
    )
    .option("--body <raw>", "Optional request body string (kind=http_json, method=POST)")
    .option("--auth-type <type>", "HTTP auth mode (none|bearer_file|header_file)")
    .option("--auth-header <headerName>", "Header name for --auth-type header_file")
    .option("--token-file <absPath>", "Path to token file read strictly in-memory on executing host")
    .option("--format <fmt>", "HTTP JSON response format (nous_v1|mapped)")
    .option("--field-map <json>", "Declarative JSON dot-path fieldMap for --format mapped")
    .option("--command <binOrPath>", "Executable name or path (kind=command, shell: false)")
    .option(
      "--arg <value>",
      "Command argument (repeatable; never pass secrets in argv)",
      (val: string, prev: string[]) => [...prev, val],
      [] as string[],
    )
    .option("--args <jsonArray>", "Command args as JSON array string (alternative to repeatable --arg)")
    .action(async (opts) => {
      const g = program.opts<{ json: boolean }>();
      let payload: Record<string, unknown> = {};
      if (opts.file) {
        const rawText = readFileSync(String(opts.file), "utf-8");
        const parsed = JSON.parse(rawText) as unknown;
        if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) {
          throw new Error("--file must contain a JSON object");
        }
        payload = { ...(parsed as Record<string, unknown>) };
      }

      if (opts.id) payload.id = String(opts.id).trim();
      if (opts.name) payload.displayName = String(opts.name).trim();
      if (opts.kind) payload.kind = String(opts.kind).trim();
      if (opts.scope && (payload.scope === undefined || opts.scope !== "hub")) {
        payload.scope = String(opts.scope).trim();
      } else if (payload.scope === undefined) {
        payload.scope = "hub";
      }
      if (opts.node) payload.nodeId = String(opts.node).trim();
      if (opts.disabled) {
        payload.enabled = false;
      } else if (payload.enabled === undefined) {
        payload.enabled = true;
      }
      if (opts.timeoutMs !== undefined) {
        payload.timeoutMs = parseBoundedIntOption(opts.timeoutMs, "--timeout-ms", 1_000, 60_000);
      }

      if (payload.kind === "http_json") {
        if (opts.url) payload.url = String(opts.url).trim();
        if (opts.method) payload.method = String(opts.method).trim().toUpperCase();
        if (opts.body !== undefined) payload.body = String(opts.body);
        if (Array.isArray(opts.header) && opts.header.length > 0) {
          const hdrs: Record<string, string> =
            payload.headers && typeof payload.headers === "object" && !Array.isArray(payload.headers)
              ? { ...(payload.headers as Record<string, string>) }
              : {};
          for (const entry of opts.header as string[]) {
            const eq = entry.indexOf("=");
            if (eq <= 0) {
              throw new Error(`Invalid --header "${entry}": expected Key=Value`);
            }
            hdrs[entry.slice(0, eq).trim()] = entry.slice(eq + 1);
          }
          payload.headers = hdrs;
        }
        if (opts.authType || opts.authHeader || opts.tokenFile) {
          const prevAuth =
            payload.auth && typeof payload.auth === "object" && !Array.isArray(payload.auth)
              ? { ...(payload.auth as Record<string, unknown>) }
              : {};
          if (opts.authType) prevAuth.type = String(opts.authType).trim();
          if (opts.authHeader) prevAuth.headerName = String(opts.authHeader).trim();
          if (opts.tokenFile) prevAuth.tokenFilePath = String(opts.tokenFile).trim();
          payload.auth = prevAuth;
        }
        if (opts.format) payload.responseFormat = String(opts.format).trim();
        if (opts.fieldMap) {
          const parsedMap = JSON.parse(String(opts.fieldMap)) as unknown;
          if (!parsedMap || typeof parsedMap !== "object" || Array.isArray(parsedMap)) {
            throw new Error("--field-map must be a JSON object");
          }
          payload.fieldMap = parsedMap;
        }
      } else if (payload.kind === "command") {
        if (opts.command) payload.command = String(opts.command).trim();
        if (opts.args) {
          const parsedArgs = JSON.parse(String(opts.args)) as unknown;
          if (!Array.isArray(parsedArgs) || !parsedArgs.every((a) => typeof a === "string")) {
            throw new Error("--args must be a JSON array of strings");
          }
          payload.args = parsedArgs;
        } else if (Array.isArray(opts.arg) && opts.arg.length > 0) {
          payload.args = opts.arg.map((a: unknown) => String(a));
        }
      }

      printOut(
        await hubApi("/api/v1/cli-quota/custom-providers", {
          method: "PUT",
          body: JSON.stringify(payload),
        }),
        g.json,
      );
    });
  customQuotaCmd
    .command("delete <id>")
    .description("Delete a configured custom quota provider by ID")
    .action(async (id: string) => {
      const g = program.opts<{ json: boolean }>();
      printOut(
        await hubApi(`/api/v1/cli-quota/custom-providers/${encodeURIComponent(id)}`, {
          method: "DELETE",
        }),
        g.json,
      );
    });
  customQuotaCmd
    .command("test <id>")
    .description("Run an immediate live probe against a configured custom quota provider")
    .action(async (id: string) => {
      const g = program.opts<{ json: boolean }>();
      printOut(
        await hubApi(`/api/v1/cli-quota/custom-providers/${encodeURIComponent(id)}/test`, {
          method: "POST",
        }),
        g.json,
      );
    });
  const updatesCmd = program.command("updates").description("Check Hub-proxied Nous release updates");
  updatesCmd
    .command("latest")
    .option("--force", "Bypass Hub 10-minute manifest cache", false)
    .option("--endpoint <url>", "Optional custom intranet update manifest URL (http/https)")
    .action(async (opts) => {
      const g = program.opts<{ json: boolean }>();
      const qs = new URLSearchParams();
      if (opts.force) qs.set("force", "1");
      if (opts.endpoint) qs.set("endpoint", String(opts.endpoint));
      const suffix = qs.toString() ? `?${qs.toString()}` : "";
      printOut(await hubApi(`/api/v1/updates/latest${suffix}`), g.json);
    });
  const tracesCmd = program
    .command("traces")
    .alias("trace")
    .description("Inspect full-tree multi-Bot collaboration topology, FinOps token quadrants, and anomalies");
  tracesCmd
    .command("get <rootSessionId>")
    .description("Fetch the full collaboration & FinOps trace for a task tree (accepts any session in the tree)")
    .action(async (rootSessionId: string) => {
      const g = program.opts<{ hub: string; json: boolean }>();
      printOut(await hubApi(`/api/v1/traces/${encodeURIComponent(rootSessionId)}`), g.json);
    });
  const buildObservatoryQuery = (opts: { range?: string; bot?: string }) => {
    const qs = new URLSearchParams();
    if (opts.range) qs.set("range", String(opts.range));
    if (opts.bot) qs.set("botId", String(opts.bot));
    const encoded = qs.toString();
    return encoded ? `/api/v1/observatory?${encoded}` : "/api/v1/observatory";
  };
  const obsCmd = program
    .command("observatory")
    .description("Read direct Hub SQLite telemetry and compact cold data")
    .option("--range <range>", "Time range filter: today|24h|7d|30d|all")
    .option("--bot <botId>", "Filter telemetry by Bot ID or name")
    .action(async (opts) => {
      const g = program.opts<{ hub: string; json: boolean }>();
      printOut(await hubApi(buildObservatoryQuery(opts)), g.json);
    });
  obsCmd
    .command("status")
    .option("--range <range>", "Time range filter: today|24h|7d|30d|all")
    .option("--bot <botId>", "Filter telemetry by Bot ID or name")
    .action(async (opts) => {
      const g = program.opts<{ hub: string; json: boolean }>();
      const parentOpts = obsCmd.opts<{ range?: string; bot?: string }>();
      printOut(
        await hubApi(
          buildObservatoryQuery({
            range: opts.range ?? parentOpts.range,
            bot: opts.bot ?? parentOpts.bot,
          }),
        ),
        g.json,
      );
    });
  obsCmd
    .command("compact")
    .option("--days <days>", "Archive tool outputs older than N days", "30")
    .action(async (opts) => {
      const g = program.opts<{ hub: string; json: boolean }>();
      printOut(
        await hubApi("/api/v1/observatory/compact", {
          method: "POST",
          body: JSON.stringify({
            olderThanDays: parseBoundedIntOption(opts.days, "--days", 0, 36_500),
          }),
        }),
        g.json,
      );
    });
  obsCmd
    .command("anomalies")
    .description("List or scan native AgentOps runtime anomalies")
    .option("--status <status>", "Filter by status: open|acknowledged|resolved|dismissed|all")
    .option("--severity <severity>", "Filter by severity: info|warning|critical")
    .option("--kind <kind>", "Filter by anomaly kind (e.g. TOOL_ERROR_LOOP, CACHE_COLLAPSE)")
    .option("--bot <botId>", "Filter by Bot ID or name")
    .option("--session <sessionId>", "Filter by Session ID")
    .option("--window-hours <hours>", "Lookback window in hours")
    .option("--limit <n>", "Max anomalies to return")
    .option("--scan", "Trigger an on-demand SQLite anomaly scan first", false)
    .option("--auto-distill", "With --scan, automatically distill trajectory friction drafts (respects L0 & dedup)", false)
    .action(async (opts) => {
      const g = program.opts<{ hub: string; json: boolean }>();
      const parentOpts = obsCmd.opts<{ bot?: string }>();
      const botId = opts.bot ?? parentOpts.bot;
      const windowHours =
        opts.windowHours !== undefined
          ? parseBoundedIntOption(opts.windowHours, "--window-hours", 1, 8760)
          : undefined;

      let scanReceipt: Record<string, unknown> | undefined;
      if (opts.scan) {
        const scanBody: Record<string, unknown> = {
          ...(opts.session ? { sessionId: String(opts.session) } : {}),
          ...(botId ? { botId: String(botId) } : {}),
          ...(windowHours !== undefined && Number.isFinite(windowHours) ? { windowHours } : {}),
          ...(opts.autoDistill ? { autoDistill: true } : {}),
        };
        const res = (await hubApi("/api/v1/observatory/anomalies/scan", {
          method: "POST",
          body: JSON.stringify(scanBody),
        })) as Record<string, unknown>;
        if (!opts.status && !opts.severity && !opts.kind && !opts.limit) {
          printOut(res, g.json);
          return;
        }
        scanReceipt = {
          scannedSessions: res.scannedSessions,
          detectedCount: res.detectedCount,
          createdCount: Array.isArray(res.created) ? res.created.length : 0,
          updatedCount: Array.isArray(res.updated) ? res.updated.length : 0,
          autoResolvedCount: Array.isArray(res.autoResolved) ? res.autoResolved.length : 0,
        };
      }

      const qs = new URLSearchParams();
      if (opts.status) qs.set("status", String(opts.status));
      if (opts.severity) qs.set("severity", String(opts.severity));
      if (opts.kind) qs.set("kind", String(opts.kind));
      if (botId) qs.set("botId", String(botId));
      if (opts.session) qs.set("sessionId", String(opts.session));
      if (windowHours !== undefined && Number.isFinite(windowHours)) {
        qs.set("windowHours", String(windowHours));
      }
      if (opts.limit !== undefined) {
        qs.set("limit", String(parseBoundedIntOption(opts.limit, "--limit", 1, 500)));
      }
      const suffix = qs.toString() ? `?${qs.toString()}` : "";
      const listRes = (await hubApi(`/api/v1/observatory/anomalies${suffix}`)) as Record<
        string,
        unknown
      >;
      printOut(scanReceipt ? { ...listRes, scan: scanReceipt } : listRes, g.json);
    });
  obsCmd
    .command("anomaly-status <id>")
    .description("Update an AgentOps anomaly triage status")
    .requiredOption("--status <status>", "Target status: open|acknowledged|resolved|dismissed")
    .action(async (id: string, opts) => {
      const g = program.opts<{ hub: string; json: boolean }>();
      printOut(
        await hubApi(`/api/v1/observatory/anomalies/${encodeURIComponent(id)}/status`, {
          method: "POST",
          body: JSON.stringify({ status: String(opts.status) }),
        }),
        g.json,
      );
    });
}
