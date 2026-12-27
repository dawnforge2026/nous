import { afterEach, describe, expect, it } from "vitest";
import { generateIdentityKeyPair, signDevicePairing } from "@nous/cloud-relay";
import { HubServer } from "@nous/hub";
import { buildCli } from "./index.js";

const activeHubs: HubServer[] = [];

afterEach(async () => {
  for (const hub of activeHubs.splice(0)) {
    await hub.stop();
  }
});

async function runCliCapture(argv: string[]): Promise<string> {
  const lines: string[] = [];
  const origLog = console.log;
  console.log = (...args: unknown[]) => {
    lines.push(args.map((a) => String(a)).join(" "));
  };
  try {
    await buildCli().parseAsync(["node", "nous", ...argv]);
  } finally {
    console.log = origLog;
  }
  return lines.join("\n").trim();
}

describe("@nous/cli Mobile Client Foundation: `nous devices` commands", () => {
  it("registers devices (list, pair-ticket, revoke) subcommands and manages devices end-to-end with --json", async () => {
    const cli = buildCli();
    const devicesCmd = cli.commands.find((c) => c.name() === "devices");
    expect(devicesCmd).toBeDefined();
    expect(devicesCmd?.commands.map((c) => c.name())).toEqual([
      "list",
      "pair-ticket",
      "revoke",
    ]);

    const hub = new HubServer({
      host: "127.0.0.1",
      port: 0,
      dbPath: ":memory:",
      apiToken: "cli-devices-token",
      profileName: "home",
      networkBoundary: "local_only",
      artifactPruneIntervalMs: 0,
      browserLeaseSweepIntervalMs: 0,
      lifecycleResumeDelayMs: 0,
    });
    activeHubs.push(hub);
    const info = await hub.start();
    const commonArgs = ["--hub", info.baseUrl, "--token", "cli-devices-token", "--json"];

    const ticketRaw = await runCliCapture([
      ...commonArgs,
      "devices",
      "pair-ticket",
      "--ttl",
      "45",
      "--hub-name",
      "CLI Test Hub",
    ]);
    const ticketJson = JSON.parse(ticketRaw) as {
      ticket: string;
      expiresAt: number;
      qrPayload: { hubName: string; relay: null };
    };
    expect(ticketJson.ticket).toMatch(/^[a-f0-9]{64}$/);
    expect(ticketJson.qrPayload.hubName).toBe("CLI Test Hub");
    expect(ticketJson.qrPayload.relay).toBeNull();

    // Pair a device using the CLI-issued ticket
    const devKeys = generateIdentityKeyPair();
    const pairRes = await fetch(`${info.baseUrl}/api/v1/devices/pair`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({
        ticket: ticketJson.ticket,
        label: "CLI iPad",
        platform: "ios",
        publicKeyPem: devKeys.publicKeyPem,
        signatureB64: signDevicePairing({
          identity: devKeys,
          ticket: ticketJson.ticket,
          label: "CLI iPad",
          platform: "ios",
        }),
      }),
    });
    expect(pairRes.status).toBe(201);
    const { device } = (await pairRes.json()) as { device: { deviceId: string } };

    // List devices via CLI
    const listRaw = await runCliCapture([...commonArgs, "devices", "list"]);
    const listJson = JSON.parse(listRaw) as { devices: Array<{ deviceId: string; status: string }> };
    expect(listJson.devices).toHaveLength(1);
    expect(listJson.devices[0]).toMatchObject({ deviceId: device.deviceId, status: "active" });

    // Revoke device via CLI
    const revokeRaw = await runCliCapture([...commonArgs, "devices", "revoke", device.deviceId]);
    const revokeJson = JSON.parse(revokeRaw) as { ok: boolean; device: { status: string } };
    expect(revokeJson.ok).toBe(true);
    expect(revokeJson.device.status).toBe("revoked");
  });
});
