import { describe, expect, it } from "vitest";
import {
  assertProfilesPhysicallyIsolated,
  buildDefaultProfileConfig,
  CLOUD_PORT_FORBIDDEN_BY_BOUNDARY,
  GuardHookDecisionSchema,
  HookEventNameSchema,
  HookKindSchema,
  HubHookDefinitionSchema,
  HubRelayConfigSchema,
  isCloudPortAllowedForBoundary,
  NousProfileConfigSchema,
  ObserverHookEventNameSchema,
} from "./index.js";

describe("@nous/protocol Wave 3B: Hub Lifecycle Hooks & CloudPort Layer 1 Isolation", () => {
  it("validates hook kinds, event names, decisions, timeout caps, and declarative guard rules", () => {
    expect(HookKindSchema.options).toEqual(["guard", "observer"]);
    expect(HookEventNameSchema.options).toEqual([
      "before_tool_call",
      "after_tool_call",
      "before_turn",
      "after_turn",
      "session_created",
      "session_closed",
      "approval_requested",
      "approval_decided",
      "anomaly_detected",
      "budget_threshold_reached",
      "federation_completed",
      "workstream_archived",
      "workflow_stage_failed",
    ]);
    expect(ObserverHookEventNameSchema.options).toEqual([
      "after_tool_call",
      "after_turn",
      "session_created",
      "session_closed",
      "approval_requested",
      "approval_decided",
      "anomaly_detected",
      "budget_threshold_reached",
      "federation_completed",
      "workstream_archived",
      "workflow_stage_failed",
    ]);
    expect(GuardHookDecisionSchema.options).toEqual(["allow", "deny", "escalate_l2"]);

    const guard = HubHookDefinitionSchema.parse({
      id: "guard-block-shell",
      kind: "guard",
      events: ["before_tool_call"],
      decision: "deny",
      toolPattern: "nous_channel_*",
      botId: "bot-1",
    });
    expect(guard.timeoutMs).toBe(2000);
    expect(guard.failPolicy).toBe("fail_closed");
    expect(guard.enabled).toBe(true);
    expect(guard.handlerType).toBe("declarative");

    const observer = HubHookDefinitionSchema.parse({
      id: "obs-audit-turns",
      kind: "observer",
      events: ["after_turn", "session_created", "session_closed", "approval_requested", "approval_decided"],
      timeoutMs: 500,
    });
    expect(observer.kind).toBe("observer");
    expect(observer.timeoutMs).toBe(500);

    // Reject guard subscribing to observer-only events (including new lifecycle events)
    for (const observerOnlyEvent of [
      "after_turn",
      "federation_completed",
      "workstream_archived",
      "workflow_stage_failed",
    ] as const) {
      const badGuardEvent = HubHookDefinitionSchema.safeParse({
        id: `bad-guard-${observerOnlyEvent}`,
        kind: "guard",
        events: [observerOnlyEvent],
        decision: "deny",
      });
      expect(badGuardEvent.success).toBe(false);
    }

    // Accept run_recipe observer hooks on federation_completed, workstream_archived, workflow_stage_failed
    const recipeObserver = HubHookDefinitionSchema.safeParse({
      id: "obs-recipe-lifecycle",
      kind: "observer",
      handlerType: "run_recipe",
      events: ["federation_completed", "workstream_archived", "workflow_stage_failed"],
      recipeConfig: {
        recipeSlug: "post-merge-deploy",
        inputs: {
          prUrl: "{{event.prUrl}}",
          mergeSha: "{{event.mergeSha}}",
        },
        cooldownMs: 1000,
      },
    });
    expect(recipeObserver.success).toBe(true);

    // Reject timeout outside 100..10000ms
    expect(
      HubHookDefinitionSchema.safeParse({
        id: "too-fast",
        kind: "observer",
        events: ["after_turn"],
        timeoutMs: 50,
      }).success,
    ).toBe(false);
    expect(
      HubHookDefinitionSchema.safeParse({
        id: "too-slow",
        kind: "observer",
        events: ["after_turn"],
        timeoutMs: 10_001,
      }).success,
    ).toBe(false);

    // Reject declarative guard without decision
    expect(
      HubHookDefinitionSchema.safeParse({
        id: "missing-decision",
        kind: "guard",
        events: ["before_tool_call"],
      }).success,
    ).toBe(false);
  });

  it("enforces wss:// on HubRelayConfigSchema unless allowLocalInsecureWs=true on loopback", () => {
    expect(
      HubRelayConfigSchema.safeParse({
        enabled: true,
        relayUrl: "wss://relay.example.org/ws",
      }).success,
    ).toBe(true);

    // Cleartext ws:// loopback without flag -> rejected
    expect(
      HubRelayConfigSchema.safeParse({
        enabled: true,
        relayUrl: "ws://127.0.0.1:9443",
      }).success,
    ).toBe(false);

    // Cleartext ws:// loopback WITH flag -> allowed
    expect(
      HubRelayConfigSchema.safeParse({
        enabled: true,
        relayUrl: "ws://127.0.0.1:9443",
        allowLocalInsecureWs: true,
      }).success,
    ).toBe(true);

    // Cleartext ws:// non-loopback even WITH flag -> ALWAYS rejected
    expect(
      HubRelayConfigSchema.safeParse({
        enabled: true,
        relayUrl: "ws://relay.example.org:9443",
        allowLocalInsecureWs: true,
      }).success,
    ).toBe(false);
  });

  it("Layer 1 Hard Isolation: rejects hub.relay.enabled on work profile or intranet_only boundary", () => {
    expect(isCloudPortAllowedForBoundary("work", "local_only")).toBe(false);
    expect(isCloudPortAllowedForBoundary("home", "intranet_only")).toBe(false);
    expect(isCloudPortAllowedForBoundary("home", "local_only")).toBe(true);
    expect(isCloudPortAllowedForBoundary("home", "lan")).toBe(true);

    // Case 1: work profile with relay enabled (even with local_only boundary)
    const workBase = buildDefaultProfileConfig("work", { baseDir: "/tmp/nous-proto-test-1" });
    const workWithRelay = NousProfileConfigSchema.safeParse({
      ...workBase,
      networkBoundary: "local_only",
      hub: {
        ...workBase.hub,
        relay: {
          enabled: true,
          relayUrl: "wss://relay.example.org",
        },
      },
    });
    expect(workWithRelay.success).toBe(false);
    if (!workWithRelay.success) {
      expect(
        workWithRelay.error.issues.some((issue) =>
          issue.message.includes(CLOUD_PORT_FORBIDDEN_BY_BOUNDARY),
        ),
      ).toBe(true);
    }

    // Case 2: non-work profile with intranet_only boundary and relay enabled
    const homeBase = buildDefaultProfileConfig("home", { baseDir: "/tmp/nous-proto-test-1" });
    const intranetWithRelay = NousProfileConfigSchema.safeParse({
      ...homeBase,
      networkBoundary: "intranet_only",
      hub: {
        ...homeBase.hub,
        relay: {
          enabled: true,
          relayUrl: "wss://relay.example.org",
        },
      },
    });
    expect(intranetWithRelay.success).toBe(false);
    if (!intranetWithRelay.success) {
      expect(
        intranetWithRelay.error.issues.some((issue) =>
          issue.message.includes(CLOUD_PORT_FORBIDDEN_BY_BOUNDARY),
        ),
      ).toBe(true);
    }

    // Case 3: home profile with local_only or lan boundary and relay enabled -> ALLOWED
    const homeWithRelay = NousProfileConfigSchema.safeParse({
      ...homeBase,
      networkBoundary: "local_only",
      hub: {
        ...homeBase.hub,
        relay: {
          enabled: true,
          relayUrl: "wss://relay.example.org",
        },
      },
    });
    expect(homeWithRelay.success).toBe(true);
  });

  it("assertProfilesPhysicallyIsolated catches work/intranet relay violations and shared relay keys", () => {
    const work = buildDefaultProfileConfig("work", { baseDir: "/tmp/nous-iso-base" });
    const home = buildDefaultProfileConfig("home", { baseDir: "/tmp/nous-iso-base" });
    const personal = buildDefaultProfileConfig("personal", {
      baseDir: "/tmp/nous-iso-base",
      port: 8790,
    });

    // Mutate bypassing Zod parse to simulate hand-constructed object passed to isolation verifier
    const badWork = {
      ...work,
      hub: {
        ...work.hub,
        relay: {
          enabled: true,
          relayUrl: "wss://relay.example.org",
          allowLocalInsecureWs: false,
          allowManagedProfileRelay: false,
          reconnectIntervalMs: 3000,
        },
      },
    };
    const report1 = assertProfilesPhysicallyIsolated([badWork, home]);
    expect(report1.isolated).toBe(false);
    expect(report1.violations.some((v) => v.includes(CLOUD_PORT_FORBIDDEN_BY_BOUNDARY))).toBe(true);

    // Two non-work profiles sharing hubIdentityKeyPath or (relayUrl + roomId)
    const sharedKeyPath = "/tmp/nous-iso-shared/relay-key.pem";
    const homeRelay = NousProfileConfigSchema.parse({
      ...home,
      hub: {
        ...home.hub,
        relay: {
          enabled: true,
          relayUrl: "wss://relay.example.org",
          hubIdentityKeyPath: sharedKeyPath,
          roomId: "same-room",
        },
      },
    });
    const personalRelay = NousProfileConfigSchema.parse({
      ...personal,
      hub: {
        ...personal.hub,
        relay: {
          enabled: true,
          relayUrl: "wss://relay.example.org",
          hubIdentityKeyPath: sharedKeyPath,
          roomId: "same-room",
        },
      },
    });
    const report2 = assertProfilesPhysicallyIsolated([homeRelay, personalRelay]);
    expect(report2.isolated).toBe(false);
    expect(report2.violations.some((v) => v.includes("hubIdentityKeyPath"))).toBe(true);
    expect(report2.violations.some((v) => v.includes("roomId"))).toBe(true);

    // Distinct keys + distinct rooms -> isolated!
    const cleanHomeRelay = NousProfileConfigSchema.parse({
      ...home,
      hub: {
        ...home.hub,
        relay: {
          enabled: true,
          relayUrl: "wss://relay.example.org",
          roomId: "room-home",
        },
      },
    });
    const cleanPersonalRelay = NousProfileConfigSchema.parse({
      ...personal,
      hub: {
        ...personal.hub,
        relay: {
          enabled: true,
          relayUrl: "wss://relay.example.org",
          roomId: "room-personal",
        },
      },
    });
    const report3 = assertProfilesPhysicallyIsolated([work, cleanHomeRelay, cleanPersonalRelay]);
    expect(report3.isolated).toBe(true);
    expect(report3.violations).toEqual([]);
  });

  it("supports explicit dual opt-in (lan_with_relay + allowManagedProfileRelay) while intranet_only ALWAYS fails closed", () => {
    // Existing defaults remain strictly fail-closed
    expect(isCloudPortAllowedForBoundary("work", "intranet_only")).toBe(false);
    expect(isCloudPortAllowedForBoundary("work", "intranet_only", { allowManagedProfileRelay: true })).toBe(false);
    expect(isCloudPortAllowedForBoundary("work", "local_only")).toBe(false);
    expect(isCloudPortAllowedForBoundary("work", "local_only", { allowManagedProfileRelay: true })).toBe(false);
    expect(isCloudPortAllowedForBoundary("work", "lan", { allowManagedProfileRelay: true })).toBe(false);
    expect(isCloudPortAllowedForBoundary("work", "lan_with_relay")).toBe(false);
    expect(isCloudPortAllowedForBoundary("work", "lan_with_relay", { allowManagedProfileRelay: false })).toBe(false);
    expect(isCloudPortAllowedForBoundary("home", "intranet_only", { allowManagedProfileRelay: true })).toBe(false);

    // Dual opt-in on work profile -> allowed
    expect(isCloudPortAllowedForBoundary("work", "lan_with_relay", { allowManagedProfileRelay: true })).toBe(true);
    expect(isCloudPortAllowedForBoundary("home", "lan_with_relay")).toBe(true);

    const workBase = buildDefaultProfileConfig("work", { baseDir: "/tmp/nous-proto-dual-optin" });
    expect(workBase.networkBoundary).toBe("intranet_only");
    expect(workBase.hub.relay).toBeUndefined();

    // Reject work + lan_with_relay without allowManagedProfileRelay
    const workMissingOptIn = NousProfileConfigSchema.safeParse({
      ...workBase,
      networkBoundary: "lan_with_relay",
      hub: {
        ...workBase.hub,
        relay: {
          enabled: true,
          relayUrl: "wss://relay.example.org/ws",
        },
      },
    });
    expect(workMissingOptIn.success).toBe(false);

    // Reject work + intranet_only EVEN WITH allowManagedProfileRelay: true
    const workIntranetWithOptIn = NousProfileConfigSchema.safeParse({
      ...workBase,
      networkBoundary: "intranet_only",
      hub: {
        ...workBase.hub,
        relay: {
          enabled: true,
          relayUrl: "wss://relay.example.org/ws",
          allowManagedProfileRelay: true,
        },
      },
    });
    expect(workIntranetWithOptIn.success).toBe(false);

    // Accept work + lan_with_relay + allowManagedProfileRelay: true + http proxyUrl
    const workDualOptIn = NousProfileConfigSchema.safeParse({
      ...workBase,
      networkBoundary: "lan_with_relay",
      hub: {
        ...workBase.hub,
        relay: {
          enabled: true,
          relayUrl: "wss://relay.example.org/ws",
          allowManagedProfileRelay: true,
          proxyUrl: "http://127.0.0.1:7897",
        },
      },
    });
    expect(workDualOptIn.success).toBe(true);

    // Reject invalid proxyUrl scheme
    expect(
      HubRelayConfigSchema.safeParse({
        enabled: true,
        relayUrl: "wss://relay.example.org/ws",
        proxyUrl: "socks5://127.0.0.1:1080",
      }).success,
    ).toBe(false);
  });
});
