import { mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { findBlockedSensitivePath, isSensitiveRepoFile } from "@nous/git-workspace";
import { HubServer } from "@nous/hub";
import { evaluateAcpPermissionRequest } from "./acp-permission-policy.js";
import { validateBrowserUploadFiles } from "./browser-upload-guard.js";
import { FilePreviewError, readFilePreview } from "./file-preview.js";
import { NodeAgent } from "./node-agent.js";

describe("PR 1 NodeAgent + Hub: Owner Roundtrip vs Guest Lock, Protected Prompt Forwarding, Unrestricted FS & Hardened Denylist", () => {
  const cleanups: Array<() => Promise<void> | void> = [];

  afterEach(async () => {
    while (cleanups.length > 0) {
      await cleanups.pop()!();
    }
  });

  function makeDir(prefix: string): string {
    const dir = mkdtempSync(join(tmpdir(), prefix));
    cleanups.push(() => rmSync(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 }));
    return realpathSync(dir);
  }

  it("allows Owner full_access -> read_only (L0 turn) -> full_access via Hub REST without permanent 403 while locking IM guests irreversibly", async () => {
    const dir = makeDir("nous-pr1-owner-guest-");
    const hub = new HubServer({
      dbPath: join(dir, "hub.sqlite"),
      artifactDir: join(dir, "artifacts"),
      knowledgeDir: join(dir, "knowledge"),
      apiToken: "pr1-owner-guest-token",
      outboxPollMs: 40,
    });
    const info = await hub.start();
    cleanups.push(() => hub.stop());

    const headers = {
      authorization: "Bearer pr1-owner-guest-token",
      "content-type": "application/json",
    };

    hub.orchestrator.upsertNode({
      id: "node-pr1",
      name: "PR1 Node",
      platform: "linux",
      arch: "x64",
      publicKey: "test-pub-key",
      capabilities: {
        acpProviders: ["claude-acp"],
        herdrCore: false,
        agentBrowser: false,
        osSandbox: "none",
        cow: "none",
      },
    });

    const bot = hub.orchestrator.createBot({
      name: "Pr1Bot",
      defaultNodeId: "node-pr1",
      defaultProvider: "claude-acp",
      defaultModel: "claude-sonnet-4-5",
      homeDir: dir,
    });
    expect(bot.permissionMode).toBe("full_access");

    const ownerSess = hub.orchestrator.createSession({ botId: bot.id, title: "Owner Session" });

    // Switch Owner session temporarily to read_only
    const toRo = await fetch(`${info.baseUrl}/api/v1/sessions/${ownerSess.id}`, {
      method: "PATCH",
      headers,
      body: JSON.stringify({ permissionMode: "read_only" }),
    });
    expect(toRo.status).toBe(200);

    // Run a turn while read_only (persists jobs.permission_level = 'L0') and complete it
    const roTurn = hub.orchestrator.submitTurn({
      callerId: "owner",
      requestId: "pr1-ro-1",
      sessionId: ownerSess.id,
      userPrompt: "Read-only inspection",
    });
    hub.orchestrator.ingestTurnEvent({
      sessionId: ownerSess.id,
      runId: roTurn.runId,
      generation: roTurn.generation,
      event: { type: "done", finalText: "Done" },
    });

    // Switch back to full_access -> 200 OK (NO permanent 403!)
    const backToFull = await fetch(`${info.baseUrl}/api/v1/sessions/${ownerSess.id}`, {
      method: "PATCH",
      headers,
      body: JSON.stringify({ permissionMode: "full_access" }),
    });
    expect(backToFull.status).toBe(200);

    // Seed native mode capabilities for claude-acp so bypassPermissions is a valid available mode
    const nativeCaps = (
      hub as unknown as {
        ctx: { services: { nativeCapabilities: { recordSessionLocalUpdate: (p: unknown) => void } } };
      }
    ).ctx.services.nativeCapabilities;
    nativeCaps.recordSessionLocalUpdate({
      session: ownerSess,
      appliedLive: false,
      snapshot: {
        provider: "claude-acp",
        currentModeId: "default",
        availableModes: [
          { id: "default", name: "Default", semantic: "default", requiresWritePermission: false },
          { id: "plan", name: "Plan", semantic: "plan", requiresWritePermission: false },
          {
            id: "bypassPermissions",
            name: "Bypass Permissions",
            semantic: "bypass",
            requiresWritePermission: true,
          },
        ],
      },
      updatedAt: Date.now(),
    });

    // /mode and /config-option succeed cleanly after switching back to full_access
    const modeRes = await fetch(`${info.baseUrl}/api/v1/sessions/${ownerSess.id}/mode`, {
      method: "POST",
      headers,
      body: JSON.stringify({ modeId: "bypassPermissions" }),
    });
    expect(modeRes.status).toBe(200);

    const cfgRes = await fetch(`${info.baseUrl}/api/v1/sessions/${ownerSess.id}/config-option`, {
      method: "POST",
      headers,
      body: JSON.stringify({ configId: "mode", value: "bypassPermissions" }),
    });
    expect(cfgRes.status).toBe(200);

    // Non-owner guest session -> permanently locked; PATCH, /mode, /config-option all return 403!
    const guestSess = hub.orchestrator.createSession({
      botId: bot.id,
      title: "Guest Session",
      source: "channel:feishu",
      permissionMode: "read_only",
      ownerLockedReadonly: true,
    });
    nativeCaps.recordSessionLocalUpdate({
      session: guestSess,
      appliedLive: false,
      snapshot: {
        provider: "claude-acp",
        currentModeId: "default",
        availableModes: [
          { id: "default", name: "Default", semantic: "default", requiresWritePermission: false },
          { id: "plan", name: "Plan", semantic: "plan", requiresWritePermission: false },
          {
            id: "bypassPermissions",
            name: "Bypass Permissions",
            semantic: "bypass",
            requiresWritePermission: true,
          },
        ],
      },
      updatedAt: Date.now(),
    });

    const guestPatch = await fetch(`${info.baseUrl}/api/v1/sessions/${guestSess.id}`, {
      method: "PATCH",
      headers,
      body: JSON.stringify({ permissionMode: "full_access" }),
    });
    expect(guestPatch.status).toBe(403);

    const guestMode = await fetch(`${info.baseUrl}/api/v1/sessions/${guestSess.id}/mode`, {
      method: "POST",
      headers,
      body: JSON.stringify({ modeId: "bypassPermissions" }),
    });
    expect(guestMode.status).toBe(403);
    expect(((await guestMode.json()) as { error: string }).error).toBe("L0_MODE_FORBIDDEN");

    const guestCfg = await fetch(`${info.baseUrl}/api/v1/sessions/${guestSess.id}/config-option`, {
      method: "POST",
      headers,
      body: JSON.stringify({ configId: "mode", value: "bypassPermissions" }),
    });
    expect(guestCfg.status).toBe(403);
    expect(((await guestCfg.json()) as { error: string }).error).toBe("L0_MODE_FORBIDDEN");
  });

  it("forwards rare harness-emitted protected prompts under full_access to Owner approval card rather than silently rejecting", () => {
    const dir = makeDir("nous-protected-prompt-");
    const customProfileRoot = join(dir, "custom-runtime-profile");
    mkdirSync(join(customProfileRoot, "secrets"), { recursive: true });
    const secretFile = join(customProfileRoot, "secrets", "token.json");
    writeFileSync(secretFile, "{}\n", "utf-8");

    const verdict = evaluateAcpPermissionRequest({
      permissionLevel: "L1",
      permissionMode: "full_access",
      policy: "bypass",
      profileRootDir: customProfileRoot,
      req: {
        title: "Read protected internal file",
        kind: "read",
        rawInput: { path: secretFile },
      },
    });
    expect(verdict.action).toBe("ask_l2");
    if (verdict.action === "ask_l2") {
      expect(verdict.reason).toBe("harness_protected_prompt");
    }

    // Normal non-protected prompt under full_access auto-allows cleanly
    const normalVerdict = evaluateAcpPermissionRequest({
      permissionLevel: "L1",
      permissionMode: "full_access",
      policy: "bypass",
      profileRootDir: customProfileRoot,
      req: {
        title: "Run tests",
        kind: "execute",
        rawInput: { command: "pnpm test" },
      },
    });
    expect(normalVerdict.action).toBe("allow");
  });

  it("supports unrestricted allowedRoots: [] for file preview & upload while enforcing hardened sensitive path denylist", () => {
    const dir = makeDir("nous-pr1-fs-denylist-");
    const fakeHome = join(dir, "home");
    const customProfile = join(dir, "my-custom-profile-dir"); // intentionally NOT named .nous*!
    const regularFile = join(dir, "report.md");

    mkdirSync(join(customProfile, "secrets"), { recursive: true });
    mkdirSync(join(customProfile, "keys"), { recursive: true });
    mkdirSync(join(customProfile, "data"), { recursive: true });
    mkdirSync(join(customProfile, "browser-profiles", "work"), { recursive: true });
    mkdirSync(join(fakeHome, ".gemini"), { recursive: true });
    mkdirSync(join(fakeHome, ".config", "gh"), { recursive: true });
    mkdirSync(join(fakeHome, ".config", "gcloud"), { recursive: true });
    mkdirSync(join(fakeHome, ".claude"), { recursive: true });
    mkdirSync(join(fakeHome, ".codex"), { recursive: true });
    mkdirSync(join(fakeHome, ".config", "opencode"), { recursive: true });

    const profileSecrets = join(customProfile, "secrets", "feishu.json");
    const profileKey = join(customProfile, "keys", "ed25519.pem");
    const profileData = join(customProfile, "data", "hub.sqlite");
    const profileBrowser = join(customProfile, "browser-profiles", "work", "Cookies");
    const profileConfig = join(customProfile, "profile.json");
    const geminiOauth = join(fakeHome, ".gemini", "oauth_creds.json");
    const ghHosts = join(fakeHome, ".config", "gh", "hosts.yml");
    const gcloudCreds = join(fakeHome, ".config", "gcloud", "credentials.db");
    const claudeCreds = join(fakeHome, ".claude", "credentials.json");
    const codexAuth = join(fakeHome, ".codex", "auth.json");
    const opencodeCfg = join(fakeHome, ".config", "opencode", "auth.json");

    for (const f of [
      regularFile,
      profileSecrets,
      profileKey,
      profileData,
      profileBrowser,
      profileConfig,
      geminiOauth,
      ghHosts,
      gcloudCreds,
      claudeCreds,
      codexAuth,
      opencodeCfg,
    ]) {
      writeFileSync(f, "sample-content\n", "utf-8");
    }

    // 1. allowedRoots: [] allows regular files for preview and browser upload
    const preview = readFilePreview(
      { path: regularFile },
      { allowedRoots: [], profileRootDir: customProfile, homeDir: fakeHome },
    );
    expect(preview.content).toContain("sample-content");

    const uploadOk = validateBrowserUploadFiles([regularFile], {
      allowedRoots: [],
      profileRootDir: customProfile,
      homeDir: fakeHome,
    });
    expect(uploadOk).toEqual([realpathSync(regularFile)]);

    // 2. Hardened sensitive paths blocked even when allowedRoots is empty
    const blockedPaths = [
      profileSecrets,
      profileKey,
      profileData,
      profileBrowser,
      profileConfig,
      geminiOauth,
      ghHosts,
      gcloudCreds,
      claudeCreds,
      codexAuth,
      opencodeCfg,
    ];
    for (const p of blockedPaths) {
      expect(
        findBlockedSensitivePath(p, { profileRootDir: customProfile, homeDir: fakeHome }),
        `expected findBlockedSensitivePath to block ${p}`,
      ).not.toBeNull();
      expect(
        () =>
          readFilePreview(
            { path: p },
            { allowedRoots: [], profileRootDir: customProfile, homeDir: fakeHome },
          ),
        `expected readFilePreview to block ${p}`,
      ).toThrow(FilePreviewError);
      expect(
        () =>
          validateBrowserUploadFiles([p], {
            allowedRoots: [],
            profileRootDir: customProfile,
            homeDir: fakeHome,
          }),
        `expected validateBrowserUploadFiles to block ${p}`,
      ).toThrow(/UPLOAD_SENSITIVE_PATH/);
    }

    // 3. Linux virtual filesystems hard-denied
    for (const [virtPath, expectedPrefix] of [
      ["/proc/self/environ", "/proc"],
      ["/sys/kernel/notes", "/sys"],
      ["/dev/null", "/dev"],
    ] as const) {
      expect(
        findBlockedSensitivePath(virtPath, { profileRootDir: customProfile, homeDir: fakeHome }),
        `expected virtual fs blocked: ${virtPath}`,
      ).toBe(expectedPrefix);
    }

    // 4. Existing repo sensitive file checks (.env.local / .sqlite / .db) remain strictly enforced
    expect(isSensitiveRepoFile(".env.local")).toBe(true);
    expect(isSensitiveRepoFile("data/app.sqlite")).toBe(true);
    expect(isSensitiveRepoFile("state.db")).toBe(true);
  });

  it("wires non-blocking workspaceRoots on NodeAgent even when allowedRoots is empty", () => {
    const dir = makeDir("nous-workspace-roots-");
    const wsRoot = join(dir, "workspaces");
    mkdirSync(wsRoot, { recursive: true });

    const agent = new NodeAgent({
      nodeId: "node-ws-roots-test",
      hubWsUrl: "ws://127.0.0.1:19999",
      keyDir: join(dir, "keys"),
      allowedRoots: [],
      workspaceRoots: [wsRoot],
    });
    const internal = agent as unknown as {
      allowedRoots: string[];
      workspaceRoots: string[];
    };
    expect(internal.allowedRoots).toEqual([]);
    expect(internal.workspaceRoots).toEqual([wsRoot]);
  });
});
