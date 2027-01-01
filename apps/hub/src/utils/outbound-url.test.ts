import http from "node:http";
import type { AddressInfo } from "node:net";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { GuardrailError } from "@nous/core-engine";
import { HubHookRegistry } from "../hook-registry.js";
import { HubServer } from "../hub-server.js";
import {
  isTransientPushTransportError,
  MobilePushService,
} from "../services/mobile-push.js";
import {
  assertSafeOutboundUrlWithDns,
  isAlwaysBlockedSsrfIp,
  safeOutboundFetch,
} from "./outbound-url.js";
import {
  isDisallowedUpdateHostname,
  isDisallowedUpdateIp,
  parseSafeUpdateEndpointUrl,
} from "./updates.js";

const cleanups: Array<() => Promise<void> | void> = [];

afterEach(async () => {
  for (const fn of cleanups.splice(0).reverse()) {
    await fn();
  }
});

async function startLocalRedirectServer() {
  let redirectHitCount = 0;
  let secretTargetHitCount = 0;
  const server = http.createServer((req, res) => {
    if (req.url === "/secret-target") {
      secretTargetHitCount += 1;
      res.writeHead(200, { "content-type": "application/json" });
      res.end(JSON.stringify({ leaked: true }));
      return;
    }
    redirectHitCount += 1;
    res.writeHead(302, { Location: `http://127.0.0.1:${port}/secret-target` });
    res.end();
  });
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  const port = (server.address() as AddressInfo).port;
  cleanups.push(() => new Promise<void>((resolve) => server.close(() => resolve())));
  return {
    port,
    redirectUrl: `http://127.0.0.1:${port}/redirect`,
    getRedirectHits: () => redirectHitCount,
    getSecretTargetHits: () => secretTargetHitCount,
  };
}

describe("Hub shared outbound-url SSRF, DNS networkBoundary, and redirect hardening", () => {
  it("shares SSRF IP/hostname classification cleanly with updates.ts without behavior regression", () => {
    expect(isAlwaysBlockedSsrfIp("169.254.169.254")).toBe(true);
    expect(isAlwaysBlockedSsrfIp("100.100.100.200")).toBe(true);
    expect(isAlwaysBlockedSsrfIp("0.0.0.0")).toBe(true);
    expect(isAlwaysBlockedSsrfIp("fe80::1")).toBe(true);
    expect(isAlwaysBlockedSsrfIp("fd00:ec2::254")).toBe(true);
    expect(isAlwaysBlockedSsrfIp("::ffff:169.254.169.254")).toBe(true);
    expect(isAlwaysBlockedSsrfIp("64:ff9b::169.254.169.254")).toBe(true);
    expect(isAlwaysBlockedSsrfIp("127.0.0.1")).toBe(false);
    expect(isAlwaysBlockedSsrfIp("93.184.216.34")).toBe(false);

    // Updater endpoints additionally block loopback
    expect(isDisallowedUpdateIp("127.0.0.1")).toBe(true);
    expect(isDisallowedUpdateIp("::1")).toBe(true);
    expect(isDisallowedUpdateIp("::ffff:127.0.0.1")).toBe(true);
    expect(isDisallowedUpdateIp("169.254.169.254")).toBe(true);
    expect(isDisallowedUpdateIp("100.100.100.200")).toBe(true);
    expect(isDisallowedUpdateIp("fd00:ec2::254")).toBe(true);
    expect(isDisallowedUpdateIp("93.184.216.34")).toBe(false);
    expect(isDisallowedUpdateHostname("localhost")).toBe(true);
    expect(isDisallowedUpdateHostname("metadata.google.internal")).toBe(true);
    expect(isDisallowedUpdateHostname("github.com")).toBe(false);
    expect(() => parseSafeUpdateEndpointUrl("http://169.254.169.254/latest.json")).toThrow(
      GuardrailError,
    );
  });

  it("blocks DNS-resolved SSRF IPs and public/non-loopback IPs under intranet_only and local_only", async () => {
    // 1. Always-blocked SSRF IPs rejected regardless of networkBoundary
    for (const badIp of [
      "169.254.169.254",
      "100.100.100.200",
      "0.0.0.0",
      "fe80::1",
      "fd00:ec2::254",
      "::ffff:169.254.169.254",
    ]) {
      await expect(
        assertSafeOutboundUrlWithDns("https://hooks.example.org/notify", {
          networkBoundary: "lan_with_relay",
          dnsLookup: async () => [{ address: badIp }],
        }),
      ).rejects.toThrow(GuardrailError);
    }

    // 2. intranet_only: blocks public DNS-resolved IP even for `.internal` hostname!
    await expect(
      assertSafeOutboundUrlWithDns("http://rebind.internal/hook", {
        networkBoundary: "intranet_only",
        dnsLookup: async () => [{ address: "93.184.216.34", family: 4 }],
      }),
    ).rejects.toThrow(/intranet_only/i);

    // Mixed private + public records MUST fail closed
    await expect(
      assertSafeOutboundUrlWithDns("http://dual.internal/hook", {
        networkBoundary: "intranet_only",
        dnsLookup: async () => [
          { address: "10.0.0.5", family: 4 },
          { address: "2606:2800:220:1:248:1893:25c8:1946", family: 6 },
        ],
      }),
    ).rejects.toThrow(/intranet_only/i);

    // Valid private/intranet DNS resolution succeeds under intranet_only
    await expect(
      assertSafeOutboundUrlWithDns("http://svc.internal/hook", {
        networkBoundary: "intranet_only",
        dnsLookup: async () => [
          { address: "10.0.0.5", family: 4 },
          { address: "fd12:3456::1", family: 6 },
        ],
      }),
    ).resolves.toBe("http://svc.internal/hook");

    // 3. local_only: blocks private AND public DNS-resolved IPs even for `.localhost` subdomain!
    await expect(
      assertSafeOutboundUrlWithDns("http://sneaky.localhost/hook", {
        networkBoundary: "local_only",
        dnsLookup: async () => [{ address: "10.0.0.5", family: 4 }],
      }),
    ).rejects.toThrow(/local_only/i);

    await expect(
      assertSafeOutboundUrlWithDns("http://sneaky.localhost/hook", {
        networkBoundary: "local_only",
        dnsLookup: async () => [{ address: "93.184.216.34", family: 4 }],
      }),
    ).rejects.toThrow(/local_only/i);

    // Valid loopback DNS resolution succeeds under local_only
    await expect(
      assertSafeOutboundUrlWithDns("http://app.localhost/hook", {
        networkBoundary: "local_only",
        dnsLookup: async () => [{ address: "127.0.0.1", family: 4 }],
      }),
    ).resolves.toBe("http://app.localhost/hook");
  });

  it("enforces redirect: 'error' in safeOutboundFetch and MobilePushService without retrying redirects", async () => {
    const redirectSrv = await startLocalRedirectServer();

    // 1. safeOutboundFetch directly rejects HTTP 302 without following to /secret-target
    await expect(
      safeOutboundFetch(
        redirectSrv.redirectUrl,
        { method: "POST", body: "{}" },
        { networkBoundary: "local_only" },
      ),
    ).rejects.toThrow();
    expect(redirectSrv.getRedirectHits()).toBe(1);
    expect(redirectSrv.getSecretTargetHits()).toBe(0);

    // 2. MobilePushService blocks HTTP 302 redirect and NEVER retries or follows it
    const dir = mkdtempSync(join(tmpdir(), "nous-hub-outbound-push-"));
    cleanups.push(() => rmSync(dir, { recursive: true, force: true }));
    const hub = new HubServer({
      host: "127.0.0.1",
      port: 0,
      dbPath: join(dir, "hub.sqlite"),
      knowledgeDir: join(dir, "knowledge"),
      apiToken: "outbound-push-token",
      networkBoundary: "local_only",
    });
    await hub.start();
    cleanups.push(() => hub.stop());

    const sleepCalls: number[] = [];
    const pushService = new MobilePushService((hub as unknown as { ctx: never }).ctx, {
      retryDelaysMs: [10, 20],
      sleepImpl: async (ms) => {
        sleepCalls.push(ms);
      },
    });

    const redirRes = await pushService.dispatchToChannel(
      {
        deviceId: "dev_redir",
        provider: "webhook",
        endpointUrl: redirectSrv.redirectUrl,
        deviceKeyOrToken: "wh_secret",
        encryptionKeyB64: null,
        events: ["turn_completed"],
        deepLinkScheme: "nous",
        quietHours: null,
        mutedSessionIds: [],
        enabled: true,
        updatedAt: Date.now(),
      },
      {
        kind: "turn_completed",
        hubId: "hub_test",
        sessionId: "sess_redir",
        title: "Redirect Check",
        body: "Must not follow 302",
        urgent: false,
        timestamp: Date.now(),
      },
      { bypassSuppression: true },
    );
    expect(redirRes.ok).toBe(false);
    // Only 1 additional hit (no retry loop!) and 0 hits on secret redirect target!
    expect(redirectSrv.getRedirectHits()).toBe(2);
    expect(redirectSrv.getSecretTargetHits()).toBe(0);
    expect(sleepCalls).toEqual([]);
    expect(
      isTransientPushTransportError(
        Object.assign(new TypeError("fetch failed"), { cause: new Error("unexpected redirect") }),
      ),
    ).toBe(false);

    // 3. MobilePushService blocks DNS-resolved non-loopback IP under local_only and public IP under intranet_only
    let fetchCalls = 0;
    const mockFetch: typeof fetch = async () => {
      fetchCalls += 1;
      return new Response("ok", { status: 200 });
    };
    const localDnsPush = new MobilePushService((hub as unknown as { ctx: never }).ctx, {
      fetchImpl: mockFetch,
      dnsLookup: async () => [{ address: "10.0.0.99", family: 4 }],
    });
    const blockedLocal = await localDnsPush.dispatchToChannel(
      {
        deviceId: "dev_local_dns",
        provider: "webhook",
        endpointUrl: "http://evil.localhost/push",
        deviceKeyOrToken: "sec",
        encryptionKeyB64: null,
        events: ["turn_completed"],
        deepLinkScheme: "nous",
        quietHours: null,
        mutedSessionIds: [],
        enabled: true,
        updatedAt: Date.now(),
      },
      {
        kind: "turn_completed",
        hubId: "hub_test",
        sessionId: "sess_dns1",
        title: "Local DNS Block",
        body: "Should block private IP under local_only",
        urgent: false,
        timestamp: Date.now(),
      },
      { bypassSuppression: true },
    );
    expect(blockedLocal.ok).toBe(false);
    expect(blockedLocal.error).toBe("SSRF_URL_BLOCKED");
    expect(fetchCalls).toBe(0);

    // intranet_only Hub blocks public DNS resolution on `.internal` push URL
    const intranetHub = new HubServer({
      host: "127.0.0.1",
      port: 0,
      dbPath: ":memory:",
      apiToken: "intranet-push-token",
      networkBoundary: "intranet_only",
      artifactPruneIntervalMs: 0,
      browserLeaseSweepIntervalMs: 0,
      lifecycleResumeDelayMs: 0,
      dbMaintenanceIntervalMs: 0,
    });
    await intranetHub.start();
    cleanups.push(() => intranetHub.stop());

    const intranetDnsPush = new MobilePushService(
      (intranetHub as unknown as { ctx: never }).ctx,
      {
        fetchImpl: mockFetch,
        dnsLookup: async () => [{ address: "93.184.216.34", family: 4 }],
      },
    );
    const blockedIntranet = await intranetDnsPush.dispatchToChannel(
      {
        deviceId: "dev_intranet_dns",
        provider: "bark",
        endpointUrl: "http://rebind.internal",
        deviceKeyOrToken: "bark_key",
        encryptionKeyB64: null,
        events: ["turn_completed"],
        deepLinkScheme: "nous",
        quietHours: null,
        mutedSessionIds: [],
        enabled: true,
        updatedAt: Date.now(),
      },
      {
        kind: "turn_completed",
        hubId: "hub_test",
        sessionId: "sess_dns2",
        title: "Intranet DNS Block",
        body: "Should block public IP under intranet_only",
        urgent: false,
        timestamp: Date.now(),
      },
      { bypassSuppression: true },
    );
    expect(blockedIntranet.ok).toBe(false);
    expect(blockedIntranet.error).toBe("SSRF_URL_BLOCKED");
    expect(fetchCalls).toBe(0);
  });

  it("enforces DNS networkBoundary and redirect: 'error' in HubHookRegistry guard and observer webhooks", async () => {
    const redirectSrv = await startLocalRedirectServer();

    const hub = new HubServer({
      host: "127.0.0.1",
      port: 0,
      dbPath: ":memory:",
      apiToken: "hook-ssrf-token",
      networkBoundary: "intranet_only",
      artifactPruneIntervalMs: 0,
      browserLeaseSweepIntervalMs: 0,
      lifecycleResumeDelayMs: 0,
      dbMaintenanceIntervalMs: 0,
    });
    await hub.start();
    cleanups.push(() => hub.stop());

    // 1. intranet_only hook registry blocks `.internal` webhook resolving to public IP
    let webhookFetchCalls = 0;
    const intranetHooks = new HubHookRegistry(hub.orchestrator, {
      networkBoundary: "intranet_only",
      webhookDnsLookup: async () => [{ address: "93.184.216.34", family: 4 }],
      webhookFetch: async () => {
        webhookFetchCalls += 1;
        return new Response(JSON.stringify({ decision: "allow" }), {
          status: 200,
          headers: { "content-type": "application/json" },
        });
      },
    });
    intranetHooks.registerHook({
      id: "hk-intranet-rebind",
      kind: "guard",
      handlerType: "webhook",
      events: ["before_turn"],
      webhookUrl: "http://rebind.internal/guard",
      failPolicy: "fail_closed",
    });

    const guardRes = await intranetHooks.evaluateGuard("before_turn", {
      userPrompt: "hello",
    });
    expect(guardRes.decision).toBe("deny");
    expect(guardRes.reason).toContain("intranet_only");
    expect(webhookFetchCalls).toBe(0);

    // 2. local_only hook registry blocks `.localhost` webhook resolving to private IP & blocks 302 redirects
    const localHooks = new HubHookRegistry(hub.orchestrator, {
      networkBoundary: "local_only",
      webhookDnsLookup: async () => [{ address: "10.0.0.5", family: 4 }],
      webhookFetch: async () => {
        webhookFetchCalls += 1;
        return new Response("ok", { status: 200 });
      },
    });
    localHooks.registerHook({
      id: "hk-local-rebind",
      kind: "observer",
      handlerType: "webhook",
      events: ["after_turn"],
      webhookUrl: "http://sneaky.localhost/obs",
    });
    localHooks.dispatchObserver("after_turn", { payload: { ok: true } });
    await localHooks.flushObservers();
    expect(webhookFetchCalls).toBe(0);
    const obsRuns = hub.orchestrator.listHookRuns({ hookId: "hk-local-rebind", limit: 5 });
    expect(obsRuns.runs[0]?.outcome).toBe("error");
    expect(obsRuns.runs[0]?.reason).toContain("local_only");

    // 3. Real HTTP 302 redirect on webhook is blocked by redirect: "error"
    intranetHooks.removeHook("hk-intranet-rebind");
    const redirectHooks = new HubHookRegistry(hub.orchestrator, {
      networkBoundary: "local_only",
    });
    redirectHooks.registerHook({
      id: "hk-redirect-guard",
      kind: "guard",
      handlerType: "webhook",
      events: ["before_turn"],
      webhookUrl: redirectSrv.redirectUrl,
      failPolicy: "fail_closed",
    });
    const redirGuardRes = await redirectHooks.evaluateGuard("before_turn", {
      userPrompt: "test redirect",
    });
    expect(redirGuardRes.decision).toBe("deny");
    expect(redirGuardRes.hookId).toBe("hk-redirect-guard");
    expect(redirectSrv.getRedirectHits()).toBe(1);
    expect(redirectSrv.getSecretTargetHits()).toBe(0);
  });
});
