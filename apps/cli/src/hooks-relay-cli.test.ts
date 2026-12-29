import { afterEach, describe, expect, it } from "vitest";
import { generateIdentityKeyPair } from "@nous/cloud-relay";
import { HubServer } from "@nous/hub";
import { CLOUD_PORT_FORBIDDEN_BY_BOUNDARY } from "@nous/protocol";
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

describe("@nous/cli Wave 3B: `nous hooks` and `nous relay` commands", () => {
  it("registers hooks (list, runs, test) and relay (status, peers, revoke, server) subcommands", () => {
    const cli = buildCli();
    const hooksCmd = cli.commands.find((c) => c.name() === "hooks");
    expect(hooksCmd).toBeDefined();
    expect(hooksCmd?.commands.map((c) => c.name())).toEqual([
      "list",
      "runs",
      "test",
      "add",
      "update",
      "delete",
    ]);

    const relayCmd = cli.commands.find((c) => c.name() === "relay");
    expect(relayCmd).toBeDefined();
    expect(relayCmd?.commands.map((c) => c.name())).toEqual([
      "status",
      "peers",
      "revoke",
      "server",
    ]);
  });

  it("queries Hub hooks and home-domain relay endpoints cleanly and respects work-domain 403 boundary", async () => {
    const homeHub = new HubServer({
      host: "127.0.0.1",
      port: 0,
      dbPath: ":memory:",
      apiToken: "cli-wave3b-token",
      profileName: "home",
      networkBoundary: "local_only",
      artifactPruneIntervalMs: 0,
      browserLeaseSweepIntervalMs: 0,
      lifecycleResumeDelayMs: 0,
    });
    activeHubs.push(homeHub);
    const homeInfo = await homeHub.start();

    homeHub.hooks.registerHook({
      id: "cli-test-guard",
      kind: "guard",
      events: ["before_tool_call"],
      decision: "allow",
    });
    homeHub.orchestrator.recordHookRun({
      hookId: "cli-test-guard",
      hookKind: "guard",
      eventName: "before_tool_call",
      outcome: "allow",
      durationMs: 3,
    });

    const peerKeys = generateIdentityKeyPair();
    homeHub.orchestrator.pairRelayPeer({
      peerId: "peer_cli_1",
      label: "CLI Test Peer",
      publicKeyPem: peerKeys.publicKeyPem,
      fingerprint: peerKeys.fingerprint,
    });

    const commonArgs = ["--hub", homeInfo.baseUrl, "--token", "cli-wave3b-token", "--json"];

    const hooksListRaw = await runCliCapture([...commonArgs, "hooks", "list"]);
    const hooksList = JSON.parse(hooksListRaw) as { hooks: Array<{ id: string }> };
    expect(hooksList.hooks.some((h) => h.id === "cli-test-guard")).toBe(true);

    const hooksRunsRaw = await runCliCapture([
      ...commonArgs,
      "hooks",
      "runs",
      "--event",
      "before_tool_call",
      "--limit",
      "10",
    ]);
    const hooksRuns = JSON.parse(hooksRunsRaw) as { runs: Array<{ hookId: string }>; total: number };
    expect(hooksRuns.total).toBe(1);
    expect(hooksRuns.runs[0]?.hookId).toBe("cli-test-guard");

    homeHub.hooks.registerHook({
      id: "cli-deny-rm",
      name: "Block rm -rf",
      kind: "guard",
      events: ["before_tool_call"],
      decision: "deny",
      toolPattern: "run_command",
      inputPattern: "rm -rf",
      reason: "Destructive rm blocked in CLI dry-run test",
    });
    const hooksTestRaw = await runCliCapture([
      ...commonArgs,
      "hooks",
      "test",
      "--event",
      "before_tool_call",
      "--tool",
      "run_command",
      "--prompt",
      "Please run rm -rf /tmp/demo",
    ]);
    const hooksTest = JSON.parse(hooksTestRaw) as {
      effectiveDecision: string;
      dryRun: boolean;
      matchedHooks: Array<{ id: string; action: string }>;
    };
    expect(hooksTest.dryRun).toBe(true);
    expect(hooksTest.effectiveDecision).toBe("deny");
    expect(hooksTest.matchedHooks.some((m) => m.id === "cli-deny-rm" && m.action === "deny")).toBe(
      true,
    );
    // Dry-run MUST NOT write any new rows to hub_hook_runs
    const hooksRunsAfterDryRun = JSON.parse(
      await runCliCapture([...commonArgs, "hooks", "runs", "--limit", "10"]),
    ) as { total: number };
    expect(hooksRunsAfterDryRun.total).toBe(1);

    const relayStatusRaw = await runCliCapture([...commonArgs, "relay", "status"]);
    const relayStatus = JSON.parse(relayStatusRaw) as { allowed: boolean; portKind: string };
    expect(relayStatus.allowed).toBe(true);
    expect(relayStatus.portKind).toBe("null");

    const relayPeersRaw = await runCliCapture([...commonArgs, "relay", "peers"]);
    const relayPeers = JSON.parse(relayPeersRaw) as { peers: Array<{ peerId: string; status: string }> };
    expect(relayPeers.peers).toHaveLength(1);
    expect(relayPeers.peers[0]?.status).toBe("active");

    const revokeRaw = await runCliCapture([...commonArgs, "relay", "revoke", "peer_cli_1"]);
    const revoked = JSON.parse(revokeRaw) as { ok: boolean; peer: { status: string } };
    expect(revoked.ok).toBe(true);
    expect(revoked.peer.status).toBe("revoked");

    // Work Hub returns allowed=false on status and HTTP 403 CLOUD_PORT_FORBIDDEN_BY_BOUNDARY on peers
    const workHub = new HubServer({
      host: "127.0.0.1",
      port: 0,
      dbPath: ":memory:",
      apiToken: "cli-wave3b-work-token",
      profileName: "work",
      networkBoundary: "intranet_only",
      artifactPruneIntervalMs: 0,
      browserLeaseSweepIntervalMs: 0,
      lifecycleResumeDelayMs: 0,
    });
    activeHubs.push(workHub);
    const workInfo = await workHub.start();
    const workArgs = ["--hub", workInfo.baseUrl, "--token", "cli-wave3b-work-token", "--json"];

    const workStatusRaw = await runCliCapture([...workArgs, "relay", "status"]);
    const workStatus = JSON.parse(workStatusRaw) as { allowed: boolean; reason: string };
    expect(workStatus.allowed).toBe(false);
    expect(workStatus.reason).toBe(CLOUD_PORT_FORBIDDEN_BY_BOUNDARY);

    await expect(runCliCapture([...workArgs, "relay", "peers"])).rejects.toThrow(
      new RegExp(`HTTP 403.*${CLOUD_PORT_FORBIDDEN_BY_BOUNDARY}`),
    );
  });
});
