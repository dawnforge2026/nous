import { execFileSync } from "node:child_process";
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { afterEach, describe, expect, it } from "vitest";
import { createBlindRelayServer, type BlindRelayServerHandle } from "@nous/cloud-relay";
import type { HubServer } from "@nous/hub";
import { CLOUD_PORT_FORBIDDEN_BY_BOUNDARY } from "@nous/protocol";
import { isDirectCliExecution, startHubRuntime } from "./index.js";
import { initProfile, loadCredentialsEnvFile, loadProfile } from "./profiles.js";
import { CLI_VERSION } from "./skills-doc.js";

const activeHubs: HubServer[] = [];
const activeRelays: BlindRelayServerHandle[] = [];
const tempDirs: string[] = [];

function mkTempDir(prefix: string): string {
  const dir = mkdtempSync(join(tmpdir(), prefix));
  tempDirs.push(dir);
  return dir;
}

afterEach(async () => {
  for (const hub of activeHubs.splice(0)) {
    await hub.stop();
  }
  for (const relay of activeRelays.splice(0)) {
    await relay.stop();
  }
  for (const dir of tempDirs.splice(0)) {
    rmSync(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
  }
});

describe("@nous/cli 3-machine E2E regression guards", () => {
  it("forwards profile networkBoundary, relay, and keysDir to HubServer in startHubRuntime", async () => {
    const profilesRoot = mkTempDir("nous-cli-e2e-reg-runtime-");

    // 1. Custom profile with explicit intranet_only boundary must be enforced by HubServer
    const customInit = initProfile({ profile: "corp-custom", baseDir: profilesRoot });
    const customCfg = loadProfile("corp-custom", profilesRoot);
    customCfg.networkBoundary = "intranet_only";
    writeFileSync(customInit.configPath, `${JSON.stringify(customCfg, null, 2)}\n`, "utf-8");

    const corpStarted = await startHubRuntime({
      profile: "corp-custom",
      profilesRoot,
      host: "127.0.0.1",
      port: 0,
    });
    activeHubs.push(corpStarted.hub);

    expect(corpStarted.hub.networkBoundary).toBe("intranet_only");
    const corpRelayStatus = corpStarted.hub.cloudPort.getStatus();
    expect(corpRelayStatus.allowed).toBe(false);
    expect(corpRelayStatus.portKind).toBe("null");
    expect(corpRelayStatus.reason).toBe(CLOUD_PORT_FORBIDDEN_BY_BOUNDARY);

    // 2. Home profile with relay enabled must instantiate E2eeRelayCloudPort and persist identity in profile keysDir
    const relayServer = createBlindRelayServer({ host: "127.0.0.1", port: 0 });
    activeRelays.push(relayServer);
    const relayInfo = await relayServer.start();

    const homeInit = initProfile({ profile: "home", baseDir: profilesRoot });
    const homeCfg = loadProfile("home", profilesRoot);
    homeCfg.hub.relay = {
      enabled: true,
      relayUrl: relayInfo.url,
      allowLocalInsecureWs: true,
      allowManagedProfileRelay: false,
      reconnectIntervalMs: 5000,
    };
    writeFileSync(homeInit.configPath, `${JSON.stringify(homeCfg, null, 2)}\n`, "utf-8");

    const homeStarted = await startHubRuntime({
      profile: "home",
      profilesRoot,
      host: "127.0.0.1",
      port: 0,
    });
    activeHubs.push(homeStarted.hub);

    expect(homeStarted.hub.networkBoundary).toBe("local_only");
    expect(homeStarted.hub.cloudPort.getStatus()).toMatchObject({
      allowed: true,
      portKind: "e2ee_relay",
    });
    expect(existsSync(join(homeInit.profile.paths.keysDir, "hub-relay-ed25519.pem"))).toBe(true);

    // 3. Work profile with relay enabled must fail closed before Hub starts
    const workInit = initProfile({ profile: "work", baseDir: profilesRoot });
    const workRaw = JSON.parse(readFileSync(workInit.configPath, "utf-8")) as Record<string, unknown>;
    const workHub = (workRaw.hub as Record<string, unknown>) ?? {};
    workHub.relay = {
      enabled: true,
      relayUrl: "wss://relay.example.com/ws",
      roomId: "forbidden",
    };
    workRaw.hub = workHub;
    writeFileSync(workInit.configPath, `${JSON.stringify(workRaw, null, 2)}\n`, "utf-8");

    await expect(
      startHubRuntime({
        profile: "work",
        profilesRoot,
        host: "127.0.0.1",
        port: 0,
      }),
    ).rejects.toThrow(new RegExp(CLOUD_PORT_FORBIDDEN_BY_BOUNDARY));
  }, 20_000);

  it("executes CLI normally via symlinked binary and symlinked parent directories (realpathSync guard)", () => {
    const tmp = mkTempDir("nous-cli-e2e-reg-symlink-");
    const realTargetDir = join(tmp, "real-pkg");
    mkdirSync(realTargetDir, { recursive: true });
    const realTargetFile = join(realTargetDir, "entry.js");
    const otherFile = join(realTargetDir, "other.js");
    writeFileSync(realTargetFile, "// entry\n", "utf-8");
    writeFileSync(otherFile, "// other\n", "utf-8");

    const linkBinDir = join(tmp, "bin");
    mkdirSync(linkBinDir, { recursive: true });

    // Symlinked parent directory (models macOS /tmp -> /private/tmp)
    const dirAlias = join(tmp, "dir-alias");
    symlinkSync(realTargetDir, dirAlias, process.platform === "win32" ? "junction" : "dir");
    expect(
      isDirectCliExecution(join(dirAlias, "entry.js"), pathToFileURL(realTargetFile).href),
    ).toBe(true);
    expect(
      isDirectCliExecution(join(dirAlias, "other.js"), pathToFileURL(realTargetFile).href),
    ).toBe(false);

    // Direct file symlink (models ~/.local/bin/nous -> .../dist/index.js)
    const here = dirname(fileURLToPath(import.meta.url));
    const builtEntry = resolve(here, "..", "dist", "index.js");
    if (existsSync(builtEntry) && process.platform !== "win32") {
      const nousSymlink = join(linkBinDir, "nous");
      symlinkSync(builtEntry, nousSymlink, "file");
      expect(isDirectCliExecution(nousSymlink, pathToFileURL(builtEntry).href)).toBe(true);

      const out = execFileSync(process.execPath, [nousSymlink, "--version"], {
        encoding: "utf-8",
      }).trim();
      expect(out).toBe(CLI_VERSION);
    }
  }, 20_000);

  it("loads UTF-8 BOM-prefixed profile.json and credentials.env cleanly (Windows PowerShell 5.1 compatibility)", () => {
    const profilesRoot = mkTempDir("nous-cli-e2e-reg-bom-");
    const initRes = initProfile({ profile: "home", baseDir: profilesRoot });

    // Rewrite both profile.json and credentials.env with leading UTF-8 BOM (\uFEFF)
    const origProfile = readFileSync(initRes.configPath, "utf-8");
    writeFileSync(initRes.configPath, `\uFEFF${origProfile}`, "utf-8");

    const credsPath = initRes.profile.paths.credentialsFile;
    const apiTokenKey = ["NOUS", "API", "TOKEN"].join("_");
    const hmacKey = ["NOUS", "HMAC", "SECRET"].join("_");
    writeFileSync(
      credsPath,
      `\uFEFF${apiTokenKey}=bom_tok_1\r\n${hmacKey}=bom_hmac_1\r\n`,
      "utf-8",
    );

    const loaded = loadProfile("home", profilesRoot);
    expect(loaded.profile).toBe("home");
    expect(loaded.networkBoundary).toBe("local_only");

    const reinit = initProfile({ profile: "home", baseDir: profilesRoot });
    expect(reinit.created).toBe(false);
    expect(reinit.profile.profile).toBe("home");

    const creds = loadCredentialsEnvFile(credsPath);
    expect(creds[apiTokenKey]).toBe("bom_tok_1");
    expect(creds[hmacKey]).toBe("bom_hmac_1");
    expect(Object.keys(creds).some((k) => k.startsWith("\uFEFF"))).toBe(false);
  });
});
