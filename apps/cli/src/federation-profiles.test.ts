import { mkdirSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import {
  initProfile,
  loadProfile,
  profileConfigPath,
  validateProfilesIsolation,
} from "./profiles.js";
import { startHubRuntime } from "./runtime.js";

describe("@nous/cli: Federation peer profile validation & HubServer wiring", () => {
  const cleanups: Array<() => Promise<void> | void> = [];

  afterEach(async () => {
    for (const fn of cleanups.splice(0).reverse()) {
      try {
        await fn();
      } catch {
        // ignore cleanup errors
      }
    }
  });

  function makeTempRoot(prefix: string): string {
    const dir = join(tmpdir(), `${prefix}-${Date.now()}-${Math.random().toString(36).slice(2, 6)}`);
    mkdirSync(dir, { recursive: true });
    cleanups.push(() => rmSync(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 }));
    return dir;
  }

  it("validates unidirectional federation, flags self-loops and intranet bidirectional cycles, and warns on non-intranet bidirectional cycles", () => {
    const baseDir = makeTempRoot("nous-cli-fed-validate");
    initProfile({ profile: "work", baseDir, port: 19787 });
    initProfile({ profile: "oss", baseDir, port: 19789 });
    initProfile({ profile: "home", baseDir, port: 19788 });

    // 1. Clean unidirectional work (intranet_only) -> oss (local_only)
    const workCfg = loadProfile("work", baseDir);
    workCfg.hub.federationPeers = [
      {
        id: "oss",
        label: "Maintainer Hub",
        hubUrl: "http://127.0.0.1:19789",
        targetProfile: "oss",
        tokenEnv: "OSS_HUB_API_TOKEN",
        allowedBots: ["MaintainerBot"],
        allowedCallerBots: [],
        dlp: { enabled: true, blockPatterns: ["internal-only-codename"] },
      },
    ];
    writeFileSync(profileConfigPath("work", baseDir), JSON.stringify(workCfg, null, 2), "utf-8");

    const clean = validateProfilesIsolation(["work", "oss"], baseDir);
    expect(clean.isolated).toBe(true);
    expect(clean.violations).toEqual([]);
    expect(clean.warnings).toEqual([]);

    // 2. Adding reverse peer on oss -> work creates bidirectional cycle crossing intranet_only -> violation!
    const ossCfg = loadProfile("oss", baseDir);
    ossCfg.hub.federationPeers = [
      {
        id: "work-rev",
        label: "Work Hub",
        hubUrl: "http://127.0.0.1:19787",
        targetProfile: "work",
        allowedBots: [],
        allowedCallerBots: [],
      },
    ];
    writeFileSync(profileConfigPath("oss", baseDir), JSON.stringify(ossCfg, null, 2), "utf-8");

    const intranetCycle = validateProfilesIsolation(["work", "oss"], baseDir);
    expect(intranetCycle.isolated).toBe(false);
    expect(
      intranetCycle.violations.some(
        (v) => v.includes("bidirectional federation cycle") && v.includes("intranet_only"),
      ),
    ).toBe(true);

    // 3. Bidirectional cycle between two non-intranet profiles (home <-> oss) emits advisory warning
    const homeCfg = loadProfile("home", baseDir);
    homeCfg.hub.federationPeers = [
      {
        id: "oss",
        label: "OSS Hub",
        hubUrl: "http://127.0.0.1:19789",
        allowedBots: [],
        allowedCallerBots: [],
      },
    ];
    writeFileSync(profileConfigPath("home", baseDir), JSON.stringify(homeCfg, null, 2), "utf-8");

    ossCfg.hub.federationPeers = [
      {
        id: "home",
        label: "Home Hub",
        hubUrl: "http://127.0.0.1:19788",
        allowedBots: [],
        allowedCallerBots: [],
      },
    ];
    writeFileSync(profileConfigPath("oss", baseDir), JSON.stringify(ossCfg, null, 2), "utf-8");

    const nonIntranetCycle = validateProfilesIsolation(["home", "oss"], baseDir);
    expect(nonIntranetCycle.isolated).toBe(true);
    expect(
      nonIntranetCycle.warnings.some((w) => w.includes("bidirectional federation cycle")),
    ).toBe(true);

    // 4. Self-loop peer URL matching profile's own Hub port -> violation
    homeCfg.hub.federationPeers = [
      {
        id: "self-loop",
        label: "Self",
        hubUrl: "http://localhost:19788",
        allowedBots: [],
        allowedCallerBots: [],
      },
    ];
    writeFileSync(profileConfigPath("home", baseDir), JSON.stringify(homeCfg, null, 2), "utf-8");
    const selfLoop = validateProfilesIsolation(["home"], baseDir);
    expect(selfLoop.isolated).toBe(false);
    expect(selfLoop.violations.some((v) => v.includes("self-loops"))).toBe(true);
  });

  it("wires profile federationPeers & credentials.env into HubServer and sanitizes GET /api/v1/federation/peers", async () => {
    const baseDir = makeTempRoot("nous-cli-fed-runtime");
    initProfile({ profile: "work", baseDir, port: 19887 });

    const workCfg = loadProfile("work", baseDir);
    workCfg.hub.federationPeers = [
      {
        id: "oss",
        label: "Maintainer Hub",
        hubUrl: "http://127.0.0.1:19999",
        targetProfile: "oss",
        tokenEnv: "OSS_PEER_SECRET_TOKEN",
        tokenFile: "/restricted/secret-peer.env",
        allowedBots: ["MaintainerBot"],
        allowedCallerBots: ["CoordBot"],
        dlp: {
          enabled: true,
          blockPatterns: ["top-secret-internal-domain\\.example"],
        },
      },
    ];
    writeFileSync(profileConfigPath("work", baseDir), JSON.stringify(workCfg, null, 2), "utf-8");
    const syntheticRuntimeApiToken = ["nous", "_work_runtime_token_1234567890"].join("");
    const syntheticPeerSecretToken = ["nous", "_oss_peer_secret_abcdef1234567890"].join("");
    writeFileSync(
      workCfg.paths.credentialsFile,
      [
        `NOUS_API_TOKEN=${syntheticRuntimeApiToken}`,
        "NOUS_HMAC_SECRET=0123456789abcdef0123456789abcdef0123456789abcdef0123456789abcdef",
        `OSS_PEER_SECRET_TOKEN=${syntheticPeerSecretToken}`,
        "",
      ].join("\n"),
      "utf-8",
    );

    const started = await startHubRuntime({
      profile: "work",
      profilesRoot: baseDir,
      port: 0,
    });
    cleanups.push(() => started.hub.stop());

    const res = await fetch(`${started.info.baseUrl}/api/v1/federation/peers`, {
      headers: {
        authorization: `Bearer ${started.hub.apiToken}`,
      },
    });
    expect(res.status).toBe(200);
    const rawText = await res.text();
    expect(rawText).not.toContain("OSS_PEER_SECRET_TOKEN");
    expect(rawText).not.toContain(syntheticPeerSecretToken);
    expect(rawText).not.toContain("/restricted/secret-peer.env");
    expect(rawText).not.toContain("top-secret-internal-domain");

    const body = JSON.parse(rawText) as { peers: Array<Record<string, unknown>> };
    expect(body.peers).toEqual([
      {
        id: "oss",
        label: "Maintainer Hub",
        targetProfile: "oss",
        hubUrl: "http://127.0.0.1:19999",
        allowedBots: ["MaintainerBot"],
        allowedCallerBots: ["CoordBot"],
        dlpEnabled: true,
      },
    ]);
  });
});
