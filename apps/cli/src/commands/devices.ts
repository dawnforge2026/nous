import { parseBoundedIntOption, printOut, type CliContext } from "../cli-helpers.js";

/**
 * Registers `nous devices` subcommands:
 * - `nous devices list [--status all|active|revoked]`
 * - `nous devices pair-ticket [--ttl <15..300>] [--hub-name <name>] [--scopes <csv>]`
 * - `nous devices revoke <deviceId>`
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
      const scopes = String(opts.scopes ?? "full")
        .split(",")
        .map((s) => s.trim())
        .filter(Boolean);
      const body: Record<string, unknown> = {
        ttlSec,
        ...(scopes.length > 0 ? { scopes } : {}),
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
    .command("revoke <deviceId>")
    .description("Revoke a paired device and immediately sever its /ws/ui, E2EE relay, and push channel")
    .action(async (deviceId: string) => {
      const g = program.opts<{ json: boolean }>();
      const res = await hubApi(`/api/v1/devices/${encodeURIComponent(deviceId)}/revoke`, {
        method: "POST",
      });
      printOut(res, g.json);
    });
}
