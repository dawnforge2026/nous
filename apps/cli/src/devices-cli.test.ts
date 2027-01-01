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
  it("registers devices (list, pair-ticket, revoke, rotate-token, mute-session) subcommands and manages devices end-to-end with --json", async () => {
    const cli = buildCli();
    const devicesCmd = cli.commands.find((c) => c.name() === "devices");
    expect(devicesCmd).toBeDefined();
    expect(devicesCmd?.commands.map((c) => c.name())).toEqual([
      "list",
      "pair-ticket",
      "update",
      "revoke",
      "rotate-token",
      "mute-session",
    ]);

    const hub = new HubServer({
      host: "127.0.0.1",
      port: 0,
      dbPath: ":memory:",
      apiToken: "cli-devices-token",
      profileName: "home",
      networkBoundary: "lan_with_relay",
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
    const { device, deviceToken: initialToken } = (await pairRes.json()) as {
      device: { deviceId: string };
      deviceToken: string;
    };

    // Configure push channel so mute-session can toggle session mutes
    const pushSetup = await fetch(`${info.baseUrl}/api/v1/devices/${device.deviceId}/push`, {
      method: "PUT",
      headers: {
        authorization: `Bearer ${initialToken}`,
        "content-type": "application/json",
      },
      body: JSON.stringify({
        provider: "bark",
        endpointUrl: "https://bark.example.org",
        deviceKeyOrToken: "cli_bark_key_001",
      }),
    });
    expect(pushSetup.status).toBe(200);

    // Mute and unmute a session via CLI
    const muteRaw = await runCliCapture([
      ...commonArgs,
      "devices",
      "mute-session",
      "--device",
      device.deviceId,
      "--session",
      "sess_cli_mute_1",
    ]);
    const muteJson = JSON.parse(muteRaw) as {
      ok: boolean;
      channel: { mutedSessionIds: string[] };
    };
    expect(muteJson.ok).toBe(true);
    expect(muteJson.channel.mutedSessionIds).toContain("sess_cli_mute_1");

    const unmuteRaw = await runCliCapture([
      ...commonArgs,
      "devices",
      "mute-session",
      "--device",
      device.deviceId,
      "--session",
      "sess_cli_mute_1",
      "--unmute",
    ]);
    const unmuteJson = JSON.parse(unmuteRaw) as {
      ok: boolean;
      channel: { mutedSessionIds: string[] };
    };
    expect(unmuteJson.ok).toBe(true);
    expect(unmuteJson.channel.mutedSessionIds).not.toContain("sess_cli_mute_1");

    // Rotate device token via CLI and verify old token is rejected while new token succeeds
    const rotateRaw = await runCliCapture([
      ...commonArgs,
      "devices",
      "rotate-token",
      "--device",
      device.deviceId,
    ]);
    const rotateJson = JSON.parse(rotateRaw) as {
      device: { deviceId: string };
      deviceToken: string;
    };
    expect(rotateJson.device.deviceId).toBe(device.deviceId);
    expect(rotateJson.deviceToken).toMatch(/^nous_dev_[a-f0-9]{64}$/);
    expect(rotateJson.deviceToken).not.toBe(initialToken);

    const oldMe = await fetch(`${info.baseUrl}/api/v1/devices/me`, {
      headers: { authorization: `Bearer ${initialToken}` },
    });
    expect(oldMe.status).toBe(401);

    const newMe = await fetch(`${info.baseUrl}/api/v1/devices/me`, {
      headers: { authorization: `Bearer ${rotateJson.deviceToken}` },
    });
    expect(newMe.status).toBe(200);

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
