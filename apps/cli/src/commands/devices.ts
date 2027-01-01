import {
  CliError,
  parseBoundedIntOption,
  parseClientDeviceScopesCsv,
  printOut,
  type CliContext,
} from "../cli-helpers.js";

/**
 * Registers `nous devices` subcommands:
 * - `nous devices list [--status all|active|revoked]`
 * - `nous devices pair-ticket [--ttl <15..300>] [--hub-name <name>] [--scopes <csv>]`
 * - `nous devices update <deviceId> [--label <name>] [--scopes <csv>]`
 * - `nous devices revoke <deviceId>`
 * - `nous devices rotate-token --device <deviceId>`
 * - `nous devices mute-session --device <deviceId> --session <sessionId> [--unmute]`
 */
export function registerDevicesCommands(ctx: CliContext): void {
  const { program, hubApi } = ctx;

  const devicesCmd = program
    .command("devices")
    .description("Manage QR-paired mobile/desktop client devices and one-time pairing tickets");

  devicesCmd
    .command("list")
    .description("List paired client devices")
    .option("--status <status>", "Filter by status: all | active | revoked", "all")
    .action(async (opts) => {
      const g = program.opts<{ json: boolean }>();
      const qs = new URLSearchParams();
      if (opts.status) qs.set("status", String(opts.status).trim());
      const res = await hubApi(`/api/v1/devices?${qs.toString()}`);
      printOut(res, g.json);
    });

  devicesCmd
    .command("pair-ticket")
    .description("Issue a short-lived one-time QR pairing ticket (default 60s TTL)")
    .option("--ttl <seconds>", "Ticket TTL in seconds (15..300)", "60")
    .option("--hub-name <name>", "Optional display name embedded in the QR payload")
    .option("--scopes <csv>", "Comma-separated device scopes (full,read_only,admin)", "full")
    .action(async (opts) => {
      const g = program.opts<{ json: boolean }>();
      const ttlSec = parseBoundedIntOption(opts.ttl, "--ttl", 15, 300);
      const scopes = parseClientDeviceScopesCsv(String(opts.scopes ?? "full"), "--scopes");
      const body: Record<string, unknown> = {
        ttlSec,
        scopes,
        ...(opts.hubName ? { hubName: String(opts.hubName).trim() } : {}),
      };
      const res = await hubApi("/api/v1/devices/pairing-tickets", {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify(body),
      });
      printOut(res, g.json);
    });

  devicesCmd
    .command("update <deviceId>")
    .description("Update a paired device's label and/or scopes (scopes require admin)")
    .option("--label <name>", "Updated human-readable device label")
    .option("--scopes <csv>", "Comma-separated device scopes (read_only,full,admin)")
    .action(async (deviceId: string, opts) => {
      const g = program.opts<{ json: boolean }>();
      const body: Record<string, unknown> = {};
      if (opts.label !== undefined) {
        const label = String(opts.label).trim();
        if (!label) {
          throw new CliError("Invalid --label: must be a non-empty string.", {
            code: "CLI_USAGE_ERROR",
            exitCode: 2,
          });
        }
        body.label = label;
      }
      if (opts.scopes !== undefined) {
        body.scopes = parseClientDeviceScopesCsv(String(opts.scopes), "--scopes");
      }
      if (Object.keys(body).length === 0) {
        throw new CliError("Provide at least one of --label <name> or --scopes <csv>.", {
          code: "CLI_USAGE_ERROR",
          exitCode: 2,
        });
      }
      const res = await hubApi(`/api/v1/devices/${encodeURIComponent(deviceId.trim())}`, {
        method: "PATCH",
        headers: { "content-type": "application/json" },
        body: JSON.stringify(body),
      });
      printOut(res, g.json);
    });

  devicesCmd
    .command("revoke <deviceId>")
    .description("Revoke a paired device and immediately sever its /ws/ui, E2EE relay, and push channel")
    .action(async (deviceId: string) => {
      const g = program.opts<{ json: boolean }>();
      const res = await hubApi(`/api/v1/devices/${encodeURIComponent(deviceId)}/revoke`, {
        method: "POST",
      });
      printOut(res, g.json);
    });

  devicesCmd
    .command("rotate-token")
    .description("Atomically rotate a paired device's bearer token (immediately invalidating the old token)")
    .requiredOption("--device <deviceId>", "Paired device ID")
    .action(async (opts) => {
      const g = program.opts<{ json: boolean }>();
      const deviceId = String(opts.device ?? "").trim();
      const res = await hubApi(`/api/v1/devices/${encodeURIComponent(deviceId)}/rotate-token`, {
        method: "POST",
      });
      printOut(res, g.json);
    });

  devicesCmd
    .command("mute-session")
    .description("Mute or unmute mobile push notifications for a specific session on a paired device")
    .requiredOption("--device <deviceId>", "Paired device ID")
    .requiredOption("--session <sessionId>", "Session ID to mute or unmute")
    .option("--unmute", "Unmute push notifications for this session", false)
    .action(async (opts) => {
      const g = program.opts<{ json: boolean }>();
      const deviceId = String(opts.device ?? "").trim();
      const sessionId = String(opts.session ?? "").trim();
      const muted = !Boolean(opts.unmute);
      const res = await hubApi(
        `/api/v1/devices/${encodeURIComponent(deviceId)}/push/mute-session`,
        {
          method: "POST",
          headers: { "content-type": "application/json" },
          body: JSON.stringify({ sessionId, muted }),
        },
      );
      printOut(res, g.json);
    });
}
