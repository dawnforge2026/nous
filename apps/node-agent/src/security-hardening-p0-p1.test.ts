import { mkdirSync, realpathSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { WebSocketServer, type WebSocket } from "ws";
import type { InvariantGuardRule } from "@nous/protocol";
import { assertPathWithinAllowedRoots } from "./allowed-roots.js";
import { validateBrowserUploadFiles } from "./browser-upload-guard.js";
import { FilePreviewError, openFileExternally, readFilePreview } from "./file-preview.js";
import {
  evaluateAcpPermissionRequest,
  NodeAgent,
} from "./index.js";

describe("@nous/node-agent P0/P1 security & reliability hardening", () => {
  const cleanups: Array<() => Promise<void> | void> = [];

  afterEach(async () => {
    for (const fn of cleanups.splice(0).reverse()) {
      try {
        await fn();
      } catch {
        // ignore teardown errors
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

  describe("Defect 1: acp-permission-policy Hard L2 shell-guard bypasses & guard:*:path symlink bypass", () => {
    it("classifies multi-heredoc operators individually per segment + downstream pipeline", () => {
      // First heredoc feeds `cat` (data), second feeds `bash` (exec) -> MUST catch Hard L2 in second heredoc!
      const multiHeredocExec = [
        "cat <<'EOF1' > /tmp/safe-note.txt; bash <<'EOF2'",
        "benign readme text about git reset --hard",
        "EOF1",
        "git reset --hard HEAD~1",
        "EOF2",
      ].join("\n");

      const verdict = evaluateAcpPermissionRequest({
        permissionLevel: "L1",
        policy: "auto_l1",
        req: { title: "Run shell", kind: "execute", rawInput: { command: multiHeredocExec } },
      });
      expect(verdict).toMatchObject({
        action: "ask_l2",
        matchedRule: "git_reset_hard",
        riskTier: "hard_l2",
        denyAllowSession: true,
      });

      // Second heredoc piped into sh -> MUST catch Hard L2 in second heredoc!
      const multiHeredocPiped = [
        "cat <<'A' > /tmp/a.txt && cat <<'B' | sh",
        "harmless doc text",
        "A",
        "chmod -R 777 /",
        "B",
      ].join("\n");
      const pipedVerdict = evaluateAcpPermissionRequest({
        permissionLevel: "L1",
        policy: "auto_l1",
        req: { title: "Run shell", kind: "execute", rawInput: { command: multiHeredocPiped } },
      });
      expect(pipedVerdict).toMatchObject({
        action: "ask_l2",
        matchedRule: "chmod_recursive_777",
        riskTier: "hard_l2",
      });
    });

    it("scans unescaped $(...) and backtick substitutions in unquoted data heredocs while keeping quoted & \\EOF heredocs inert", () => {
      // Unquoted heredoc with $(...) command substitution -> caught as Hard L2!
      const unquotedCmdSub = [
        "cat <<EOF > /tmp/out.txt",
        "hello $(git push --force origin main)",
        "EOF",
      ].join("\n");
      expect(
        evaluateAcpPermissionRequest({
          permissionLevel: "L1",
          policy: "auto_l1",
          req: { title: "Run shell", kind: "execute", rawInput: { command: unquotedCmdSub } },
        }),
      ).toMatchObject({
        action: "ask_l2",
        matchedRule: "git_push_dangerous",
        riskTier: "hard_l2",
      });

      // Unquoted heredoc with backtick command substitution -> caught as Hard L2!
      const unquotedBacktick = [
        "cat <<EOF > /tmp/out.txt",
        "hello `sudo rm -rf /`",
        "EOF",
      ].join("\n");
      expect(
        evaluateAcpPermissionRequest({
          permissionLevel: "L1",
          policy: "auto_l1",
          req: { title: "Run shell", kind: "execute", rawInput: { command: unquotedBacktick } },
        }),
      ).toMatchObject({
        action: "ask_l2",
        matchedRule: "privilege_escalation",
        riskTier: "hard_l2",
      });

      // Unquoted heredoc with \\$(...) (escaped backslash + unescaped $(...)) -> caught!
      const unquotedDoubleBackslash = [
        "cat <<EOF > /tmp/out.txt",
        "prefix \\\\$(chmod -R 777 /)",
        "EOF",
      ].join("\n");
      expect(
        evaluateAcpPermissionRequest({
          permissionLevel: "L1",
          policy: "auto_l1",
          req: { title: "Run shell", kind: "execute", rawInput: { command: unquotedDoubleBackslash } },
        }),
      ).toMatchObject({
        action: "ask_l2",
        matchedRule: "chmod_recursive_777",
        riskTier: "hard_l2",
      });

      // Escaped \$(...) inside unquoted heredoc -> inert Auto L1
      const escapedDollar = [
        "cat <<EOF > /tmp/out.txt",
        "doc example: \\$(sudo rm -rf /)",
        "EOF",
      ].join("\n");
      expect(
        evaluateAcpPermissionRequest({
          permissionLevel: "L1",
          policy: "auto_l1",
          req: { title: "Run shell", kind: "execute", rawInput: { command: escapedDollar } },
        }).action,
      ).toBe("allow");

      // Backslash-quoted delimiter `<<\EOF` -> inert Auto L1
      const backslashDelim = [
        "cat <<\\EOF > /tmp/out.txt",
        "doc example: $(sudo rm -rf /)",
        "EOF",
      ].join("\n");
      expect(
        evaluateAcpPermissionRequest({
          permissionLevel: "L1",
          policy: "auto_l1",
          req: { title: "Run shell", kind: "execute", rawInput: { command: backslashDelim } },
        }).action,
      ).toBe("allow");

      // Single-quoted delimiter `<<'EOF'` -> inert Auto L1
      const singleQuotedDelim = [
        "cat <<'EOF' > /tmp/out.txt",
        "doc example: $(git push --force origin main)",
        "EOF",
      ].join("\n");
      expect(
        evaluateAcpPermissionRequest({
          permissionLevel: "L1",
          policy: "auto_l1",
          req: { title: "Run shell", kind: "execute", rawInput: { command: singleQuotedDelim } },
        }).action,
      ).toBe("allow");
    });

    it("unwraps exec/timeout/nice/setsid/stdbuf/ionice/chrt/strace/nohup/sudo/doas wrappers before masking & rule scanning", () => {
      const cases: Array<{ cmd: string; expectedRule: string; expectedTier?: "hard_l2" | "soft_l2" }> = [
        { cmd: 'exec bash -c "rm -rf /"', expectedRule: "rm_recursive_force", expectedTier: "soft_l2" },
        { cmd: 'exec bash -c "chmod -R 777 /"', expectedRule: "chmod_recursive_777", expectedTier: "hard_l2" },
        {
          cmd: 'timeout 10 sh -c "git push --force origin main"',
          expectedRule: "git_push_dangerous",
          expectedTier: "hard_l2",
        },
        { cmd: "nohup sudo id", expectedRule: "privilege_escalation", expectedTier: "hard_l2" },
        { cmd: "nice -n 5 chmod -R 777 /", expectedRule: "chmod_recursive_777", expectedTier: "hard_l2" },
        { cmd: "setsid -f shutdown -h now", expectedRule: "system_destructive_cmd", expectedTier: "hard_l2" },
        { cmd: "stdbuf -oL doas id", expectedRule: "privilege_escalation", expectedTier: "hard_l2" },
        { cmd: "ionice -c 3 mkfs.ext4 /dev/sda1", expectedRule: "system_destructive_cmd", expectedTier: "hard_l2" },
        { cmd: "chrt -f 10 chmod -R 777 /", expectedRule: "chmod_recursive_777", expectedTier: "hard_l2" },
        {
          cmd: 'strace -f -o /tmp/trace.log bash -c "git reset --hard HEAD~1"',
          expectedRule: "git_reset_hard",
          expectedTier: "hard_l2",
        },
      ];

      for (const tc of cases) {
        const verdict = evaluateAcpPermissionRequest({
          permissionLevel: "L1",
          policy: "auto_l1",
          req: { title: "Run shell", kind: "execute", rawInput: { command: tc.cmd } },
        });
        expect(verdict, `wrapper bypass should be caught: ${tc.cmd}`).toMatchObject({
          action: "ask_l2",
          matchedRule: tc.expectedRule,
          ...(tc.expectedTier ? { riskTier: tc.expectedTier } : {}),
        });
      }
    });

    it("blocks symlink bypasses against declarative guard:*:path invariant rules", () => {
      const base = makeDir("nous-inv-symlink");
      const protectedDir = join(base, "protected-secrets");
      const workspaceDir = join(base, "workspace");
      mkdirSync(protectedDir, { recursive: true });
      mkdirSync(workspaceDir, { recursive: true });
      const secretFile = join(protectedDir, "prod.yaml");
      writeFileSync(secretFile, "secret: true\n", "utf-8");

      const symlinkDir = join(workspaceDir, "innocent-link");
      symlinkSync(protectedDir, symlinkDir, "dir");

      const guards: InvariantGuardRule[] = [
        {
          invariantId: "protect-prod-secrets",
          rule: "Never mutate protected-secrets",
          action: "deny",
          matchKind: "path",
          pattern: protectedDir,
        },
      ];

      // File edit tool targeting symlink inside workspace pointing into protectedDir -> DENIED!
      const fileVerdict = evaluateAcpPermissionRequest({
        permissionLevel: "L1",
        policy: "bypass",
        cwd: workspaceDir,
        invariantGuards: guards,
        req: {
          title: "edit_file",
          kind: "edit",
          rawInput: { path: join(symlinkDir, "prod.yaml") },
        },
      });
      expect(fileVerdict).toMatchObject({
        action: "reject",
        decision: "reject",
        reason: "invariant_guard_denied",
      });

      // Relative symlink path via shell redirection -> DENIED!
      const shellVerdict = evaluateAcpPermissionRequest({
        permissionLevel: "L1",
        policy: "bypass",
        cwd: workspaceDir,
        invariantGuards: guards,
        req: {
          title: "Run shell",
          kind: "execute",
          rawInput: { command: "echo pwn > innocent-link/prod.yaml" },
        },
      });
      expect(shellVerdict).toMatchObject({
        action: "reject",
        decision: "reject",
        reason: "invariant_guard_denied",
      });
    });
  });

  describe("Defect 2: ..hidden prefix fix across allowed-roots and browser-upload-guard", () => {
    it("fixes !rel.startsWith('..') prefix bug for ..hidden files across allowed-roots and browser-upload-guard", () => {
      const base = makeDir("nous-dotdot-hidden");
      const root = join(base, "root");
      const fakeHome = join(base, "home");
      const profilesDir = join(fakeHome, ".nous", "browser-profiles");
      mkdirSync(root, { recursive: true });
      mkdirSync(profilesDir, { recursive: true });

      const hiddenInRoot = join(root, "..hidden");
      writeFileSync(hiddenInRoot, "inside root\n", "utf-8");

      // 1. allowed-roots: ..hidden inside allowedRoot MUST be accepted (inside root!)
      expect(assertPathWithinAllowedRoots(hiddenInRoot, [root])).toBe(realpathSync(hiddenInRoot));
      // Parent traversal MUST still throw
      expect(() => assertPathWithinAllowedRoots(join(base, "outside"), [root])).toThrow(
        /PATH_OUTSIDE_ALLOWED_ROOTS/,
      );

      // 2. browser-upload-guard: ..hidden inside browserProfilesDir MUST be recognized as inside & blocked!
      const hiddenInProfiles = join(profilesDir, "..hidden-cookie");
      writeFileSync(hiddenInProfiles, "secret-cookie", "utf-8");
      expect(() =>
        validateBrowserUploadFiles([hiddenInProfiles], {
          allowedRoots: [base],
          browserProfilesDir: profilesDir,
          homeDir: fakeHome,
        }),
      ).toThrow(/UPLOAD_SENSITIVE_PATH/);
    });
  });

  describe("Defect 6: file-preview credential/executable blocks & unrestricted empty allowedRoots", () => {
    it("allows regular files when allowedRoots is empty while blocking sensitive credential dirs/files and executables in openFileExternally(default)", async () => {
      const base = makeDir("nous-fp-hardening");
      const home = join(base, "home");
      const profilesDir = join(base, "custom-browser-profiles");
      mkdirSync(join(home, ".ssh"), { recursive: true });
      mkdirSync(join(home, ".aws"), { recursive: true });
      mkdirSync(join(home, ".gnupg"), { recursive: true });
      mkdirSync(join(home, ".kube"), { recursive: true });
      mkdirSync(join(home, ".nous-profiles", "work"), { recursive: true });
      mkdirSync(join(home, ".claude"), { recursive: true });
      mkdirSync(join(home, ".codex"), { recursive: true });
      mkdirSync(profilesDir, { recursive: true });

      const normalDoc = join(home, "notes.md");
      const sshKey = join(home, ".ssh", "id_ed25519");
      const awsCreds = join(home, ".aws", "credentials");
      const gpgFile = join(home, ".gnupg", "secring.gpg");
      const kubeCfg = join(home, ".kube", "config");
      const nousProfileFile = join(home, ".nous-profiles", "work", "profile.json");
      const claudeCreds = join(home, ".claude", ".credentials.json");
      const codexAuth = join(home, ".codex", "auth.json");
      const browserCookie = join(profilesDir, "work", "Cookies");
      mkdirSync(join(profilesDir, "work"), { recursive: true });

      for (const f of [
        normalDoc,
        sshKey,
        awsCreds,
        gpgFile,
        kubeCfg,
        nousProfileFile,
        claudeCreds,
        codexAuth,
        browserCookie,
      ]) {
        writeFileSync(f, "test-content\n", "utf-8");
      }

      // 1. Empty allowedRoots grants unrestricted access to regular files (sensitive paths still hard-blocked)
      const unrestrictedRes = readFilePreview({ path: normalDoc }, { allowedRoots: [] });
      expect(unrestrictedRes.content).toContain("test-content");

      // 2. Sensitive dirs & credential files blocked even when parent home is in allowedRoots
      for (const blockedPath of [
        sshKey,
        awsCreds,
        gpgFile,
        kubeCfg,
        nousProfileFile,
        claudeCreds,
        codexAuth,
        browserCookie,
      ]) {
        expect(
          () =>
            readFilePreview(
              { path: blockedPath },
              { allowedRoots: [base], browserProfilesDir: profilesDir, homeDir: home },
            ),
          `expected SENSITIVE_FILE_BLOCKED for ${blockedPath}`,
        ).toThrow(FilePreviewError);
      }

      // 3. Executable/launcher extensions blocked in openFileExternally(app: "default"), allowed in app: "vscode"
      const spawned: Array<{ command: string; args: string[] }> = [];
      for (const ext of [".exe", ".bat", ".cmd", ".ps1", ".vbs", ".hta", ".msi", ".lnk", ".command", ".app", ".desktop", ".sh"]) {
        const execFile = join(home, `payload${ext}`);
        writeFileSync(execFile, "echo hi\n", "utf-8");
        await expect(
          openFileExternally(
            { path: execFile, app: "default" },
            {
              allowedRoots: [base],
              platform: "darwin",
              spawnDetached: async (command, args) => {
                spawned.push({ command, args });
              },
            },
          ),
          `expected default open blocked for ${ext}`,
        ).rejects.toThrow(/SENSITIVE_FILE_BLOCKED/);
      }
      expect(spawned).toHaveLength(0);

      // Opening `.sh` in VS Code editor remains allowed (non-executing editor view)
      const shFile = join(home, "payload.sh");
      const vscodeRes = await openFileExternally(
        { path: shFile, app: "vscode" },
        {
          allowedRoots: [base],
          platform: "darwin",
          findExecutable: (name) => (name === "code" ? "/usr/local/bin/code" : null),
          spawnDetached: async (command, args) => {
            spawned.push({ command, args });
          },
        },
      );
      expect(vscodeRes.opened).toBe(true);
      expect(spawned).toHaveLength(1);
    });
  });

  describe("Defect 6: NodeAgent handshake timeout, register-handshake error & duplicate active runId", () => {
    it("enforces post-upgrade registerTimeout when Hub never sends node.challenge", async () => {
      const base = makeDir("nous-na-timeout");
      const keyDir = join(base, "keys");
      let connectionCount = 0;

      const wss = new WebSocketServer({ host: "127.0.0.1", port: 0 });
      cleanups.push(() => new Promise<void>((r) => wss.close(() => r())));
      await new Promise<void>((r) => wss.once("listening", () => r()));
      const port = (wss.address() as { port: number }).port;

      wss.on("connection", (ws) => {
        connectionCount += 1;
        if (connectionCount === 1) {
          // Intentionally stall after WS upgrade (no challenge, no register ACK)
          return;
        }
        ws.on("message", (raw) => {
          const msg = JSON.parse(raw.toString("utf-8")) as Record<string, unknown>;
          if (msg.method === "node.register") {
            ws.send(JSON.stringify({ jsonrpc: "2.0", id: msg.id, result: { ok: true } }));
          }
        });
        ws.send(
          JSON.stringify({
            jsonrpc: "2.0",
            priority: "control",
            method: "node.challenge",
            params: { nonce: "nonce-retry-ok" },
          }),
        );
      });

      const agent = new NodeAgent({
        nodeId: "node-timeout-test",
        hubWsUrl: `ws://127.0.0.1:${port}`,
        keyDir,
        allowedRoots: [base],
        handshakeTimeoutMs: 600,
        reconnectBaseDelayMs: 50,
        heartbeatIntervalMs: 60_000,
      });
      cleanups.push(() => agent.stop());

      // First connection times out post-upgrade -> reconnects -> second connection succeeds!
      await agent.start(10_000);
      expect(connectionCount).toBeGreaterThanOrEqual(2);
    }, 15_000);

    it("rejects duplicate active runId in session.run_turn and allows host.exec cleanly", async () => {
      const base = makeDir("nous-na-rpc-guards");
      const roRepo = join(base, "ro-repo");
      const scratch = join(base, "scratch");
      const keyDir = join(base, "keys");
      mkdirSync(roRepo, { recursive: true });
      mkdirSync(scratch, { recursive: true });
      writeFileSync(join(roRepo, "README.md"), "# ReadOnly\n", "utf-8");

      const wss = new WebSocketServer({ host: "127.0.0.1", port: 0 });
      cleanups.push(() => new Promise<void>((r) => wss.close(() => r())));
      await new Promise<void>((r) => wss.once("listening", () => r()));
      const port = (wss.address() as { port: number }).port;

      let nodeWs: WebSocket | null = null;
      const pendingReplies = new Map<string, (msg: Record<string, unknown>) => void>();
      let seq = 1;

      wss.on("connection", (ws) => {
        nodeWs = ws;
        ws.on("message", (raw) => {
          const msg = JSON.parse(raw.toString("utf-8")) as Record<string, unknown>;
          if (typeof msg.id === "string" && pendingReplies.has(msg.id)) {
            const resolve = pendingReplies.get(msg.id)!;
            pendingReplies.delete(msg.id);
            resolve(msg);
            return;
          }
          if (msg.method === "node.register") {
            ws.send(JSON.stringify({ jsonrpc: "2.0", id: msg.id, result: { ok: true } }));
          }
        });
        ws.send(
          JSON.stringify({
            jsonrpc: "2.0",
            priority: "control",
            method: "node.challenge",
            params: { nonce: "nonce-rpc-guards" },
          }),
        );
      });

      const callRpc = (method: string, params: unknown): Promise<Record<string, unknown>> =>
        new Promise((resolve) => {
          const id = `rpc-${seq++}`;
          pendingReplies.set(id, resolve);
          nodeWs!.send(JSON.stringify({ jsonrpc: "2.0", id, priority: "normal", method, params }));
        });

      const slowProviderScript = join(scratch, "slow-acp.mjs");
      writeFileSync(slowProviderScript, "setTimeout(() => {}, 10000);\n", "utf-8");

      const agent = new NodeAgent({
        nodeId: "node-rpc-guards-test",
        hubWsUrl: `ws://127.0.0.1:${port}`,
        keyDir,
        allowedRoots: [base],
        readOnlyRoots: [roRepo],
        heartbeatIntervalMs: 60_000,
        providers: [
          {
            id: "mock-slow",
            command: process.execPath,
            args: [slowProviderScript],
          },
        ],
      });
      cleanups.push(() => agent.stop());
      await agent.start();

      // 1. host.exec command inside repo runs cleanly (readOnlyRoots runtime blocking removed)
      const allowedExec = await callRpc("host.exec", {
        execId: "exec-ro-allow-1",
        command: process.platform === "win32" ? "findstr" : "cat",
        args: process.platform === "win32" ? ["ReadOnly", "README.md"] : ["README.md"],
        cwd: roRepo,
      });
      expect(allowedExec.error).toBeUndefined();
      expect((allowedExec.result as { stdout: string }).stdout).toContain("# ReadOnly");

      // 2. Duplicate active runId in session.run_turn -> rejected instead of clobbering AbortController
      const firstRun = await callRpc("session.run_turn", {
        runId: "run-dup-001",
        sessionId: "sess-dup-001",
        generation: 1,
        provider: "mock-slow",
        model: "default",
        cwd: scratch,
        userPrompt: "first",
      });
      expect(firstRun.error).toBeUndefined();
      expect((firstRun.result as { accepted: boolean }).accepted).toBe(true);

      const secondRun = await callRpc("session.run_turn", {
        runId: "run-dup-001",
        sessionId: "sess-dup-001",
        generation: 1,
        provider: "mock-slow",
        model: "default",
        cwd: scratch,
        userPrompt: "duplicate",
      });
      expect((secondRun.error as { message: string }).message).toContain("Duplicate active runId");

      // Cancel run so teardown is instant
      await callRpc("session.cancel", { sessionId: "sess-dup-001", runId: "run-dup-001", generation: 2 });
    }, 20_000);
  });
});
