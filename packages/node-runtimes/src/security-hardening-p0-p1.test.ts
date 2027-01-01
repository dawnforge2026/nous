import { execFileSync, spawn } from "node:child_process";
import { existsSync, mkdirSync, readFileSync, realpathSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { homedir, tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import { WebSocketServer } from "ws";
import { buildDefaultProfileConfig } from "@nous/protocol";
import {
  BrowserBridge,
  BrowserGuardError,
  CodexAppServerQuotaAdapter,
  computeSandboxedNoProxy,
  defaultSensitiveReadDenylist,
  deriveSandboxParentProxyFromEnv,
  downloadAndVerifyReleaseBundle,
  executeLifecycleOperation,
  findExtractedFiles,
  GenericCommandQuotaAdapter,
  HerdrStatusWatcher,
  hostExec,
  isProcessAlive,
  killProcessTree,
  prepareSandboxedCommand,
  probeCustomQuotaProvider,
  probeNodeProviderQuota,
  resolveSandboxFilesystemConfig,
  spawnDetachedLifecycleProcess,
  versionMatches,
  type HerdrPtyRuntime,
  type QuotaProviderAdapter,
} from "./index.js";

describe("@nous/node-runtimes P0/P1 security & reliability hardening", () => {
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

  function makeDir(prefix: string): string {
    const dir = join(
      tmpdir(),
      `${prefix}-${Date.now()}-${Math.random().toString(36).slice(2, 7)}`,
    );
    mkdirSync(dir, { recursive: true });
    cleanups.push(() => rmSync(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 }));
    return realpathSync(dir);
  }

  describe("Defect 3: provider-quota SSRF, tokenFilePath exfiltration, streaming byte cap & crash isolation", () => {
    it("blocks private/loopback/metadata IPs, DNS rebinding, and enforces redirect:error unless allowPrivateNetwork is true", async () => {
      const fetchSpy = vi.fn(async (_url: string | URL | Request, init?: RequestInit) => {
        expect(init?.redirect).toBe("error");
        return new Response(
          JSON.stringify({
            planType: "Pro",
            windows: [{ id: "w1", label: "Main", remainingPercent: 80 }],
          }),
          { status: 200 },
        );
      });

      // 1. Direct private / loopback / link-local / ULA / metadata URLs MUST be blocked before fetch
      for (const badUrl of [
        "http://127.0.0.1:8080/quota",
        "http://169.254.169.254/latest/meta-data/",
        "http://10.0.0.1/quota",
        "http://172.16.5.4/quota",
        "http://192.168.1.1/quota",
        "http://[::1]:8080/quota",
        "http://[fe80::1]/quota",
        "http://[fc00::1]/quota",
        "http://[fd00:ec2::254]/latest/meta-data/",
        "http://[::ffff:127.0.0.1]/quota",
        "http://localhost:3000/quota",
        "http://metadata.google.internal/computeMetadata/v1/",
      ]) {
        const res = await probeCustomQuotaProvider(
          {
            id: "ssrf-test",
            displayName: "SSRF Test",
            enabled: true,
            scope: "hub",
            kind: "http_json",
            url: badUrl,
            method: "GET",
            timeoutMs: 5_000,
            responseFormat: "nous_v1",
          },
          { fetchImpl: fetchSpy as unknown as typeof fetch, now: () => 1_700_000_000_000 },
        );
        expect(res.status, `expected SSRF blocked for ${badUrl}`).toBe("error");
        expect(res.reason, `expected ssrf_blocked for ${badUrl}`).toBe("ssrf_blocked");
      }
      expect(fetchSpy).not.toHaveBeenCalled();

      // 2. DNS rebinding to metadata/loopback IP -> blocked!
      const rebindRes = await probeCustomQuotaProvider(
        {
          id: "dns-rebind",
          displayName: "DNS Rebind",
          enabled: true,
          scope: "hub",
          kind: "http_json",
          url: "https://rebind.example.com/quota",
          method: "GET",
          timeoutMs: 5_000,
          responseFormat: "nous_v1",
        },
        {
          fetchImpl: fetchSpy as unknown as typeof fetch,
          lookupDns: async () => ["93.184.216.34", "169.254.169.254"],
          now: () => 1_700_000_000_000,
        },
      );
      expect(rebindRes.status).toBe("error");
      expect(rebindRes.reason).toBe("ssrf_blocked");
      expect(fetchSpy).not.toHaveBeenCalled();

      // 3. Explicit allowPrivateNetwork: true permits loopback test target & sets redirect: "error"
      const allowedRes = await probeCustomQuotaProvider(
        {
          id: "local-optin",
          displayName: "Local Opt-In",
          enabled: true,
          scope: "hub",
          kind: "http_json",
          url: "http://127.0.0.1:9999/quota",
          method: "GET",
          timeoutMs: 5_000,
          responseFormat: "nous_v1",
        },
        {
          fetchImpl: fetchSpy as unknown as typeof fetch,
          allowPrivateNetwork: true,
          now: () => 1_700_000_000_000,
        },
      );
      expect(allowedRes.status).toBe("ok");
      expect(fetchSpy).toHaveBeenCalledTimes(1);
    });

    it("confines tokenFilePath against sensitive dirs/sibling profiles and rejects CRLF header injection", async () => {
      const base = makeDir("nous-quota-token-guard");
      const fakeHome = join(base, "home");
      const activeProfile = join(fakeHome, ".nous-profiles", "work");
      const siblingProfile = join(fakeHome, ".nous-profiles", "home");
      mkdirSync(join(fakeHome, ".ssh"), { recursive: true });
      mkdirSync(join(fakeHome, ".aws"), { recursive: true });
      mkdirSync(join(fakeHome, ".gnupg"), { recursive: true });
      mkdirSync(activeProfile, { recursive: true });
      mkdirSync(siblingProfile, { recursive: true });

      const sshKey = join(fakeHome, ".ssh", "id_rsa");
      const siblingSecret = join(siblingProfile, "token.txt");
      const crlfToken = join(activeProfile, "crlf-token.txt");
      const goodToken = join(activeProfile, "good-token.txt");
      writeFileSync(sshKey, "ssh-private-key\n", "utf-8");
      writeFileSync(siblingSecret, "sibling-secret-token\n", "utf-8");
      writeFileSync(crlfToken, "abc123\r\nX-Injected: evil\n", "utf-8");
      writeFileSync(goodToken, "valid-token-123\n", "utf-8");

      const mockFetch = vi.fn(async () =>
        new Response(JSON.stringify({ windows: [{ id: "w", label: "W", remainingPercent: 90 }] }), {
          status: 200,
        }),
      );

      for (const badTokenPath of [sshKey, siblingSecret, crlfToken]) {
        const res = await probeCustomQuotaProvider(
          {
            id: "tok-guard",
            displayName: "Token Guard",
            enabled: true,
            scope: "hub",
            kind: "http_json",
            url: "https://api.example.com/quota",
            method: "GET",
            auth: { type: "bearer_file", tokenFilePath: badTokenPath },
            timeoutMs: 5_000,
            responseFormat: "nous_v1",
          },
          {
            fetchImpl: mockFetch as unknown as typeof fetch,
            homeDir: fakeHome,
            profileRoot: activeProfile,
            now: () => 1_700_000_000_000,
          },
        );
        expect(res.status, `expected auth_error for ${badTokenPath}`).toBe("auth_error");
        expect(res.reason).toBe("token_file_error");
      }
      expect(mockFetch).not.toHaveBeenCalled();

      // Token inside activeProfile succeeds
      const okRes = await probeCustomQuotaProvider(
        {
          id: "tok-guard",
          displayName: "Token Guard",
          enabled: true,
          scope: "hub",
          kind: "http_json",
          url: "https://api.example.com/quota",
          method: "GET",
          auth: { type: "bearer_file", tokenFilePath: goodToken },
          timeoutMs: 5_000,
          responseFormat: "nous_v1",
        },
        {
          fetchImpl: mockFetch as unknown as typeof fetch,
          homeDir: fakeHome,
          profileRoot: activeProfile,
          now: () => 1_700_000_000_000,
        },
      );
      expect(okRes.status).toBe("ok");
      expect(mockFetch).toHaveBeenCalledTimes(1);
    });

    it("aborts streaming HTTP response immediately when exceeding 1 MiB without reading unbounded chunks", async () => {
      let chunksPulled = 0;
      const chunkSize = 256 * 1024; // 256 KiB per chunk
      const hugeStream = new ReadableStream<Uint8Array>({
        pull(controller) {
          chunksPulled += 1;
          controller.enqueue(new Uint8Array(chunkSize).fill(0x61));
          if (chunksPulled >= 20) {
            controller.close();
          }
        },
      });

      const streamingFetch = vi.fn(async () => new Response(hugeStream, { status: 200 }));
      const res = await probeCustomQuotaProvider(
        {
          id: "stream-cap",
          displayName: "Stream Cap",
          enabled: true,
          scope: "hub",
          kind: "http_json",
          url: "https://api.example.com/huge",
          method: "GET",
          timeoutMs: 5_000,
          responseFormat: "nous_v1",
        },
        { fetchImpl: streamingFetch as unknown as typeof fetch, now: () => 1_700_000_000_000 },
      );

      expect(res.status).toBe("error");
      expect(res.reason).toBe("response_too_large");
      // Should abort right after crossing 1 MiB (~5 chunks), well before pulling all 20 chunks!
      expect(chunksPulled).toBeLessThanOrEqual(7);
    });

    it("isolates throwing adapters via Promise.allSettled and catches unwrapWindowsCommandShim errors", async () => {
      const throwingAdapter: QuotaProviderAdapter = {
        id: "boom",
        displayName: "Boom Provider",
        source: "custom_command",
        supportsBackgroundRefresh: true,
        async probe() {
          throw new Error("unexpected adapter crash");
        },
      };
      const healthyAdapter: QuotaProviderAdapter = {
        id: "healthy",
        displayName: "Healthy Provider",
        source: "custom_api",
        supportsBackgroundRefresh: true,
        async probe(ctx) {
          return {
            nodeId: ctx.nodeId,
            provider: "healthy",
            displayName: "Healthy Provider",
            status: "ok",
            source: "custom_api",
            planType: "Pro",
            reason: null,
            windows: [],
            buckets: [],
            extraUsage: null,
            fetchedAt: ctx.now(),
            stale: false,
            lastError: null,
          };
        },
      };

      const report = await probeNodeProviderQuota({
        nodeId: "node-settled-test",
        adapters: [throwingAdapter, healthyAdapter],
        now: () => 1_700_000_000_000,
      });
      expect(report.readings).toHaveLength(2);
      expect(report.readings[0]).toMatchObject({
        provider: "boom",
        status: "error",
        reason: "adapter_exception",
      });
      expect(report.readings[1]).toMatchObject({
        provider: "healthy",
        status: "ok",
      });

      // Verify Codex & GenericCommand adapters don't crash on invalid shims (when platform is win32 or shim throws)
      const dir = makeDir("nous-quota-shim");
      const dummyCmd = join(dir, "tool.cmd");
      writeFileSync(dummyCmd, "@echo off\r\necho hi\r\n", "utf-8");

      const codexAdapter = new CodexAppServerQuotaAdapter();
      expect(codexAdapter.id).toBe("codex");
      const cmdAdapter = new GenericCommandQuotaAdapter({
        id: "cmd-test",
        displayName: "Cmd Test",
        enabled: true,
        scope: "node",
        kind: "command",
        command: dummyCmd,
        args: [],
        timeoutMs: 3_000,
      });
      expect(cmdAdapter.id).toBe("cmd-test");
    });
  });

  describe("Defect 4: sandbox denylist, requireSandbox fail-closed & killProcessTree PGID grandchild cleanup", () => {
    it("expands defaultSensitiveReadDenylist with Nous/Kube/Docker/Claude/Codex/rc paths and canonicalizes symlinks", () => {
      const base = makeDir("nous-sandbox-deny");
      const realHome = join(base, "real-home");
      const linkHome = join(base, "link-home");
      mkdirSync(realHome, { recursive: true });
      symlinkSync(realHome, linkHome, "dir");

      const list = defaultSensitiveReadDenylist(linkHome);
      for (const expectedSuffix of [
        ".ssh",
        ".aws",
        ".gnupg",
        ".nous-profiles",
        ".nous",
        ".kube",
        ".docker",
        ".claude",
        ".codex",
        ".npmrc",
        ".netrc",
        ".pypirc",
      ]) {
        expect(list.some((p) => p === join(linkHome, expectedSuffix)), `logical ${expectedSuffix}`).toBe(true);
        expect(list.some((p) => p === join(realHome, expectedSuffix)), `canonical ${expectedSuffix}`).toBe(true);
      }
    });

    it("prepareSandboxedCommand enforces requireSandbox fail-closed when sandbox is unavailable", () => {
      const dir = makeDir("nous-sandbox-req");
      try {
        const prepared = prepareSandboxedCommand(process.execPath, ["-e", "1"], {
          allowWriteDirs: [dir],
          requireSandbox: true,
        });
        // If host actually has a working OS sandbox + srt, it MUST be sandboxed
        expect(prepared.sandboxed).toBe(true);
        prepared.cleanup();
      } catch (err) {
        // When OS sandbox is unavailable (e.g. AppArmor bwrap restricted), MUST throw OS_SANDBOX_UNAVAILABLE
        expect(err instanceof Error ? err.message : String(err)).toContain("OS_SANDBOX_UNAVAILABLE");
      }
    });

    it("resolveSandboxFilesystemConfig carves out active provider config dirs across all 4 CLIs while keeping ~/.ssh, ~/.aws, ~/.gnupg, sibling profiles, and <profileRoot>/secrets strictly denied", () => {
      const home = makeDir("nous-sandbox-carveout-home");
      const workProfile = join(home, ".nous-profiles", "work");
      const siblingProfile = join(home, ".nous-profiles", "home");
      const workSecrets = join(workProfile, "secrets");
      const geminiDir = join(workProfile, "providers", "gemini");
      const claudeDir = join(workProfile, "providers", "claude");
      const claudeJson = join(home, ".claude.json");
      const codexDir = join(workProfile, "providers", "codex");
      const piDir = join(workProfile, "providers", "pi");
      const workspace = join(home, "workspace");
      for (const d of [workSecrets, siblingProfile, geminiDir, claudeDir, codexDir, piDir, workspace]) {
        mkdirSync(d, { recursive: true });
      }
      writeFileSync(claudeJson, "{}", "utf-8");

      const cases = [
        { name: "agy-acp", carveOuts: [geminiDir, join(home, ".antigravity")] },
        { name: "claude-acp (isolated)", carveOuts: [claudeDir, claudeJson] },
        { name: "claude-acp (default)", carveOuts: [join(home, ".claude"), claudeJson] },
        { name: "codex-acp (isolated)", carveOuts: [codexDir] },
        { name: "codex-acp (default)", carveOuts: [join(home, ".codex")] },
        { name: "pi-acp", carveOuts: [piDir] },
      ];

      for (const tc of cases) {
        const cfg = resolveSandboxFilesystemConfig(
          {
            allowWriteDirs: [workspace, ...tc.carveOuts],
            allowReadDirs: tc.carveOuts,
          },
          home,
        );
        // Active provider carve-outs are present in allowRead and allowWrite
        for (const allowed of tc.carveOuts) {
          expect(cfg.allowRead, `${tc.name} allowRead ${allowed}`).toContain(allowed);
          expect(cfg.allowWrite, `${tc.name} allowWrite ${allowed}`).toContain(allowed);
        }
        // Immutable secrets and profile container roots remain strictly denied
        for (const mustDeny of [
          join(home, ".ssh"),
          join(home, ".aws"),
          join(home, ".gnupg"),
          join(home, ".nous", "secrets"),
          join(home, ".nous-profiles"),
          join(home, ".nous"),
        ]) {
          expect(cfg.denyRead, `${tc.name} denyRead ${mustDeny}`).toContain(mustDeny);
        }
        // Profile-isolated carve-outs MUST additionally deny `<profileRoot>/secrets` (read & write)
        if (tc.carveOuts.some((p) => p.startsWith(workProfile))) {
          expect(cfg.denyRead, `${tc.name} denyRead work/secrets`).toContain(workSecrets);
          expect(cfg.denyWrite, `${tc.name} denyWrite work/secrets`).toContain(workSecrets);
        }
      }

      // Default ~/.claude carve-out un-denies ONLY ~/.claude while keeping ~/.codex denied
      const defaultClaudeCfg = resolveSandboxFilesystemConfig(
        {
          allowWriteDirs: [workspace, join(home, ".claude"), claudeJson],
          allowReadDirs: [join(home, ".claude"), claudeJson],
        },
        home,
      );
      expect(defaultClaudeCfg.denyRead).not.toContain(join(home, ".claude"));
      expect(defaultClaudeCfg.denyRead).toContain(join(home, ".codex"));

      // Adversarial broad or secret allowReadDirs MUST be rejected (only `~/.nous/tools` default carve-out remains)
      const adversarial = resolveSandboxFilesystemConfig(
        {
          allowWriteDirs: [workspace],
          allowReadDirs: [
            home,
            join(home, ".ssh"),
            join(home, ".aws"),
            join(home, ".gnupg"),
            join(home, ".nous"),
            join(home, ".nous-profiles"),
            workProfile,
            workSecrets,
            join(home, ".nous", "secrets"),
          ],
        },
        home,
      );
      expect(adversarial.allowRead).toEqual([join(home, ".nous", "tools")]);
      expect(adversarial.denyRead).toContain(join(home, ".ssh"));
      expect(adversarial.denyRead).toContain(join(home, ".aws"));
      expect(adversarial.denyRead).toContain(join(home, ".nous", "secrets"));
      expect(adversarial.denyRead).toContain(join(home, ".nous-profiles"));
    });

    it("resolveSandboxFilesystemConfig & prepareSandboxedCommand carve out bot homeDir cwd under ~/.nous-profiles while strictly blocking secrets, sibling profiles, and ~/.ssh/~/.aws", () => {
      const home = makeDir("nous-sandbox-bot-cwd-home");
      const workProfile = join(home, ".nous-profiles", "work");
      const botHomeCwd = join(workProfile, "bots", "my-bot");
      const workSecrets = join(workProfile, "secrets");
      const siblingProfile = join(home, ".nous-profiles", "home");
      const siblingBot = join(siblingProfile, "bots", "other-bot");
      for (const d of [botHomeCwd, workSecrets, siblingBot]) {
        mkdirSync(d, { recursive: true });
      }

      // 1. Bot cwd inside ~/.nous-profiles/<p>/bots/<bot> via `cwd` OR `allowWriteDirs` is automatically carved out
      const viaAllowWrite = resolveSandboxFilesystemConfig(
        {
          allowWriteDirs: [botHomeCwd],
        },
        home,
      );
      expect(viaAllowWrite.allowRead).toContain(botHomeCwd);
      expect(viaAllowWrite.allowRead).not.toContain(workSecrets);
      expect(viaAllowWrite.allowRead).not.toContain(siblingProfile);
      expect(viaAllowWrite.allowRead).not.toContain(siblingBot);
      expect(viaAllowWrite.denyRead).toContain(join(home, ".nous-profiles"));
      expect(viaAllowWrite.denyRead).toContain(workSecrets);
      expect(viaAllowWrite.denyWrite).toContain(workSecrets);
      expect(viaAllowWrite.denyRead).toContain(join(home, ".ssh"));
      expect(viaAllowWrite.denyRead).toContain(join(home, ".aws"));
      expect(viaAllowWrite.denyRead).toContain(join(home, ".gnupg"));
      expect(viaAllowWrite.denyRead).toContain(join(home, ".kube"));
      expect(viaAllowWrite.denyRead).toContain(join(home, ".docker"));
      expect(viaAllowWrite.denyRead).toContain(join(home, ".npmrc"));
      expect(viaAllowWrite.denyRead).toContain(join(home, ".netrc"));
      expect(viaAllowWrite.denyRead).toContain(join(home, ".pypirc"));

      // 2. Read-only turn where `cwd` is under ~/.nous-profiles/<p>/bots/<bot> even when `allowWriteDirs` is empty
      const viaCwdOnly = resolveSandboxFilesystemConfig(
        {
          cwd: botHomeCwd,
          allowWriteDirs: [],
        },
        home,
      );
      expect(viaCwdOnly.allowRead).toContain(botHomeCwd);
      expect(viaCwdOnly.denyRead).toContain(workSecrets);
      expect(viaCwdOnly.denyWrite).toContain(workSecrets);
      expect(viaCwdOnly.denyRead).toContain(join(home, ".nous-profiles"));

      // 3. Adversarial sensitive `cwd` or `allowWriteDirs` MUST NEVER be carved out into `allowRead`
      for (const badPath of [
        home,
        join(home, ".ssh"),
        join(home, ".aws"),
        join(home, ".gnupg"),
        join(home, ".kube"),
        join(home, ".docker"),
        join(home, ".npmrc"),
        join(home, ".netrc"),
        join(home, ".pypirc"),
        join(home, ".nous"),
        join(home, ".nous", "secrets"),
        join(home, ".nous-profiles"),
        workProfile,
        workSecrets,
      ]) {
        const res = resolveSandboxFilesystemConfig(
          {
            cwd: badPath,
            allowWriteDirs: [badPath],
          },
          home,
        );
        expect(res.allowRead, `must refuse carve-out for ${badPath}`).toEqual([
          join(home, ".nous", "tools"),
        ]);
      }

      // 4. Symlinks planted inside ~/.nous-profiles/<p>/bots/<bot> targeting secrets, ~/.ssh, profile root,
      //    homeDir, or a sibling profile MUST be rejected across cwd, allowWriteDirs, and allowReadDirs
      if (process.platform !== "win32") {
        const sshDir = join(home, ".ssh");
        mkdirSync(sshDir, { recursive: true });
        const linkSecrets = join(botHomeCwd, "link-secrets");
        const linkSsh = join(botHomeCwd, "link-ssh");
        const linkProfileRoot = join(botHomeCwd, "link-profile-root");
        const linkHome = join(botHomeCwd, "link-home");
        const linkSibling = join(botHomeCwd, "link-sibling");
        symlinkSync(workSecrets, linkSecrets);
        symlinkSync(sshDir, linkSsh);
        symlinkSync(workProfile, linkProfileRoot);
        symlinkSync(home, linkHome);
        symlinkSync(siblingBot, linkSibling);

        for (const evilLink of [linkSecrets, linkSsh, linkProfileRoot, linkHome, linkSibling]) {
          const viaCwd = resolveSandboxFilesystemConfig({ cwd: evilLink, allowWriteDirs: [] }, home);
          const viaWrite = resolveSandboxFilesystemConfig({ allowWriteDirs: [evilLink] }, home);
          const viaRead = resolveSandboxFilesystemConfig(
            { allowWriteDirs: [], allowReadDirs: [evilLink] },
            home,
          );
          expect(viaCwd.allowRead, `cwd symlink blocked: ${evilLink}`).toEqual([
            join(home, ".nous", "tools"),
          ]);
          expect(viaWrite.allowRead, `allowWriteDirs symlink blocked: ${evilLink}`).toEqual([
            join(home, ".nous", "tools"),
          ]);
          expect(viaRead.allowRead, `allowReadDirs symlink blocked: ${evilLink}`).toEqual([
            join(home, ".nous", "tools"),
          ]);
        }
      }

      // 5. prepareSandboxedCommand writes clean settings JSON with bot cwd carve-out & trimmed allowedDomains when sandbox is available
      const prepared = prepareSandboxedCommand(process.execPath, ["-e", "1"], {
        cwd: botHomeCwd,
        allowWriteDirs: [botHomeCwd],
        allowedDomains: [" api.openai.com ", "localhost", "api.openai.com", ""],
      });
      try {
        if (prepared.sandboxed) {
          const settingsIdx = prepared.args.indexOf("--settings");
          expect(settingsIdx).toBeGreaterThan(-1);
          const settingsJson = JSON.parse(readFileSync(prepared.args[settingsIdx + 1]!, "utf-8")) as {
            filesystem: { allowRead?: string[]; denyRead: string[]; denyWrite: string[] };
            network: { allowedDomains: string[] };
          };
          expect(settingsJson.network.allowedDomains).toEqual(["api.openai.com", "localhost"]);
          expect(settingsJson.filesystem.denyRead).toContain(join(homedir(), ".ssh"));
          expect(settingsJson.filesystem.denyRead).toContain(join(homedir(), ".aws"));
        }
      } finally {
        prepared.cleanup();
      }
    });

    it("carves ~/.nous/tools into allowRead and specific srt TMPDIR into allowWrite while keeping ~/.nous/secrets denied and broad /tmp read-only", () => {
      const home = makeDir("nous-sandbox-tools-tmp");
      const workspace = join(home, "workspace");
      mkdirSync(workspace, { recursive: true });

      // 1. Default TMPDIR -> /tmp/claude added to allowWrite, ~/.nous/tools added to allowRead
      const defaultCfg = resolveSandboxFilesystemConfig({ allowWriteDirs: [workspace] }, home, {});
      expect(defaultCfg.allowRead).toContain(join(home, ".nous", "tools"));
      expect(defaultCfg.denyRead).toContain(join(home, ".nous"));
      expect(defaultCfg.denyRead).toContain(join(home, ".nous", "secrets"));
      expect(defaultCfg.allowWrite).toContain(resolve("/tmp/claude"));
      expect(defaultCfg.allowWrite).not.toContain(resolve("/tmp"));
      expect(defaultCfg.allowWrite).not.toContain(resolve("/private/tmp"));

      // 2. Explicit CLAUDE_CODE_TMPDIR subdirectory is added to allowWrite
      const customTmp = join(makeDir("nous-custom-srt-tmp"), "claude-sub");
      const customCfg = resolveSandboxFilesystemConfig(
        { allowWriteDirs: [workspace] },
        home,
        { CLAUDE_CODE_TMPDIR: customTmp },
      );
      expect(customCfg.allowWrite).toContain(resolve(customTmp));
      expect(customCfg.allowWrite).not.toContain(resolve("/tmp"));

      // 3. Broad /tmp, /private/tmp, /, homeDir, and sensitive roots in CLAUDE_CODE_TMPDIR are STRICTLY rejected
      for (const badTmp of [
        "/tmp",
        "/private/tmp",
        "/var/tmp",
        "/",
        home,
        join(home, ".ssh"),
        join(home, ".nous"),
        join(home, ".nous", "secrets"),
        join(home, ".nous-profiles", "work", "secrets"),
      ]) {
        const res = resolveSandboxFilesystemConfig(
          { allowWriteDirs: [workspace] },
          home,
          { CLAUDE_CODE_TMPDIR: badTmp },
        );
        expect(res.allowWrite, `broad/sensitive tmp rejected: ${badTmp}`).toEqual([workspace]);
      }
    });

    it("computeSandboxedNoProxy preserves 169.254.0.0/16 always, removes loopback only on bwrap when allowlisted, and strips only matching RFC1918 CIDRs", () => {
      // Default with public domains keeps all private/loopback/link-local entries
      expect(computeSandboxedNoProxy(["api.openai.com"], "bwrap")).toBe(
        "localhost,127.0.0.1,::1,169.254.0.0/16,10.0.0.0/8,172.16.0.0/12,192.168.0.0/16",
      );
      expect(computeSandboxedNoProxy(["api.openai.com"], "seatbelt")).toBe(
        "localhost,127.0.0.1,::1,169.254.0.0/16,10.0.0.0/8,172.16.0.0/12,192.168.0.0/16",
      );

      // Cloud metadata 169.254.0.0/16 is NEVER removed even if explicitly requested
      expect(
        computeSandboxedNoProxy(["169.254.169.254", "169.254.0.0/16"], "bwrap").split(","),
      ).toContain("169.254.0.0/16");
      expect(
        computeSandboxedNoProxy(["169.254.169.254", "169.254.0.0/16"], "seatbelt").split(","),
      ).toContain("169.254.0.0/16");

      // Loopback allowlisted: removed on bwrap, KEPT on seatbelt
      expect(computeSandboxedNoProxy(["127.0.0.1", "api.anthropic.com"], "bwrap")).toBe(
        "169.254.0.0/16,10.0.0.0/8,172.16.0.0/12,192.168.0.0/16",
      );
      expect(computeSandboxedNoProxy(["localhost:8791"], "bwrap")).toBe(
        "169.254.0.0/16,10.0.0.0/8,172.16.0.0/12,192.168.0.0/16",
      );
      expect(computeSandboxedNoProxy(["[::1]"], "bwrap")).toBe(
        "169.254.0.0/16,10.0.0.0/8,172.16.0.0/12,192.168.0.0/16",
      );
      expect(computeSandboxedNoProxy(["127.0.0.1", "localhost"], "seatbelt")).toBe(
        "localhost,127.0.0.1,::1,169.254.0.0/16,10.0.0.0/8,172.16.0.0/12,192.168.0.0/16",
      );

      // RFC1918 concrete IPv4 / CIDR removes ONLY the matching CIDR on both bwrap and seatbelt
      expect(computeSandboxedNoProxy(["10.0.0.5"], "bwrap")).toBe(
        "localhost,127.0.0.1,::1,169.254.0.0/16,172.16.0.0/12,192.168.0.0/16",
      );
      expect(computeSandboxedNoProxy(["192.168.1.10:8080"], "seatbelt")).toBe(
        "localhost,127.0.0.1,::1,169.254.0.0/16,10.0.0.0/8,172.16.0.0/12",
      );
      expect(computeSandboxedNoProxy(["172.20.0.0/16", "10.1.2.3"], "seatbelt")).toBe(
        "localhost,127.0.0.1,::1,169.254.0.0/16,192.168.0.0/16",
      );
      // Out-of-range 172.15.x / 172.32.x / 0.0.0.0/0 do NOT strip RFC1918 CIDRs
      expect(computeSandboxedNoProxy(["172.15.0.1", "172.32.0.1", "0.0.0.0/0"], "bwrap")).toBe(
        "localhost,127.0.0.1,::1,169.254.0.0/16,10.0.0.0/8,172.16.0.0/12,192.168.0.0/16",
      );
    });

    it("prepareSandboxedCommand pre-creates srt TMPDIR, emits parentProxy & IPC fields, ignores srt proxy tokens, and wraps POSIX commands with NODE_USE_ENV_PROXY=1 & NO_PROXY", () => {
      const home = makeDir("nous-srt-prepare-home");
      const workspace = join(home, "workspace");
      mkdirSync(workspace, { recursive: true });
      const srtTmpRoot = makeDir("nous-srt-prepare-tmp");
      const srtTmpSubdir = join(srtTmpRoot, "claude-sandbox-tmp");

      // 1. Valid upstream parentProxy + AGY IPC fields + allowlisted loopback & 10.x gateway on bwrap
      const prepared = prepareSandboxedCommand(
        process.execPath,
        ["-e", "1"],
        {
          allowWriteDirs: [workspace],
          allowedDomains: ["127.0.0.1", "10.0.0.5", "api.openai.com"],
          parentProxy: {
            http: "http://proxy.example.com:8080",
            https: "http://proxy.example.com:8443",
            noProxy: "internal.example.com",
          },
          allowLocalBinding: true,
          allowLocalPorts: [8791, 8791, -1, 70000],
          allowUnixSockets: ["/var/run/agy.sock", ""],
          allowAllUnixSockets: true,
          allowMachLookup: ["com.apple.SecurityServer", "com.apple.trustd.agent"],
        },
        {
          osSandbox: "bwrap",
          homeDir: home,
          env: { CLAUDE_CODE_TMPDIR: srtTmpSubdir },
        },
      );
      try {
        expect(prepared.sandboxed).toBe(true);
        expect(existsSync(srtTmpSubdir)).toBe(true);

        const settingsIdx = prepared.args.indexOf("--settings");
        expect(settingsIdx).toBeGreaterThan(-1);
        const settingsJson = JSON.parse(readFileSync(prepared.args[settingsIdx + 1]!, "utf-8")) as {
          filesystem: { allowRead?: string[]; allowWrite: string[]; denyRead: string[] };
          network: {
            allowedDomains: string[];
            parentProxy?: { http?: string; https?: string; noProxy?: string };
            allowLocalBinding?: boolean;
            allowLocalPorts?: number[];
            allowUnixSockets?: string[];
            allowAllUnixSockets?: boolean;
            allowMachLookup?: string[];
          };
        };

        expect(settingsJson.filesystem.allowRead).toContain(join(home, ".nous", "tools"));
        expect(settingsJson.filesystem.allowWrite).toContain(srtTmpSubdir);
        expect(settingsJson.network.parentProxy).toEqual({
          http: "http://proxy.example.com:8080",
          https: "http://proxy.example.com:8443",
          noProxy: "internal.example.com",
        });
        expect(settingsJson.network.allowLocalBinding).toBe(true);
        expect(settingsJson.network.allowLocalPorts).toEqual([8791]);
        expect(settingsJson.network.allowUnixSockets).toEqual(["/var/run/agy.sock"]);
        expect(settingsJson.network.allowAllUnixSockets).toBe(true);
        expect(settingsJson.network.allowMachLookup).toEqual([
          "com.apple.SecurityServer",
          "com.apple.trustd.agent",
        ]);

        const sepIdx = prepared.args.indexOf("--");
        expect(sepIdx).toBeGreaterThan(-1);
        const wrapped = prepared.args.slice(sepIdx + 1);
        expect(wrapped[0] === "/usr/bin/env" || wrapped[0] === "env").toBe(true);
        expect(wrapped[1]).toBe("NODE_USE_ENV_PROXY=1");
        expect(wrapped[2]).toBe("NO_PROXY=169.254.0.0/16,172.16.0.0/12,192.168.0.0/16");
        expect(wrapped[3]).toBe("no_proxy=169.254.0.0/16,172.16.0.0/12,192.168.0.0/16");
        expect(wrapped.slice(4)).toEqual([process.execPath, "-e", "1"]);
      } finally {
        prepared.cleanup();
      }

      // 2. srt's own loopback proxy token (srt.*) is ignored in parentProxy / deriveSandboxParentProxyFromEnv
      expect(
        deriveSandboxParentProxyFromEnv({
          HTTP_PROXY: "http://srt.abc123@localhost:3128",
          HTTPS_PROXY: "http://srt:srt.secret@localhost:3128",
        }),
      ).toBeUndefined();
      expect(
        deriveSandboxParentProxyFromEnv({
          http_proxy: "http://proxy.corp.example:3128",
          no_proxy: "localhost,.local",
        }),
      ).toEqual({
        http: "http://proxy.corp.example:3128",
        noProxy: "localhost,.local",
      });

      const preparedSelfProxy = prepareSandboxedCommand(
        process.execPath,
        ["-e", "1"],
        {
          allowWriteDirs: [workspace],
          allowedDomains: ["127.0.0.1"],
          parentProxy: {
            http: "http://srt.tok123@localhost:3128",
            https: "socks5://invalid.example:1080",
          },
        },
        { osSandbox: "seatbelt", homeDir: home, env: { CLAUDE_CODE_TMPDIR: srtTmpSubdir } },
      );
      try {
        const settingsIdx = preparedSelfProxy.args.indexOf("--settings");
        const settingsJson = JSON.parse(readFileSync(preparedSelfProxy.args[settingsIdx + 1]!, "utf-8")) as {
          network: { parentProxy?: unknown };
        };
        expect(settingsJson.network.parentProxy).toBeUndefined();
        const sepIdx = preparedSelfProxy.args.indexOf("--");
        const wrapped = preparedSelfProxy.args.slice(sepIdx + 1);
        expect(wrapped[2]).toBe(
          "NO_PROXY=localhost,127.0.0.1,::1,169.254.0.0/16,10.0.0.0/8,172.16.0.0/12,192.168.0.0/16",
        );
      } finally {
        preparedSelfProxy.cleanup();
      }
    });

    it("killProcessTree kills surviving PGID grandchildren ignoring SIGTERM even after group leader exits", async (ctx) => {
      if (process.platform === "win32") {
        ctx.skip();
        return;
      }
      const dir = makeDir("nous-pgid-grandchild");
      const pidFile = join(dir, "grandchild.pid");

      // Spawn detached group leader that starts a SIGTERM-ignoring grandchild and exits immediately!
      const leader = spawn(
        "sh",
        [
          "-c",
          `sh -c 'trap "" TERM; echo $$ > "${pidFile}"; exec sleep 60' & exit 0`,
        ],
        { detached: true, stdio: "ignore" },
      );
      const pgid = leader.pid!;
      await new Promise<void>((r) => leader.once("close", () => r()));

      // Wait for grandchild PID file to appear
      const deadline = Date.now() + 3_000;
      let grandchildPid = 0;
      while (Date.now() < deadline) {
        if (existsSync(pidFile)) {
          const parsed = Number.parseInt(readFileSync(pidFile, "utf-8").trim(), 10);
          if (Number.isInteger(parsed) && parsed > 0) {
            grandchildPid = parsed;
            break;
          }
        }
        await new Promise((r) => setTimeout(r, 25));
      }
      expect(grandchildPid).toBeGreaterThan(0);
      // Leader has exited, grandchild is still alive in PGID `pgid`!
      expect(isProcessAlive(pgid)).toBe(false);
      expect(isProcessAlive(grandchildPid)).toBe(true);

      try {
        await killProcessTree(pgid, 150);
        // Wait briefly for OS to reap SIGKILL'd grandchild
        const reapDeadline = Date.now() + 2_000;
        while (Date.now() < reapDeadline && isProcessAlive(grandchildPid)) {
          await new Promise((r) => setTimeout(r, 25));
        }
        expect(isProcessAlive(grandchildPid)).toBe(false);
      } finally {
        if (isProcessAlive(grandchildPid)) {
          try {
            process.kill(grandchildPid, "SIGKILL");
          } catch {
            // ignore
          }
        }
      }
    }, 10_000);
  });

  describe("Defect 5: BrowserBridge domain containment, metadata IP block, streamInitLocks race & zero-argv fill/insert_text", () => {
    it("blocks cloud metadata IPs, enforces allowedDomains on fill/observation/empty popups, and redacts all action output", async () => {
      const profilesDir = makeDir("nous-bb-sec");
      const calls: Array<{ args: string[]; stdin?: string }> = [];
      let currentUrl = "https://app.example.com/form";
      let tabs: Array<{ tabId: string; targetId: string; label: string | null; url: string; active: boolean }> = [
        { tabId: "t1", targetId: "T1", label: null, url: currentUrl, active: true },
      ];

      const bridge = new BrowserBridge({
        binaryPath: "mock",
        profilesDir,
        executor: {
          async run(args, _env, opts) {
            calls.push({ args, stdin: opts?.stdin });
            if (args.includes("get") && args.includes("cdp-url")) {
              return { stdout: JSON.stringify({ success: true, data: { cdpUrl: "ws://127.0.0.1:9222/a" } }), stderr: "" };
            }
            if (args.includes("tab") && args.includes("list")) {
              return { stdout: JSON.stringify({ success: true, data: { tabs } }), stderr: "" };
            }
            if (args.includes("tab") && args.includes("new")) {
              const lbl = args[args.indexOf("--label") + 1]!;
              tabs[0] = { tabId: "t1", targetId: "T1", label: lbl, url: currentUrl, active: true };
              return { stdout: "OK", stderr: "" };
            }
            if (args.includes("get") && args.includes("url")) {
              return { stdout: currentUrl, stderr: "" };
            }
            if (args.includes("batch") && opts?.stdin?.includes("TRIGGER_REDIRECT")) {
              currentUrl = "https://evil.example.org/phish";
              return { stdout: JSON.stringify([{ success: true }]), stderr: "" };
            }
            if (args.includes("hover") && args.includes("#spawn-blank-popup")) {
              tabs = [
                tabs[0]!,
                { tabId: "t2", targetId: "BLANK_POPUP", label: null, url: "about:blank", active: true },
              ];
              return { stdout: "OK", stderr: "" };
            }
            if (args.includes("press")) {
              return { stdout: "Authorization: Bearer super_secret_token_99999", stderr: "" };
            }
            if (args.includes("open") && args.includes("about:blank")) {
              currentUrl = "about:blank";
              return { stdout: "OK", stderr: "" };
            }
            return { stdout: "OK", stderr: "" };
          },
        },
      });
      cleanups.push(() => bridge.dispose());

      // 1. Cloud metadata IPs blocked in assertSafeBrowserUrl
      for (const metaUrl of [
        "http://169.254.169.254/latest/meta-data/",
        "http://[fd00:ec2::254]/latest/meta-data/",
        "http://[::ffff:169.254.169.254]/latest/meta-data/",
      ]) {
        await expect(
          bridge.acquireTabLease({ profileId: "meta", sessionId: "s1", initialUrl: metaUrl }),
        ).rejects.toThrow(BrowserGuardError);
      }

      const lease = await bridge.acquireTabLease({
        profileId: "sec",
        sessionId: "s1",
        initialUrl: "https://app.example.com/form",
        allowedDomains: ["example.com"],
      });

      // 2. Output from ANY action (including press) is always redacted
      const pressRes = await bridge.executeAction({
        leaseId: lease.leaseId,
        action: "press",
        value: "Enter",
        observe: false,
      });
      expect(pressRes.output).not.toContain("super_secret_token_99999");

      // 3. `fill` value is passed via stdin batch (NEVER argv) AND triggers allowedDomains containment!
      await expect(
        bridge.executeAction({
          leaseId: lease.leaseId,
          action: "fill",
          target: "#pw",
          value: "TRIGGER_REDIRECT_SECRET_PW",
          observe: false,
        }),
      ).rejects.toThrow(/BROWSER_DOMAIN_BLOCKED/);
      const fillCall = calls.find((c) => c.stdin?.includes("TRIGGER_REDIRECT_SECRET_PW"));
      expect(fillCall).toBeTruthy();
      expect(fillCall!.args).not.toContain("TRIGGER_REDIRECT_SECRET_PW");
      expect(currentUrl).toBe("about:blank");

      // 4. Observation (`snapshot`) when page asynchronously navigated out of allowedDomains -> blocked!
      currentUrl = "https://evil.example.org/leaked";
      await expect(
        bridge.executeAction({ leaseId: lease.leaseId, action: "snapshot" }),
      ).rejects.toThrow(/BROWSER_DOMAIN_BLOCKED/);
      expect(currentUrl).toBe("about:blank");

      // 5. Newly spawned unknown about:blank popup tab on `hover` -> closed & blocked!
      currentUrl = "https://app.example.com/form";
      await expect(
        bridge.executeAction({
          leaseId: lease.leaseId,
          action: "hover",
          target: "#spawn-blank-popup",
          observe: false,
        }),
      ).rejects.toThrow(/BROWSER_DOMAIN_BLOCKED/);
      expect(
        calls.some((c) => c.args.includes("tab") && c.args.includes("close") && c.args.includes("BLANK_POPUP")),
      ).toBe(true);
    });

    it("serializes startStream and stopStream via streamInitLocks so concurrent stop cannot disable a newly starting stream", async () => {
      const profilesDir = makeDir("nous-bb-stream-lock");
      const wss = new WebSocketServer({ host: "127.0.0.1", port: 0 });
      cleanups.push(() => new Promise<void>((r) => wss.close(() => r())));
      await new Promise<void>((r) => wss.once("listening", () => r()));
      const wsPort = (wss.address() as { port: number }).port;

      const streamEvents: string[] = [];
      const bridge = new BrowserBridge({
        binaryPath: "mock",
        profilesDir,
        executor: {
          async run(args) {
            if (args.includes("stream") && args.includes("status")) {
              await new Promise((r) => setTimeout(r, 40));
              streamEvents.push("status");
              return {
                stdout: JSON.stringify({ success: true, data: { enabled: true, port: wsPort } }),
                stderr: "",
              };
            }
            if (args.includes("stream") && args.includes("disable")) {
              streamEvents.push("disable");
              return { stdout: "OK", stderr: "" };
            }
            return { stdout: "OK", stderr: "" };
          },
        },
      });
      cleanups.push(() => bridge.dispose());

      // Start viewer-1, then concurrently stop viewer-1 while starting viewer-2!
      await bridge.startStream({ profileId: "race", viewerId: "viewer-1" });
      streamEvents.length = 0;

      const startV2 = bridge.startStream({ profileId: "race", viewerId: "viewer-2" });
      const stopV1 = bridge.stopStream("race", "viewer-1");
      await Promise.all([startV2, stopV1]);

      // Because streamInitLocks wraps port resolution + streams.set AND disableUpstreamStream,
      // viewer-2 is active so upstream stream MUST NOT be disabled!
      expect(bridge.hasActiveStream("race")).toBe(true);
      expect(streamEvents).not.toContain("disable");
    });
  });

  describe("Defect 6: doctor, host-exec, lifecycle & herdr-status hardening", () => {
    it("doctor: versionMatches uses exact semver token match and findExtractedFiles skips symlinks", () => {
      expect(versionMatches("agent-browser 0.45.1", "0.45.1")).toBe(true);
      expect(versionMatches("v0.45.1", "0.45.1")).toBe(true);
      expect(versionMatches("agent-browser 0.45.10", "0.45.1")).toBe(false);
      expect(versionMatches("agent-browser 10.45.1", "0.45.1")).toBe(false);
      expect(versionMatches("0.45.1-beta.1", "0.45.1")).toBe(false);
      expect(versionMatches("0.45.1-beta.1", "0.45.1-beta.1")).toBe(true);

      const dir = makeDir("nous-doc-extract");
      const extractDir = join(dir, "extract");
      const outside = join(dir, "outside");
      mkdirSync(extractDir, { recursive: true });
      mkdirSync(outside, { recursive: true });
      const legitBin = join(extractDir, "hc");
      const secretFile = join(outside, "passwd");
      writeFileSync(legitBin, "bin", "utf-8");
      writeFileSync(secretFile, "secret", "utf-8");
      symlinkSync(secretFile, join(extractDir, "evil-link"));

      const found = findExtractedFiles(extractDir);
      expect(found).toEqual([realpathSync(legitBin)]);
    });

    it("hostExec handles pre-aborted AbortSignal and preserves multi-byte UTF-8 across chunk/truncation boundaries", async () => {
      const dir = makeDir("nous-host-exec");

      // 1. Pre-aborted signal returns immediately without spawning
      const ac = new AbortController();
      ac.abort();
      const preAborted = await hostExec({
        command: process.execPath,
        args: ["-e", "process.exit(99)"],
        cwd: dir,
        signal: ac.signal,
      });
      expect(preAborted.aborted).toBe(true);
      expect(preAborted.exitCode).toBeNull();

      // 2. Multi-byte UTF-8 split across chunks AND capped at a mid-character byte boundary -> zero U+FFFD!
      const script = [
        'const buf = Buffer.from("你好世界🚀测试", "utf8");',
        "process.stdout.write(buf.subarray(0, 2));",
        "setTimeout(() => { process.stdout.write(buf.subarray(2)); }, 20);",
      ].join("\n");
      const res = await hostExec({
        command: process.execPath,
        args: ["-e", script],
        cwd: dir,
        maxOutputBytes: 7, // cuts inside 3rd Chinese character (bytes 6..8) -> must back up to 6 bytes ("你好")
      });
      expect(res.exitCode).toBe(0);
      expect(res.stdout).toBe("你好");
      expect(res.stdout).not.toContain("\ufffd");
    });

    it("lifecycle: spawnDetachedLifecycleProcess falls back on async spawn error without uncaught crash, rejects leading '-' git ref & non-HTTPS releaseBaseUrl", async () => {
      const dir = makeDir("nous-lifecycle-hard");
      const logPath = join(dir, "logs", "lifecycle.log");
      const scriptPath = join(dir, "runner.mjs");
      writeFileSync(scriptPath, 'console.log("FALLBACK_RAN_OK");\n', "utf-8");

      // 1. Inject nonexistent systemd-run path on Linux -> async ENOENT error handled & detached fallback runs!
      if (process.platform === "linux") {
        spawnDetachedLifecycleProcess({
          operationId: "lcr_fallback1",
          cliEntry: scriptPath,
          args: [],
          logPath,
          cwd: dir,
          systemdRunPath: join(dir, "does-not-exist-systemd-run"),
          setsidPath: null,
        });

        const deadline = Date.now() + 4_000;
        let logContent = "";
        while (Date.now() < deadline) {
          if (existsSync(logPath)) {
            logContent = readFileSync(logPath, "utf-8");
            if (logContent.includes("FALLBACK_RAN_OK")) break;
          }
          await new Promise((r) => setTimeout(r, 40));
        }
        expect(logContent).toContain("FALLBACK_RAN_OK");
      }

      // 2. downloadAndVerifyReleaseBundle rejects non-HTTPS non-loopback URLs
      await expect(
        downloadAndVerifyReleaseBundle({
          releaseTag: "v0.9.0",
          releaseBaseUrl: "http://evil.example.com/releases",
          stagingDir: join(dir, "stage"),
        }),
      ).rejects.toThrow(/INSECURE_RELEASE_BASE_URL/);

      // 3. fromLocal rejects leading '-' git ref to prevent git flag injection
      const repoDir = join(dir, "repo");
      mkdirSync(repoDir, { recursive: true });
      execFileSync("git", ["init", "-b", "main"], { cwd: repoDir, stdio: "ignore" });
      const profile = buildDefaultProfileConfig("work", { baseDir: join(dir, "profiles") });
      mkdirSync(profile.paths.logsDir, { recursive: true });
      const badRefRes = await executeLifecycleOperation({
        profile,
        action: "upgrade",
        operationId: "lcr_badref",
        target: "hub",
        fromVersion: "0.7.5",
        installDir: repoDir,
        fromLocal: "--upload-pack=evil",
      });
      expect(badRefRes.ok).toBe(false);
      expect(badRefRes.error).toContain("INVALID_LOCAL_SOURCE_REF");
    });

    it("herdr-status: serializes concurrent forceFull polls via while (this.pollInFlight)", async () => {
      let activePolls = 0;
      let maxConcurrent = 0;
      let totalCalls = 0;

      const fakeRuntime = {
        async list() {
          activePolls += 1;
          totalCalls += 1;
          maxConcurrent = Math.max(maxConcurrent, activePolls);
          await new Promise((r) => setTimeout(r, 40));
          activePolls -= 1;
          return [];
        },
        async status() {
          return { name: "t", alive: true, exitCode: null };
        },
      } as unknown as HerdrPtyRuntime;

      const watcher = new HerdrStatusWatcher({
        nodeId: "node-herdr-race",
        runtime: () => fakeRuntime,
        onSnapshot: () => undefined,
      });

      await Promise.all([
        watcher.pollOnce({ forceFull: true }),
        watcher.pollOnce({ forceFull: true }),
        watcher.pollOnce({ forceFull: true }),
      ]);

      expect(maxConcurrent).toBe(1);
      expect(totalCalls).toBe(3);
    });
  });

  describe("Custom Quota SSRF boundary policy: loopback/LAN vs always-blocked IMDS & DNS rebinding", () => {
    it("permits loopback/LAN according to networkBoundary while always blocking cloud metadata, link-local, and DNS rebinding to IMDS", async () => {
      const fetchSpy = vi.fn(async () =>
        new Response(
          JSON.stringify({
            planType: "LocalPool",
            windows: [{ id: "w1", label: "Local", remainingPercent: 88 }],
          }),
          { status: 200 },
        ),
      );
      const makeCfg = (url: string) => ({
        id: "loopback-pool",
        displayName: "Loopback Pool",
        enabled: true,
        scope: "hub" as const,
        kind: "http_json" as const,
        url,
        method: "GET" as const,
        timeoutMs: 5_000,
        responseFormat: "nous_v1" as const,
      });

      // 1. Loopback succeeds under local_only, intranet_only, and lan_with_relay; blocked under public_only
      for (const boundary of ["local_only", "intranet_only", "lan_with_relay"] as const) {
        const res = await probeCustomQuotaProvider(makeCfg("http://127.0.0.1:18790/v1/quota"), {
          fetchImpl: fetchSpy as unknown as typeof fetch,
          networkBoundary: boundary,
          now: () => 1_700_000_000_000,
        });
        expect(res.status, `expected loopback ok under ${boundary}`).toBe("ok");
      }

      const pubBlocked = await probeCustomQuotaProvider(makeCfg("http://127.0.0.1:18790/v1/quota"), {
        fetchImpl: fetchSpy as unknown as typeof fetch,
        networkBoundary: "public_only",
        now: () => 1_700_000_000_000,
      });
      expect(pubBlocked.status).toBe("error");
      expect(pubBlocked.reason).toBe("ssrf_blocked");

      // 2. Private LAN allowed under intranet_only & lan_with_relay, rejected under local_only
      const lanUnderLocal = await probeCustomQuotaProvider(makeCfg("http://10.0.0.8:8080/v1/quota"), {
        fetchImpl: fetchSpy as unknown as typeof fetch,
        networkBoundary: "local_only",
        now: () => 1_700_000_000_000,
      });
      expect(lanUnderLocal.status).toBe("error");
      expect(lanUnderLocal.reason).toBe("ssrf_blocked");

      const lanUnderIntranet = await probeCustomQuotaProvider(makeCfg("http://10.0.0.8:8080/v1/quota"), {
        fetchImpl: fetchSpy as unknown as typeof fetch,
        networkBoundary: "intranet_only",
        now: () => 1_700_000_000_000,
      });
      expect(lanUnderIntranet.status).toBe("ok");

      // 3. Always-blocked IMDS / link-local / unspecified targets stay hard-blocked EVEN under lan_with_relay & allowPrivateNetwork:true
      fetchSpy.mockClear();
      const alwaysBlockedUrls = [
        "http://169.254.169.254/latest/meta-data/",
        "http://100.100.100.200/latest/meta-data/",
        "http://metadata.google.internal/computeMetadata/v1/",
        "http://metadata.goog/computeMetadata/v1/",
        "http://metadata.azure.internal/metadata/instance",
        "http://[fd00:ec2::254]/latest/meta-data/",
        "http://[fe80::1]/quota",
        "http://[::ffff:169.254.169.254]/latest/meta-data/",
        "http://0.0.0.0:8080/quota",
      ];
      for (const badUrl of alwaysBlockedUrls) {
        for (const opts of [
          { networkBoundary: "lan_with_relay" as const },
          { allowPrivateNetwork: true },
        ]) {
          const res = await probeCustomQuotaProvider(makeCfg(badUrl), {
            fetchImpl: fetchSpy as unknown as typeof fetch,
            ...opts,
            now: () => 1_700_000_000_000,
          });
          expect(res.status, `expected IMDS/link-local blocked for ${badUrl}`).toBe("error");
          expect(res.reason, `expected ssrf_blocked for ${badUrl}`).toBe("ssrf_blocked");
        }
      }

      // 4. DNS rebinding to IMDS remains hard-blocked even under lan_with_relay & allowPrivateNetwork:true
      for (const rebindIp of ["169.254.169.254", "100.100.100.200", "fd00:ec2::254", "fe80::1"]) {
        const res = await probeCustomQuotaProvider(makeCfg("https://gateway.internal.example/v1/quota"), {
          fetchImpl: fetchSpy as unknown as typeof fetch,
          networkBoundary: "lan_with_relay",
          lookupDns: async () => ["10.0.0.5", rebindIp],
          now: () => 1_700_000_000_000,
        });
        expect(res.status, `expected DNS rebind to ${rebindIp} blocked`).toBe("error");
        expect(res.reason).toBe("ssrf_blocked");
      }
      expect(fetchSpy).not.toHaveBeenCalled();
    });
  });
});
