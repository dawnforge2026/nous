import { describe, expect, it } from "vitest";
import {
  assertProfilesPhysicallyIsolated,
  buildDefaultProfileConfig,
  ExternalDelegationCallbackInputSchema,
  FederationDelegateBatchInputSchema,
  FederationPeerConfigSchema,
  FederationPeerDlpConfigSchema,
  isUrlMatchingProfileHub,
  NousProfileConfigSchema,
} from "./index.js";

describe("@nous/protocol: FederationPeer schemas & unidirectional isolation checks", () => {
  it("validates FederationPeerConfigSchema defaults, normalizes trailing slash, and rejects unsafe URLs / bad slugs", () => {
    const parsed = FederationPeerConfigSchema.parse({
      id: "oss-maintainer",
      label: "Maintainer Hub",
      hubUrl: "http://127.0.0.1:18789///",
      targetProfile: "oss",
      tokenEnv: "OSS_HUB_API_TOKEN",
      allowedBots: ["MaintainerBot"],
      allowedCallerBots: ["CoordBot"],
      defaultCwd: "/workspaces/oss",
      dlp: {
        blockPatterns: ["internal\\.corp", "confidential-project"],
        maxPromptChars: 16_000,
      },
    });
    expect(parsed.id).toBe("oss-maintainer");
    expect(parsed.hubUrl).toBe("http://127.0.0.1:18789");
    expect(parsed.dlp?.enabled).toBe(true);
    expect(parsed.dlp?.blockPatterns).toEqual(["internal\\.corp", "confidential-project"]);
    expect(parsed.dlp?.maxPromptChars).toBe(16_000);

    // Invalid peer slug
    expect(
      FederationPeerConfigSchema.safeParse({
        id: "Bad Peer ID!",
        label: "Bad",
        hubUrl: "http://127.0.0.1:18789",
      }).success,
    ).toBe(false);

    // Embedded credentials in hubUrl rejected
    expect(
      FederationPeerConfigSchema.safeParse({
        id: "cred-peer",
        label: "Cred Peer",
        hubUrl: "https://admin:secret@peer.example.com",
      }).success,
    ).toBe(false);

    // Non-http(s) scheme rejected
    expect(
      FederationPeerConfigSchema.safeParse({
        id: "js-peer",
        label: "JS Peer",
        hubUrl: "javascript:alert(1)",
      }).success,
    ).toBe(false);
  });

  it("rejects invalid regexes in dlp.blockPatterns and duplicate peer.id entries in NousProfileConfigSchema", () => {
    const badRegex = FederationPeerDlpConfigSchema.safeParse({
      enabled: true,
      blockPatterns: ["valid-pattern", "[unclosed-group"],
    });
    expect(badRegex.success).toBe(false);
    if (!badRegex.success) {
      expect(badRegex.error.issues.some((i) => i.message.includes("Invalid DLP regex"))).toBe(true);
    }

    const base = buildDefaultProfileConfig("work", { baseDir: "/tmp/nous-fed-proto-1", port: 18787 });
    const dupRes = NousProfileConfigSchema.safeParse({
      ...base,
      hub: {
        ...base.hub,
        federationPeers: [
          {
            id: "oss",
            label: "Maintainer Hub 1",
            hubUrl: "http://127.0.0.1:18789",
          },
          {
            id: "oss",
            label: "Maintainer Hub 2",
            hubUrl: "http://127.0.0.1:18790",
          },
        ],
      },
    });
    expect(dupRes.success).toBe(false);
    if (!dupRes.success) {
      expect(
        dupRes.error.issues.some((i) => i.message.includes('Duplicate federation peer id "oss"')),
      ).toBe(true);
    }
  });

  it("detects self-loop hubUrl and rejects bidirectional federation cycle involving an intranet_only profile", () => {
    const work = buildDefaultProfileConfig("work", { baseDir: "/tmp/nous-fed-proto-2", port: 18787 });
    const oss = buildDefaultProfileConfig("oss", { baseDir: "/tmp/nous-fed-proto-2", port: 18789 });

    expect(isUrlMatchingProfileHub("http://localhost:18787", work)).toBe(true);
    expect(isUrlMatchingProfileHub("http://127.0.0.1:18787", work)).toBe(true);
    expect(isUrlMatchingProfileHub("http://127.0.0.1:18789", work)).toBe(false);

    // 1. Strictly unidirectional work (intranet_only) -> oss (local_only) is isolated
    const workOneWay = NousProfileConfigSchema.parse({
      ...work,
      hub: {
        ...work.hub,
        federationPeers: [
          {
            id: "oss",
            label: "Maintainer Hub",
            hubUrl: "http://127.0.0.1:18789",
            targetProfile: "oss",
          },
        ],
      },
    });
    const oneWayReport = assertProfilesPhysicallyIsolated([workOneWay, oss]);
    expect(oneWayReport.isolated).toBe(true);
    expect(oneWayReport.violations).toEqual([]);

    // 2. Self-loop peer pointing to work's own Hub port -> violation
    const workSelfLoop = NousProfileConfigSchema.parse({
      ...work,
      hub: {
        ...work.hub,
        federationPeers: [
          {
            id: "self",
            label: "Self Loop",
            hubUrl: "http://localhost:18787",
          },
        ],
      },
    });
    const selfLoopReport = assertProfilesPhysicallyIsolated([workSelfLoop]);
    expect(selfLoopReport.isolated).toBe(false);
    expect(selfLoopReport.violations.some((v) => v.includes("self-loops"))).toBe(true);

    // 3. Bidirectional cycle work (intranet_only) <-> oss -> violation
    const ossReverse = NousProfileConfigSchema.parse({
      ...oss,
      hub: {
        ...oss.hub,
        federationPeers: [
          {
            id: "work-back",
            label: "Work Hub",
            hubUrl: "http://127.0.0.1:18787",
            targetProfile: "work",
          },
        ],
      },
    });
    const cycleReport = assertProfilesPhysicallyIsolated([workOneWay, ossReverse]);
    expect(cycleReport.isolated).toBe(false);
    expect(
      cycleReport.violations.some(
        (v) => v.includes("bidirectional federation cycle") && v.includes("intranet_only"),
      ),
    ).toBe(true);
  });

  it("validates FederationDelegateBatchInputSchema bounds/defaults and ExternalDelegationCallbackInputSchema merge metadata", () => {
    const batch = FederationDelegateBatchInputSchema.parse({
      peerId: "oss-maintainer",
      tasks: [
        { targetBot: "MaintainerBot", prompt: "Implement feature A", title: "Track A" },
        { targetBot: "MaintainerBot", prompt: "Implement feature B", branchName: "feat/b" },
      ],
    });
    expect(batch.wakePolicy).toBe("wait_all");
    expect(batch.wakeParentOnComplete).toBe(true);
    expect(batch.tasks).toHaveLength(2);

    // Empty tasks or >8 tasks rejected
    expect(
      FederationDelegateBatchInputSchema.safeParse({
        peerId: "oss-maintainer",
        tasks: [],
      }).success,
    ).toBe(false);
    expect(
      FederationDelegateBatchInputSchema.safeParse({
        peerId: "oss-maintainer",
        tasks: Array.from({ length: 9 }, (_, i) => ({
          targetBot: "MaintainerBot",
          prompt: `Task ${i}`,
        })),
      }).success,
    ).toBe(false);

    // Task missing targetBot without race rejected
    expect(
      FederationDelegateBatchInputSchema.safeParse({
        peerId: "oss-maintainer",
        tasks: [{ prompt: "Missing targetBot" }],
      }).success,
    ).toBe(false);

    // Callback with changedAreas & mergeSha accepted
    const cb = ExternalDelegationCallbackInputSchema.parse({
      status: "completed",
      summary: "Merged PR #42",
      prUrl: "https://github.com/example/repo/pull/42",
      changedAreas: ["apps/hub", "packages/protocol"],
      mergeSha: "abc1234def5678",
    });
    expect(cb.changedAreas).toEqual(["apps/hub", "packages/protocol"]);
    expect(cb.mergeSha).toBe("abc1234def5678");

    // >32 changedAreas rejected
    expect(
      ExternalDelegationCallbackInputSchema.safeParse({
        status: "completed",
        changedAreas: Array.from({ length: 33 }, (_, i) => `area-${i}`),
      }).success,
    ).toBe(false);

    // Unsafe/overlong mergeSha rejected
    expect(
      ExternalDelegationCallbackInputSchema.safeParse({
        status: "completed",
        mergeSha: "abc123; rm -rf /",
      }).success,
    ).toBe(false);
    expect(
      ExternalDelegationCallbackInputSchema.safeParse({
        status: "completed",
        mergeSha: "a".repeat(65),
      }).success,
    ).toBe(false);
  });

  it("validates Relay-backed FederationPeerConfigSchema and enforces CloudPort boundary isolation", () => {
    const samplePubKey = "-----BEGIN PUBLIC KEY-----\nMCowBQYDK2VwAyEAexample\n-----END PUBLIC KEY-----";

    // Relay-only peer (no hubUrl) succeeds over wss://
    const parsedRelayPeer = FederationPeerConfigSchema.parse({
      id: "corp-vm",
      label: "Intranet VM Hub",
      relay: {
        relayUrl: "wss://relay.example.com/ws",
        hubPublicKeyPem: samplePubKey,
        proxyUrl: "http://127.0.0.1:7897",
      },
    });
    expect(parsedRelayPeer.hubUrl).toBeUndefined();
    expect(parsedRelayPeer.relay?.relayUrl).toBe("wss://relay.example.com/ws");
    expect(parsedRelayPeer.relay?.allowLocalInsecureWs).toBe(false);

    // Neither hubUrl nor relay -> rejected
    expect(
      FederationPeerConfigSchema.safeParse({
        id: "empty-peer",
        label: "Empty Peer",
      }).success,
    ).toBe(false);

    // Cleartext non-loopback ws:// rejected
    expect(
      FederationPeerConfigSchema.safeParse({
        id: "bad-ws",
        label: "Bad WS",
        relay: {
          relayUrl: "ws://relay.example.com/ws",
          hubPublicKeyPem: samplePubKey,
          allowLocalInsecureWs: true,
        },
      }).success,
    ).toBe(false);

    // Missing hubPublicKeyPem & hubPublicKeyFile rejected
    expect(
      FederationPeerConfigSchema.safeParse({
        id: "missing-key",
        label: "Missing Key",
        relay: {
          relayUrl: "wss://relay.example.com/ws",
        },
      }).success,
    ).toBe(false);

    // Isolation check: intranet_only profile MUST NOT configure a relay-backed federation peer
    const workIntranet = buildDefaultProfileConfig("work", {
      baseDir: "/tmp/nous-fed-relay-1",
      port: 19787,
    });
    const workWithRelayPeer = NousProfileConfigSchema.parse({
      ...workIntranet,
      hub: {
        ...workIntranet.hub,
        federationPeers: [
          {
            id: "home-over-relay",
            label: "Home Hub",
            relay: {
              relayUrl: "wss://relay.example.com/ws",
              hubPublicKeyPem: samplePubKey,
            },
          },
        ],
      },
    });
    const forbiddenReport = assertProfilesPhysicallyIsolated([workWithRelayPeer]);
    expect(forbiddenReport.isolated).toBe(false);
    expect(
      forbiddenReport.violations.some((v) => v.includes("CLOUD_PORT_FORBIDDEN_BY_BOUNDARY")),
    ).toBe(true);

    // Home profile with relay-backed federation peer is isolated & allowed
    const home = buildDefaultProfileConfig("home", {
      baseDir: "/tmp/nous-fed-relay-1",
      port: 19788,
    });
    const homeWithRelayPeer = NousProfileConfigSchema.parse({
      ...home,
      hub: {
        ...home.hub,
        federationPeers: [
          {
            id: "corp-vm",
            label: "Intranet VM Hub",
            relay: {
              relayUrl: "wss://relay.example.com/ws",
              hubPublicKeyPem: samplePubKey,
            },
          },
        ],
      },
    });
    const homeOkReport = assertProfilesPhysicallyIsolated([homeWithRelayPeer]);
    expect(homeOkReport.isolated).toBe(true);
    expect(homeOkReport.violations).toEqual([]);
  });
});
