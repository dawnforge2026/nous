import { readFileSync } from "node:fs";
import { dirname, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { afterEach, describe, expect, it } from "vitest";
import { generateIdentityKeyPair, signDevicePairing } from "@nous/cloud-relay";
import { HubServer } from "@nous/hub";
import { buildCli } from "./index.js";
import { CLI_SKILLS_MANUAL } from "./skills-doc.js";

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

describe("@nous/cli: `devices update`, `relay pair-peer --scopes`, `relay update-peer`, and `relay peers` output", () => {
  it("supports updating paired device label/scopes and managing relay peer scopes via CLI", async () => {
    const hub = new HubServer({
      host: "127.0.0.1",
      port: 0,
      dbPath: ":memory:",
      apiToken: "cli-scopes-admin-token",
      profileName: "home",
      networkBoundary: "lan_with_relay",
      artifactPruneIntervalMs: 0,
      browserLeaseSweepIntervalMs: 0,
      lifecycleResumeDelayMs: 0,
      dbMaintenanceIntervalMs: 0,
    });
    activeHubs.push(hub);
    const info = await hub.start();

    const baseArgs = ["--hub", info.baseUrl, "--token", "cli-scopes-admin-token"];
    const jsonArgs = [...baseArgs, "--json"];

    // 1. Pair a client device and update its label & scopes via `nous devices update`
    const ticketRes = await fetch(`${info.baseUrl}/api/v1/devices/pairing-tickets`, {
      method: "POST",
      headers: {
        authorization: "Bearer cli-scopes-admin-token",
        "content-type": "application/json",
      },
      body: JSON.stringify({ ttlSec: 60, scopes: ["full"] }),
    });
    expect(ticketRes.status).toBe(201);
    const { ticket } = (await ticketRes.json()) as { ticket: string };

    const devKeys = generateIdentityKeyPair();
    const pairRes = await fetch(`${info.baseUrl}/api/v1/devices/pair`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({
        ticket,
        label: "Initial iPhone",
        platform: "ios",
        publicKeyPem: devKeys.publicKeyPem,
        signatureB64: signDevicePairing({
          identity: devKeys,
          ticket,
          label: "Initial iPhone",
          platform: "ios",
        }),
      }),
    });
    expect(pairRes.status).toBe(201);
    const { device } = (await pairRes.json()) as { device: { deviceId: string } };

    // Validation errors on `nous devices update`
    await expect(runCliCapture([...jsonArgs, "devices", "update", device.deviceId])).rejects.toThrow(
      /at least one of --label/i,
    );
    await expect(
      runCliCapture([...jsonArgs, "devices", "update", device.deviceId, "--scopes", "superuser"]),
    ).rejects.toThrow(/Invalid --scopes value "superuser"/);

    // Valid update: label + scopes -> ["full", "admin"]
    const devUpdatedRaw = await runCliCapture([
      ...jsonArgs,
      "devices",
      "update",
      device.deviceId,
      "--label",
      "Admin iPhone Pro",
      "--scopes",
      "full,admin",
    ]);
    const devUpdated = JSON.parse(devUpdatedRaw) as {
      ok: boolean;
      device: { deviceId: string; label: string; scopes: string[] };
    };
    expect(devUpdated.ok).toBe(true);
    expect(devUpdated.device.label).toBe("Admin iPhone Pro");
    expect(devUpdated.device.scopes).toEqual(["full", "admin"]);

    // Downgrade device scopes back to read_only
    const devDowngradedRaw = await runCliCapture([
      ...jsonArgs,
      "devices",
      "update",
      device.deviceId,
      "--scopes",
      "read_only",
    ]);
    const devDowngraded = JSON.parse(devDowngradedRaw) as {
      ok: boolean;
      device: { scopes: string[] };
    };
    expect(devDowngraded.ok).toBe(true);
    expect(devDowngraded.device.scopes).toEqual(["read_only"]);

    // 2. Pair a standalone relay peer with explicit `--scopes full,admin` and another with default scopes
    const peerA = generateIdentityKeyPair();
    const pairAdminRaw = await runCliCapture([
      ...jsonArgs,
      "relay",
      "pair-peer",
      "--label",
      "Admin Relay Peer",
      "--peer-id",
      "peer_cli_admin",
      "--pubkey-pem",
      peerA.publicKeyPem,
      "--scopes",
      "full,admin",
    ]);
    const pairAdmin = JSON.parse(pairAdminRaw) as {
      peer: { peerId: string; label: string; scopes: string[] };
    };
    expect(pairAdmin.peer.peerId).toBe("peer_cli_admin");
    expect(pairAdmin.peer.scopes).toEqual(["full", "admin"]);

    const peerB = generateIdentityKeyPair();
    const pairDefaultRaw = await runCliCapture([
      ...jsonArgs,
      "relay",
      "pair-peer",
      "--label",
      "Default Relay Peer",
      "--peer-id",
      "peer_cli_default",
      "--pubkey-pem",
      peerB.publicKeyPem,
    ]);
    const pairDefault = JSON.parse(pairDefaultRaw) as {
      peer: { peerId: string; scopes: string[] };
    };
    expect(pairDefault.peer.scopes).toEqual(["full"]);

    // Invalid scope on pair-peer fails with CLI usage error
    await expect(
      runCliCapture([
        ...jsonArgs,
        "relay",
        "pair-peer",
        "--label",
        "Bad Scope Peer",
        "--pubkey-pem",
        generateIdentityKeyPair().publicKeyPem,
        "--scopes",
        "invalid_scope",
      ]),
    ).rejects.toThrow(/Invalid --scopes value "invalid_scope"/);

    // 3. `nous relay update-peer` validation and updates
    await expect(
      runCliCapture([...jsonArgs, "relay", "update-peer", "peer_cli_default"]),
    ).rejects.toThrow(/at least one of --label/i);
    await expect(
      runCliCapture([
        ...jsonArgs,
        "relay",
        "update-peer",
        "peer_cli_default",
        "--scopes",
        "bogus",
      ]),
    ).rejects.toThrow(/Invalid --scopes value "bogus"/);

    const peerUpdatedRaw = await runCliCapture([
      ...jsonArgs,
      "relay",
      "update-peer",
      "peer_cli_default",
      "--label",
      "Elevated Relay Peer",
      "--scopes",
      "full,admin",
    ]);
    const peerUpdated = JSON.parse(peerUpdatedRaw) as {
      ok: boolean;
      peer: { peerId: string; label: string; scopes: string[] };
    };
    expect(peerUpdated.ok).toBe(true);
    expect(peerUpdated.peer.label).toBe("Elevated Relay Peer");
    expect(peerUpdated.peer.scopes).toEqual(["full", "admin"]);

    // Downgrade peer_cli_admin back to ["full"]
    const peerDowngradedRaw = await runCliCapture([
      ...jsonArgs,
      "relay",
      "update-peer",
      "peer_cli_admin",
      "--scopes",
      "full",
    ]);
    const peerDowngraded = JSON.parse(peerDowngradedRaw) as {
      ok: boolean;
      peer: { scopes: string[] };
    };
    expect(peerDowngraded.ok).toBe(true);
    expect(peerDowngraded.peer.scopes).toEqual(["full"]);

    // 4. `nous relay peers` human-readable output includes scopes, and `--json` includes peer.scopes
    const peersHuman = await runCliCapture([...baseArgs, "relay", "peers"]);
    expect(peersHuman).toContain("Relay Peers");
    expect(peersHuman).toContain("peer_cli_default");
    expect(peersHuman).toContain("full,admin");
    expect(peersHuman).toContain("peer_cli_admin");
    expect(peersHuman).toContain("full");

    const peersJsonRaw = await runCliCapture([...jsonArgs, "relay", "peers"]);
    const peersJson = JSON.parse(peersJsonRaw) as {
      peers: Array<{ peerId: string; scopes: string[] }>;
    };
    const defaultEntry = peersJson.peers.find((p) => p.peerId === "peer_cli_default");
    const adminEntry = peersJson.peers.find((p) => p.peerId === "peer_cli_admin");
    expect(defaultEntry?.scopes).toEqual(["full", "admin"]);
    expect(adminEntry?.scopes).toEqual(["full"]);

    // 5. Skills doc & ops reference parity
    expect(CLI_SKILLS_MANUAL).toContain("nous devices update");
    expect(CLI_SKILLS_MANUAL).toContain("nous relay update-peer");
    expect(CLI_SKILLS_MANUAL).toContain("nous relay pair-peer");
    expect(CLI_SKILLS_MANUAL).toContain("[--scopes <csv>]");

    const repoRoot = resolve(dirname(fileURLToPath(import.meta.url)), "../../..");
    const opsRef = readFileSync(resolve(repoRoot, "skills/nous/references/ops.md"), "utf-8");
    expect(opsRef).toContain("nous devices update");
    expect(opsRef).toContain("nous relay pair-peer");
    expect(opsRef).toContain("nous relay update-peer");
  });
});
