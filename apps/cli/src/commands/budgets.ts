import { CliError, parseFiniteNumberOption, printOut, type CliContext } from "../cli-helpers.js";

const VALID_BUDGET_SCOPES = ["global", "bot", "workstream"] as const;
const VALID_BUDGET_WINDOWS = ["daily", "monthly"] as const;
const VALID_BUDGET_ACTIONS = ["warn", "escalate_l2", "block"] as const;

function parseBudgetEnum<T extends readonly string[]>(
  raw: string,
  flagName: string,
  allowed: T,
): T[number] {
  const clean = String(raw).trim();
  if ((allowed as readonly string[]).includes(clean)) {
    return clean as T[number];
  }
  throw new CliError(`Invalid ${flagName} "${raw}": expected ${allowed.join("|")}.`, {
    code: "CLI_USAGE_ERROR",
    exitCode: 2,
  });
}

interface BudgetStatusItemDto {
  id: string;
  scopeType: string;
  scopeId: string | null;
  scopeLabel?: string | null;
  window: string;
  softWarnUsd: number | null;
  hardLimitUsd: number | null;
  action: string;
  enabled: boolean;
  currentSpendUsd: number;
  softWarnReached: boolean;
  hardLimitReached: boolean;
  utilizationPct: number | null;
}

interface BudgetStatusResponseDto {
  generatedAt: number;
  totalDailySpendUsd: number;
  totalMonthlySpendUsd: number;
  budgets: BudgetStatusItemDto[];
}

function formatBudgetTable(res: BudgetStatusResponseDto): string {
  const lines: string[] = [
    `USD Spend Summary — Today (UTC): $${res.totalDailySpendUsd.toFixed(4)} | Month (UTC): $${res.totalMonthlySpendUsd.toFixed(4)}`,
  ];
  if (!res.budgets || res.budgets.length === 0) {
    lines.push("No cost budgets configured.");
    return lines.join("\n");
  }
  lines.push("");
  for (const b of res.budgets) {
    const scope = b.scopeType === "global" ? "global" : `${b.scopeType}:${b.scopeLabel ?? b.scopeId ?? ""}`;
    const soft = b.softWarnUsd !== null ? `$${b.softWarnUsd.toFixed(2)}` : "-";
    const hard = b.hardLimitUsd !== null ? `$${b.hardLimitUsd.toFixed(2)}` : "-";
    const pct = b.utilizationPct !== null ? `${b.utilizationPct.toFixed(1)}%` : "-";
    const state = !b.enabled
      ? "DISABLED"
      : b.hardLimitReached
        ? "HARD_LIMIT"
        : b.softWarnReached
          ? "SOFT_WARN"
          : "OK";
    lines.push(
      `[${b.id}] ${scope} (${b.window}, action=${b.action}) — $${b.currentSpendUsd.toFixed(4)} | soft=${soft} hard=${hard} (${pct}) [${state}]`,
    );
  }
  return lines.join("\n");
}

export function registerBudgetCommands(ctx: CliContext): void {
  const { program, hubApi } = ctx;

  const budgetCmd = program
    .command("budget")
    .alias("budgets")
    .description("Manage UTC daily/monthly USD cost budgets and inspect live spend status");

  budgetCmd
    .command("list")
    .description("List configured USD cost budgets")
    .option("--scope <scopeType>", "Filter by scopeType: global|bot|workstream")
    .option("--scope-id <scopeId>", "Filter by botId or workstreamId")
    .option("--enabled-only", "Only list enabled budgets", false)
    .action(async (opts) => {
      const g = program.opts<{ json: boolean }>();
      const qs = new URLSearchParams();
      if (opts.scope !== undefined) {
        qs.set("scopeType", parseBudgetEnum(opts.scope, "--scope", VALID_BUDGET_SCOPES));
      }
      if (opts.scopeId) qs.set("scopeId", String(opts.scopeId).trim());
      if (opts.enabledOnly) qs.set("enabledOnly", "true");
      const suffix = qs.toString() ? `?${qs.toString()}` : "";
      const res = (await hubApi(`/api/v1/budgets${suffix}`)) as {
        budgets: Array<{
          id: string;
          scopeType: string;
          scopeId: string | null;
          window: string;
          softWarnUsd: number | null;
          hardLimitUsd: number | null;
          action: string;
          enabled: boolean;
        }>;
      };
      if (g.json) {
        printOut(res, true);
        return;
      }
      if (!res.budgets || res.budgets.length === 0) {
        console.log("No cost budgets configured.");
        return;
      }
      for (const b of res.budgets) {
        const scope = b.scopeType === "global" ? "global" : `${b.scopeType}:${b.scopeId ?? ""}`;
        console.log(
          `[${b.id}] ${scope} window=${b.window} soft=${b.softWarnUsd ?? "-"} hard=${b.hardLimitUsd ?? "-"} action=${b.action} enabled=${b.enabled}`,
        );
      }
    });

  budgetCmd
    .command("status")
    .description("Inspect current UTC daily/monthly USD spend against configured budget thresholds")
    .action(async () => {
      const g = program.opts<{ json: boolean }>();
      const res = (await hubApi("/api/v1/budgets/status")) as BudgetStatusResponseDto;
      if (g.json) {
        printOut(res, true);
      } else {
        console.log(formatBudgetTable(res));
      }
    });

  budgetCmd
    .command("set")
    .description("Create a new USD cost budget or update an existing budget by --id")
    .option("--id <budgetId>", "Existing budget ID to update (omit to create a new budget)")
    .option("--scope <scopeType>", "Scope type: global|bot|workstream (default: global on create)")
    .option("--scope-id <scopeId>", "Bot ID/name or Workstream ID (required when scope != global)")
    .option("--window <window>", "UTC window: daily|monthly (default: daily on create)")
    .option("--soft-warn <usd>", "Soft warning threshold in USD")
    .option("--hard-limit <usd>", "Hard limit threshold in USD")
    .option("--action <action>", "Action on hard limit: warn|escalate_l2|block (default: warn on create)")
    .option("--disable", "Create/update as disabled", false)
    .option("--enable", "Explicitly enable budget", false)
    .action(async (opts) => {
      const g = program.opts<{ json: boolean }>();
      if (opts.enable && opts.disable) {
        throw new CliError("Cannot pass both --enable and --disable together.", {
          code: "CLI_USAGE_ERROR",
          exitCode: 2,
        });
      }

      const softWarnUsd =
        opts.softWarn !== undefined ? parseFiniteNumberOption(opts.softWarn, "--soft-warn") : undefined;
      const hardLimitUsd =
        opts.hardLimit !== undefined ? parseFiniteNumberOption(opts.hardLimit, "--hard-limit") : undefined;
      if (softWarnUsd !== undefined && softWarnUsd < 0) {
        throw new CliError(`Invalid --soft-warn "${opts.softWarn}": must be >= 0.`, {
          code: "CLI_USAGE_ERROR",
          exitCode: 2,
        });
      }
      if (hardLimitUsd !== undefined && hardLimitUsd < 0) {
        throw new CliError(`Invalid --hard-limit "${opts.hardLimit}": must be >= 0.`, {
          code: "CLI_USAGE_ERROR",
          exitCode: 2,
        });
      }

      const parsedWindow =
        opts.window !== undefined
          ? parseBudgetEnum(opts.window, "--window", VALID_BUDGET_WINDOWS)
          : undefined;
      const parsedAction =
        opts.action !== undefined
          ? parseBudgetEnum(opts.action, "--action", VALID_BUDGET_ACTIONS)
          : undefined;

      if (opts.id) {
        const patch: Record<string, unknown> = {};
        if (parsedWindow !== undefined) patch.window = parsedWindow;
        if (softWarnUsd !== undefined) patch.softWarnUsd = softWarnUsd;
        if (hardLimitUsd !== undefined) patch.hardLimitUsd = hardLimitUsd;
        if (parsedAction !== undefined) patch.action = parsedAction;
        if (opts.disable) patch.enabled = false;
        if (opts.enable) patch.enabled = true;
        const res = await hubApi(`/api/v1/budgets/${encodeURIComponent(String(opts.id).trim())}`, {
          method: "PATCH",
          body: JSON.stringify(patch),
        });
        printOut(res, g.json);
        return;
      }

      const scopeType =
        opts.scope !== undefined
          ? parseBudgetEnum(opts.scope, "--scope", VALID_BUDGET_SCOPES)
          : "global";
      if (scopeType !== "global" && !opts.scopeId?.trim()) {
        throw new CliError(`--scope-id is required when --scope is "${scopeType}".`, {
          code: "CLI_USAGE_ERROR",
          exitCode: 2,
        });
      }
      const body: Record<string, unknown> = {
        scopeType,
        ...(scopeType !== "global" && opts.scopeId ? { scopeId: String(opts.scopeId).trim() } : {}),
        window: parsedWindow ?? "daily",
        ...(softWarnUsd !== undefined ? { softWarnUsd } : {}),
        ...(hardLimitUsd !== undefined ? { hardLimitUsd } : {}),
        action: parsedAction ?? "warn",
        enabled: opts.disable ? false : true,
      };
      const res = await hubApi("/api/v1/budgets", {
        method: "POST",
        body: JSON.stringify(body),
      });
      printOut(res, g.json);
    });

  budgetCmd
    .command("delete <id>")
    .description("Delete a configured USD cost budget by ID")
    .action(async (id: string) => {
      const g = program.opts<{ json: boolean }>();
      const res = await hubApi(`/api/v1/budgets/${encodeURIComponent(id)}`, {
        method: "DELETE",
      });
      printOut(res, g.json);
    });
}
