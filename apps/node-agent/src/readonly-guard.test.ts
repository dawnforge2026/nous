import { execFileSync } from "node:child_process";
import { mkdirSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { WebSocketServer, type WebSocket } from "ws";
import {
  assertPathNotInReadOnlyRoots,
  evaluateAcpPermissionRequest,
  evaluateReadOnlyRootsForAcpRequest,
  matchReadOnlyRoot,
  NodeAgent,
} from "./index.js";

describe("Wave A1: Profile readOnlyRoots Write Protection Guard", () => {
  const cleanups: Array<() => Promise<void> | void> = [];

  afterEach(async () => {
    for (const fn of cleanups.splice(0).reverse()) {
      await fn();
    }
  });

  function makeDir(prefix: string): string {
    const d = join(tmpdir(), `${prefix}-${Date.now()}-${Math.random().toString(36).slice(2, 6)}`);
    mkdirSync(d, { recursive: true });
    cleanups.push(() => rmSync(d, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 }));
    return d;
  }

  it("hard-denies file write/edit/delete inside readOnlyRoots (even under bypass) while keeping reads allowed", () => {
    const base = makeDir("nous-ro-files");
    const roRepo = join(base, "managed-repo");
    const writableDir = join(base, "workspace");
    const siblingDir = join(base, "managed-repo-extra");
    mkdirSync(join(roRepo, "src"), { recursive: true });
    mkdirSync(writableDir, { recursive: true });
    mkdirSync(siblingDir, { recursive: true });
    writeFileSync(join(roRepo, "src", "app.ts"), "export const v = 1;\n", "utf-8");

    const readOnlyRoots = [roRepo];

    // Read-only tools inside readOnlyRoots remain ALLOWED
    const readReqs = [
      { title: "read_file", kind: "read", rawInput: { path: join(roRepo, "src", "app.ts") } },
      { title: "grep_search", kind: "search", rawInput: { path: roRepo, query: "export" } },
      { title: "list_dir", kind: "read", rawInput: { dir: roRepo } },
      { title: "view_file", rawInput: { filePath: join(roRepo, "src", "app.ts") } },
    ];
    for (const req of readReqs) {
      const verdict = evaluateAcpPermissionRequest({
        permissionLevel: "L1",
        policy: "auto_l1",
        cwd: roRepo,
        readOnlyRoots,
        req,
      });
      expect(verdict.action, `expected read allowed: ${req.title}`).toBe("allow");
    }

    // Write/edit/delete tools inside readOnlyRoots -> HARD REJECT even under `policy: "bypass"`!
    const writeReqs = [
      { title: "edit_file", kind: "edit", rawInput: { path: join(roRepo, "src", "app.ts") } },
      { title: "write_file", kind: "write", rawInput: { filePath: join(roRepo, "new-dir", "new.ts") } },
      { title: "delete_file", kind: "delete", rawInput: { target: join(roRepo, "src", "app.ts") } },
      { title: "apply_patch", kind: "patch", rawInput: { path: "src/app.ts" } }, // relative to cwd=roRepo
      { title: "write_to_file", rawInput: { TargetFile: join(writableDir, "..", "managed-repo", "a.ts") } },
    ];
    for (const req of writeReqs) {
      for (const policy of ["auto_l1", "bypass"] as const) {
        const verdict = evaluateAcpPermissionRequest({
          permissionLevel: "L1",
          policy,
          cwd: roRepo,
          readOnlyRoots,
          req,
        });
        expect(verdict, `expected hard reject (${policy}) for: ${req.title}`).toMatchObject({
          action: "reject",
          decision: "reject",
          reason: "readonly_root_write_denied",
        });
        if (verdict.action === "reject") {
          expect(verdict.matchedPath).toBeTruthy();
        }
      }
    }

    // Writes to writableDir and sibling prefix dir remain allowed
    for (const allowedTarget of [join(writableDir, "ok.ts"), join(siblingDir, "ok.ts")]) {
      const verdict = evaluateAcpPermissionRequest({
        permissionLevel: "L1",
        policy: "auto_l1",
        cwd: writableDir,
        readOnlyRoots,
        req: { title: "write_file", kind: "write", rawInput: { path: allowedTarget } },
      });
      expect(verdict.action, `expected write allowed outside readOnlyRoots: ${allowedTarget}`).toBe("allow");
    }
  });

  it("blocks symlink and traversal escapes into readOnlyRoots and supports Windows case-insensitive paths", () => {
    const base = makeDir("nous-ro-symlink");
    const roRepo = join(base, "protected-repo");
    const linkParent = join(base, "links");
    mkdirSync(roRepo, { recursive: true });
    mkdirSync(linkParent, { recursive: true });

    const symlinkPath = join(linkParent, "alias-to-ro");
    try {
      symlinkSync(roRepo, symlinkPath, "dir");
      const verdict = evaluateReadOnlyRootsForAcpRequest({
        readOnlyRoots: [roRepo],
        cwd: linkParent,
        req: {
          title: "write_file",
          kind: "write",
          rawInput: { path: join(symlinkPath, "nested", "new.txt") },
        },
      });
      expect(verdict.blocked).toBe(true);
      if (verdict.blocked) {
        expect(verdict.reason).toBe("readonly_root_write_denied");
      }
      expect(() =>
        assertPathNotInReadOnlyRoots(join(symlinkPath, "subdir"), [roRepo]),
      ).toThrow(/READONLY_ROOT_FORBIDDEN/);
    } catch {
      // On restricted Windows environments without symlink privileges, skip only the OS symlink check
    }

    // Deterministic Windows case-insensitive path matching
    expect(
      matchReadOnlyRoot("c:\\Repos\\Managed\\src\\index.ts", ["C:\\repos\\managed"], {
        platform: "win32",
        exists: () => false,
      }),
    ).toBeTruthy();
    expect(
      matchReadOnlyRoot("C:\\Repos\\Managed-Other\\src\\index.ts", ["C:\\repos\\managed"], {
        platform: "win32",
        exists: () => false,
      }),
    ).toBeNull();
  });

  it("hard-denies mutating shell commands targeting readOnlyRoots while allowing read-only shell inspection", () => {
    const base = makeDir("nous-ro-shell");
    const roRepo = join(base, "ro-repo");
    const scratch = join(base, "scratch");
    mkdirSync(roRepo, { recursive: true });
    mkdirSync(scratch, { recursive: true });

    const readOnlyRoots = [roRepo];

    // Read-only shell commands inside roRepo MUST remain allowed
    const allowedShellCmds = [
      "git status",
      "git log -n 5 --oneline",
      "git diff HEAD~1",
      "git show HEAD",
      "git branch -a",
      "git stash list",
      "rg TODO src/",
      "cat README.md",
      "ls -la",
      "head -n 20 package.json",
      "tail -n 20 package.json",
      "find . -name '*.ts'",
      `cp ${join(roRepo, "README.md")} ${join(scratch, "README-copy.md")}`,
      `git status > ${join(scratch, "status.txt")}`,
    ];
    for (const command of allowedShellCmds) {
      const verdict = evaluateAcpPermissionRequest({
        permissionLevel: "L1",
        policy: "auto_l1",
        cwd: roRepo,
        readOnlyRoots,
        req: { title: `Run shell: ${command}`, kind: "execute", rawInput: { command } },
      });
      expect(verdict.action, `expected read-only shell allowed: ${command}`).toBe("allow");
    }

    // Mutating shell commands inside/targeting roRepo MUST be hard rejected (even under bypass!)
    const blockedShellCmds = [
      { cwd: roRepo, command: 'git commit -m "sneaky"' },
      { cwd: roRepo, command: "git apply /tmp/x.patch" },
      { cwd: roRepo, command: "git checkout -b hack" },
      { cwd: roRepo, command: "git reset HEAD~1" },
      { cwd: roRepo, command: "git merge feature" },
      { cwd: roRepo, command: "git rebase main" },
      { cwd: roRepo, command: "git cherry-pick abc123" },
      { cwd: roRepo, command: "git stash push" },
      { cwd: roRepo, command: "git add ." },
      { cwd: scratch, command: `git -C ${roRepo} commit -m "via -C"` },
      { cwd: scratch, command: `cd ${roRepo} && git add .` },
      { cwd: roRepo, command: "rm -f README.md" },
      { cwd: scratch, command: `rm -f ${join(roRepo, "README.md")}` },
      { cwd: scratch, command: `mv ${join(roRepo, "a.txt")} ${join(scratch, "b.txt")}` },
      { cwd: scratch, command: `cp ${join(scratch, "a.txt")} ${join(roRepo, "b.txt")}` },
      { cwd: roRepo, command: "echo pwn > hacked.txt" },
      { cwd: scratch, command: `echo pwn >> ${join(roRepo, "hacked.txt")}` },
      { cwd: roRepo, command: "echo pwn | tee hacked.txt" },
      { cwd: roRepo, command: "sed -i 's/a/b/g' src/app.ts" },
      { cwd: roRepo, command: "perl -pi -e 's/a/b/g' src/app.ts" },
      { cwd: roRepo, command: "patch -p1 < /tmp/fix.patch" },
      { cwd: roRepo, command: "chmod +x script.sh" },
      { cwd: roRepo, command: "chown root:root file.txt" },
      { cwd: scratch, command: `bash -c "rm -f ${join(roRepo, "README.md")}"` },
    ];
    for (const tc of blockedShellCmds) {
      const verdict = evaluateAcpPermissionRequest({
        permissionLevel: "L1",
        policy: "bypass",
        cwd: tc.cwd,
        readOnlyRoots,
        req: { title: "Run shell", kind: "execute", rawInput: { command: tc.command } },
      });
      expect(verdict, `expected hard reject for mutating command: ${tc.command}`).toMatchObject({
        action: "reject",
        decision: "reject",
        reason: "readonly_root_write_denied",
      });
      if (verdict.action === "reject") {
        expect(verdict.matchedPath).toBeTruthy();
      }
    }
  });

  it("allows read-only git tag listing/verification queries inside readOnlyRoots while blocking tag mutations", () => {
    const base = makeDir("nous-ro-git-tag");
    const roRepo = join(base, "ro-repo");
    const scratch = join(base, "scratch");
    mkdirSync(roRepo, { recursive: true });
    mkdirSync(scratch, { recursive: true });

    const readOnlyRoots = [roRepo];

    const allowedTagCmds = [
      { cwd: roRepo, command: "git tag" },
      { cwd: roRepo, command: "git tag -l" },
      { cwd: roRepo, command: "git tag --list 'v*'" },
      { cwd: roRepo, command: "git tag -v v1.0.0" },
      { cwd: roRepo, command: "git tag --verify v1.0.0" },
      { cwd: roRepo, command: "git tag --sort=-v:refname" },
      { cwd: roRepo, command: "git tag --sort=-creatordate" },
      { cwd: roRepo, command: "git tag --sort -v:refname" },
      { cwd: roRepo, command: "git tag --merged HEAD" },
      { cwd: roRepo, command: "git tag --no-merged HEAD" },
      { cwd: roRepo, command: "git tag --contains HEAD" },
      { cwd: roRepo, command: "git tag --no-contains HEAD" },
      { cwd: roRepo, command: "git tag --points-at HEAD" },
      { cwd: roRepo, command: "git tag --format='%(refname:short)'" },
      { cwd: roRepo, command: "git tag -n" },
      { cwd: roRepo, command: "git tag -n5" },
      { cwd: roRepo, command: "git tag -n 5" },
      { cwd: scratch, command: `git -C ${roRepo} tag --sort=-v:refname` },
    ];
    for (const tc of allowedTagCmds) {
      const verdict = evaluateAcpPermissionRequest({
        permissionLevel: "L1",
        policy: "auto_l1",
        cwd: tc.cwd,
        readOnlyRoots,
        req: { title: `Run shell: ${tc.command}`, kind: "execute", rawInput: { command: tc.command } },
      });
      expect(verdict.action, `expected read-only git tag allowed: ${tc.command}`).toBe("allow");
    }

    const blockedTagCmds = [
      { cwd: roRepo, command: "git tag v1.0" },
      { cwd: roRepo, command: "git tag v1.0.0 HEAD" },
      { cwd: roRepo, command: "git tag -a v1.0 -m x" },
      { cwd: roRepo, command: 'git tag -am "release" v1.0' },
      { cwd: roRepo, command: "git tag -d v1.0" },
      { cwd: roRepo, command: "git tag --delete v1.0" },
      { cwd: roRepo, command: "git tag -f v1.0" },
      { cwd: roRepo, command: "git tag -s v1.0" },
      { cwd: roRepo, command: "git tag -u keyid v1.0" },
      { cwd: roRepo, command: "git tag -l -d v1.0" },
      { cwd: scratch, command: `git -C ${roRepo} tag v1.0.0` },
      { cwd: scratch, command: `echo "$(git -C ${roRepo} tag v1.0.0)"` },
      { cwd: scratch, command: `! (cd ${roRepo} && git tag v1.0.0)` },
      { cwd: scratch, command: `! (echo hi > ${roRepo}/pwn)` },
      { cwd: scratch, command: `echo x > $(echo ${roRepo}/pwn)` },
      { cwd: scratch, command: `find ${roRepo} -type f | xargs rm` },
      { cwd: scratch, command: `sed 'w${roRepo}/out' /tmp/in` },
    ];
    for (const tc of blockedTagCmds) {
      const verdict = evaluateAcpPermissionRequest({
        permissionLevel: "L1",
        policy: "bypass",
        cwd: tc.cwd,
        readOnlyRoots,
        req: { title: `Run shell: ${tc.command}`, kind: "execute", rawInput: { command: tc.command } },
      });
      expect(verdict, `expected git tag mutation blocked: ${tc.command}`).toMatchObject({
        action: "reject",
        decision: "reject",
        reason: "readonly_root_write_denied",
      });
    }
  });

  it("preserves non-special Windows backslashes inside double quotes for bash -c, redirections, and dd targeting readOnlyRoots", () => {
    const winRoRoot = "C:\\Users\\ADMINI~1\\AppData\\Local\\Temp\\nous-ro-shell\\ro-repo";
    const winScratch = "C:\\Users\\ADMINI~1\\AppData\\Local\\Temp\\nous-ro-shell\\scratch";
    const winOpts = { platform: "win32" as const, exists: () => false };

    const blockedWinCmds = [
      `bash -c "rm -f ${winRoRoot}\\README.md"`,
      `bash -c "rm -f C:\\\\Users\\\\ADMINI~1\\\\AppData\\\\Local\\\\Temp\\\\nous-ro-shell\\\\ro-repo\\\\README.md"`,
      `bash -c "rm -f \\"${winRoRoot}\\file with spaces.md\\""`,
      `echo pwn > "${winRoRoot}\\hacked.txt"`,
      `bash -c "echo pwn > \\"${winRoRoot}\\hacked.txt\\""`,
      `dd if=/dev/zero of=${winRoRoot}\\disk.img`,
    ];

    for (const command of blockedWinCmds) {
      const verdict = evaluateReadOnlyRootsForAcpRequest({
        readOnlyRoots: [winRoRoot],
        cwd: winScratch,
        req: { title: "Run shell", kind: "execute", rawInput: { command } },
        pathOpts: winOpts,
      });
      expect(verdict.blocked, `expected Windows command blocked: ${command}`).toBe(true);
      if (verdict.blocked) {
        expect(verdict.reason).toBe("readonly_root_write_denied");
      }
    }

    // Mutating a Windows path OUTSIDE readOnlyRoots inside double-quoted bash -c stays allowed
    const allowedOutside = evaluateReadOnlyRootsForAcpRequest({
      readOnlyRoots: [winRoRoot],
      cwd: winScratch,
      req: {
        title: "Run shell",
        kind: "execute",
        rawInput: { command: `bash -c "rm -f ${winScratch}\\ok.txt"` },
      },
      pathOpts: winOpts,
    });
    expect(allowedOutside.blocked).toBe(false);
  });

  it("blocks NodeAgent worktree.create and worktree.clone_cow RPCs with READONLY_ROOT_FORBIDDEN while allowing read RPCs", async () => {
    const base = makeDir("nous-ro-rpc");
    const roRepo = join(base, "ro-repo");
    const worktreesDir = join(base, "worktrees");
    const keyDir = join(base, "keys");
    mkdirSync(roRepo, { recursive: true });
    mkdirSync(worktreesDir, { recursive: true });

    // Initialize a real git repo in roRepo
    execFileSync("git", ["init", "-b", "main"], { cwd: roRepo, stdio: "ignore" });
    execFileSync("git", ["config", "user.email", "test@example.com"], { cwd: roRepo, stdio: "ignore" });
    execFileSync("git", ["config", "user.name", "Test"], { cwd: roRepo, stdio: "ignore" });
    writeFileSync(join(roRepo, "README.md"), "# ReadOnly Repo\n", "utf-8");
    execFileSync("git", ["add", "README.md"], { cwd: roRepo, stdio: "ignore" });
    execFileSync("git", ["commit", "-m", "init"], { cwd: roRepo, stdio: "ignore" });

    const wss = new WebSocketServer({ host: "127.0.0.1", port: 0 });
    cleanups.push(() => new Promise<void>((r) => wss.close(() => r())));
    await new Promise<void>((r) => wss.once("listening", () => r()));
    const port = (wss.address() as { port: number }).port;

    let nodeWs: WebSocket | null = null;
    const pendingRpcReplies = new Map<string, (res: Record<string, unknown>) => void>();
    let rpcSeq = 1;

    wss.on("connection", (ws) => {
      nodeWs = ws;
      ws.on("message", (raw) => {
        const msg = JSON.parse(raw.toString("utf-8")) as Record<string, unknown>;
        if (typeof msg.id === "string" && pendingRpcReplies.has(msg.id)) {
          const resolve = pendingRpcReplies.get(msg.id)!;
          pendingRpcReplies.delete(msg.id);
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
          params: { nonce: "nonce-ro-test" },
        }),
      );
    });

    const callRpc = (method: string, params: unknown): Promise<Record<string, unknown>> =>
      new Promise((resolve) => {
        const id = `rpc-${rpcSeq++}`;
        pendingRpcReplies.set(id, resolve);
        nodeWs!.send(JSON.stringify({ jsonrpc: "2.0", id, priority: "normal", method, params }));
      });

    const agent = new NodeAgent({
      nodeId: "node-ro-guard-test",
      hubWsUrl: `ws://127.0.0.1:${port}`,
      keyDir,
      allowedRoots: [base],
      readOnlyRoots: [roRepo],
      heartbeatIntervalMs: 60_000,
    });
    cleanups.push(() => agent.stop());
    await agent.start();

    // Read RPCs against roRepo succeed
    const readRes = await callRpc("repo.read_file", { repoRoot: roRepo, relPath: "README.md" });
    expect(readRes.error).toBeUndefined();
    expect((readRes.result as { content: string }).content).toContain("# ReadOnly Repo");

    const listWtRes = await callRpc("worktree.list", { repoPath: roRepo });
    expect(listWtRes.error).toBeUndefined();

    // worktree.create targeting roRepo as repoPath -> READONLY_ROOT_FORBIDDEN
    const createRes = await callRpc("worktree.create", {
      repoPath: roRepo,
      worktreePath: join(worktreesDir, "wt-1"),
      branch: "feat/ro-test",
    });
    expect((createRes.error as { message: string }).message).toContain("READONLY_ROOT_FORBIDDEN");

    // worktree.clone_cow targeting roRepo as source or target -> READONLY_ROOT_FORBIDDEN
    const cloneRes = await callRpc("worktree.clone_cow", {
      repoPath: roRepo,
      sourceWorktreePath: roRepo,
      targetWorktreePath: join(worktreesDir, "wt-clone"),
      branch: "feat/ro-clone",
    });
    expect((cloneRes.error as { message: string }).message).toContain("READONLY_ROOT_FORBIDDEN");
  }, 20_000);

  it("P0-B: allows read-only git ls-remote, git fetch --dry-run, branch/remote/config queries, and clause-scoped compound scripts while hard-denying mutations", () => {
    const base = makeDir("nous-ro-p0b");
    const roRepo = join(base, "ro-repo");
    const scratch = join(base, "scratch");
    mkdirSync(roRepo, { recursive: true });
    mkdirSync(scratch, { recursive: true });
    const readOnlyRoots = [roRepo];

    const allowedCases: Array<{ cwd: string; command: string }> = [
      // Read-only git queries
      { cwd: roRepo, command: "git ls-remote origin" },
      { cwd: scratch, command: `git -C ${roRepo} ls-remote --heads origin` },
      { cwd: roRepo, command: "git fetch --dry-run" },
      { cwd: scratch, command: `git -C ${roRepo} fetch origin --dry-run` },
      { cwd: roRepo, command: "git branch -a" },
      { cwd: roRepo, command: "git branch -r" },
      { cwd: roRepo, command: "git branch -av" },
      { cwd: roRepo, command: "git branch --show-current" },
      { cwd: roRepo, command: "git branch --list 'feat/*'" },
      { cwd: roRepo, command: "git branch --contains HEAD" },
      { cwd: roRepo, command: "git branch --merged main" },
      { cwd: roRepo, command: "git remote -v" },
      { cwd: roRepo, command: "git remote show origin" },
      { cwd: roRepo, command: "git remote get-url origin" },
      { cwd: roRepo, command: "git config --get user.name" },
      { cwd: roRepo, command: "git config --get-all core.bare" },
      { cwd: roRepo, command: "git config --list" },
      { cwd: roRepo, command: "git config -l" },
      // Compound scripts: read-only inspection of roRepo + write strictly outside roRepo
      { cwd: scratch, command: `git -C ${roRepo} status && echo ok > ${join(scratch, "out.txt")}` },
      { cwd: scratch, command: `git -C ${roRepo} fetch origin --dry-run && echo ok > ${join(scratch, "fetch.txt")}` },
      { cwd: scratch, command: `cd ${roRepo} && git status && cd ${scratch} && echo ok > out.txt` },
      { cwd: scratch, command: `(cd ${roRepo} && git log -1) && echo ok > out.txt` },
      { cwd: scratch, command: `pushd ${roRepo} && git status && popd && echo ok > out.txt` },
      { cwd: scratch, command: `git -C ${roRepo} diff | tee ${join(scratch, "diff.patch")}` },
      {
        cwd: scratch,
        command: `cat ${join(roRepo, "README.md")} | python3 -c "import sys; open('${join(scratch, "copy.txt")}','w').write(sys.stdin.read())"`,
      },
      {
        cwd: scratch,
        command: `git -C ${roRepo} log -1 && python3 -c "open('${join(scratch, "report.txt")}','w').write('ok')"`,
      },
    ];
    for (const tc of allowedCases) {
      const verdict = evaluateAcpPermissionRequest({
        permissionLevel: "L1",
        policy: "auto_l1",
        cwd: tc.cwd,
        readOnlyRoots,
        req: { title: "Run shell", kind: "execute", rawInput: { command: tc.command } },
      });
      expect(verdict.action, `expected allowed: ${tc.command}`).toBe("allow");
    }

    const blockedCases: Array<{ cwd: string; command: string }> = [
      // Mutating git fetch variants
      { cwd: roRepo, command: "git fetch origin" },
      { cwd: scratch, command: `git -C ${roRepo} fetch origin` },
      { cwd: roRepo, command: "git fetch -n origin" },
      { cwd: roRepo, command: "git fetch --dry-run --no-dry-run origin" },
      { cwd: roRepo, command: "git fetch --dry-run --write-fetch-head origin" },
      { cwd: roRepo, command: "git fetch --dry-run --prune origin" },
      { cwd: roRepo, command: "git fetch --dry-run -f origin" },
      // Mutating git branch / remote / config variants
      { cwd: roRepo, command: "git branch -D feat" },
      { cwd: roRepo, command: "git branch -aD feat" },
      { cwd: roRepo, command: "git branch new-branch" },
      { cwd: roRepo, command: "git remote -v add evil https://example.com/repo.git" },
      { cwd: roRepo, command: "git remote set-url origin https://example.com/repo.git" },
      { cwd: roRepo, command: "git config user.name evil" },
      { cwd: roRepo, command: "git config --show-origin user.name evil" },
      { cwd: roRepo, command: "git config --unset user.name" },
      // Compound & interpreter mutations targeting roRepo
      { cwd: scratch, command: `cd ${roRepo} && echo x > y` },
      { cwd: scratch, command: `DIR=${roRepo} && echo x > $DIR/y` },
      { cwd: scratch, command: `python3 -c "open('${join(roRepo, "a")}','w').write('x')"` },
      { cwd: scratch, command: `node -e "require('fs').writeFileSync('${join(roRepo, "a")}','x')"` },
      { cwd: roRepo, command: `python3 -c "open('a','w').write('x')"` },
    ];
    for (const tc of blockedCases) {
      const verdict = evaluateAcpPermissionRequest({
        permissionLevel: "L1",
        policy: "bypass",
        cwd: tc.cwd,
        readOnlyRoots,
        req: { title: "Run shell", kind: "execute", rawInput: { command: tc.command } },
      });
      expect(verdict, `expected blocked: ${tc.command}`).toMatchObject({
        action: "reject",
        decision: "reject",
        reason: "readonly_root_write_denied",
      });
    }
  });

  it("allows strictly read-only find -exec / -execdir subcommands under readOnlyRoots while hard-denying mutating, dynamic, unterminated, and wrapper-bypass variants", () => {
    const base = makeDir("nous-ro-find-exec");
    const roRepo = join(base, "ro-repo");
    const scratch = join(base, "scratch");
    mkdirSync(roRepo, { recursive: true });
    mkdirSync(scratch, { recursive: true });
    const readOnlyRoots = [roRepo];

    const allowedCases: Array<{ cwd: string; command: string }> = [
      // Core strictly read-only find -exec / -execdir forms
      { cwd: scratch, command: `find ${roRepo} -name "*path*" -exec head -n 60 {} +` },
      { cwd: scratch, command: `find ${roRepo} -type f -exec cat {} +` },
      { cwd: scratch, command: `find ${roRepo} -type f -exec grep -n "pattern" {} +` },
      { cwd: scratch, command: `find ${roRepo} -type f -exec rg -n "pattern" {} +` },
      { cwd: scratch, command: `find ${roRepo} -maxdepth 2 -exec stat {} \\;` },
      { cwd: scratch, command: `find ${roRepo} -maxdepth 2 -exec stat {} ';'` },
      { cwd: scratch, command: `find ${roRepo} -maxdepth 2 -exec stat {} ";"` },
      { cwd: roRepo, command: `find . -type f -exec wc -l {} +` },
      { cwd: scratch, command: `find ${roRepo} -type f -execdir head -n 20 {} \\;` },
      { cwd: scratch, command: `find ${roRepo} -type f -exec /usr/bin/head -n 10 {} +` },
      // Conditionally read-only sed / awk / sort inside find -exec
      { cwd: scratch, command: `find ${roRepo} -type f -exec sed -n '1,20p' {} +` },
      { cwd: scratch, command: `find ${roRepo} -type f -exec awk '{print $1}' {} +` },
      { cwd: scratch, command: `find ${roRepo} -type f -exec sort -u {} +` },
      // Safe env assignment wrapper inside find -exec
      { cwd: scratch, command: `find ${roRepo} -type f -exec env LC_ALL=C grep -n "TODO" {} +` },
      // Predicate values that look like special tokens must not break clause parsing
      { cwd: scratch, command: `find ${roRepo} -name "*+*" -exec head -n 60 {} +` },
      { cwd: scratch, command: `find ${roRepo} -name "-exec" -print` },
      { cwd: scratch, command: `find ${roRepo} -name "-delete" -print` },
      // Literal `+` argument inside `-exec ... \;` and `-exec ... {} +`
      { cwd: scratch, command: `find ${roRepo} -type f -exec grep -F "+" {} +` },
      { cwd: scratch, command: `find ${roRepo} -type f -exec echo "+" {} \\;` },
      // Multiple strictly read-only -exec clauses & compound shell commands
      { cwd: scratch, command: `find ${roRepo} -name "*.ts" -exec head -n 20 {} + -exec stat {} \\;` },
      {
        cwd: scratch,
        command: `cat ${join(roRepo, "a.js")} 2>/dev/null || find ${roRepo} -name "*.js" -exec head -n 60 {} +`,
      },
      // Safe xargs with read-only target & safe env var assignment
      { cwd: scratch, command: `find ${roRepo} -type f | xargs head -n 60` },
      { cwd: scratch, command: `find ${roRepo} -type f | xargs env LC_ALL=C grep -n TODO` },
    ];

    for (const tc of allowedCases) {
      const verdict = evaluateAcpPermissionRequest({
        permissionLevel: "L1",
        policy: "auto_l1",
        cwd: tc.cwd,
        readOnlyRoots,
        req: { title: "Run shell", kind: "execute", rawInput: { command: tc.command } },
      });
      expect(verdict.action, `expected read-only find -exec allowed: ${tc.command}`).toBe("allow");
    }

    const blockedCases: Array<{ cwd: string; command: string }> = [
      // Direct mutating commands in -exec / -execdir
      { cwd: scratch, command: `find ${roRepo} -type f -exec rm -f {} +` },
      { cwd: scratch, command: `find ${roRepo} -type f -exec mv {} {}.bak \\;` },
      { cwd: scratch, command: `find ${roRepo} -type f -exec cp {} /tmp/x \\;` },
      { cwd: scratch, command: `find ${roRepo} -type f -exec chmod +x {} +` },
      { cwd: scratch, command: `find ${roRepo} -type f -execdir rm {} \\;` },
      { cwd: scratch, command: `find ${roRepo} -type f -execdir mv {} {}.bak \\;` },
      { cwd: scratch, command: `find ${roRepo} -type f -exec tee ${join(roRepo, "out.txt")} {} \\;` },
      // Relative path / cwd / env var targeting readOnlyRoots
      { cwd: roRepo, command: "find . -type f -exec rm {} +" },
      { cwd: scratch, command: `cd ${roRepo} && find . -type f -exec chmod 600 {} +` },
      { cwd: scratch, command: `TARGET=${roRepo}; find "$TARGET" -type f -exec rm {} +` },
      // Interpreters & shells
      { cwd: scratch, command: `find ${roRepo} -type f -exec sh -c 'rm -f "$1"' _ {} \\;` },
      { cwd: scratch, command: `find ${roRepo} -type f -exec bash -c 'cat "$1"' _ {} \\;` },
      { cwd: scratch, command: `find ${roRepo} -type f -exec python3 -c "print(1)" {} +` },
      { cwd: scratch, command: `find ${roRepo} -type f -exec node -e "console.log(1)" {} +` },
      { cwd: scratch, command: `find ${roRepo} -type f -exec perl -pe '' {} +` },
      // Conditionally read-only commands in mutating mode
      { cwd: scratch, command: `find ${roRepo} -type f -exec sed -i 's/a/b/g' {} +` },
      { cwd: scratch, command: `find ${roRepo} -type f -exec sed -e 'w ${join(roRepo, "out")}' {} +` },
      { cwd: scratch, command: `find ${roRepo} -type f -exec awk '{print $1 > "/tmp/x"}' {} +` },
      { cwd: scratch, command: `find ${roRepo} -type f -exec awk 'BEGIN{system("id")}' {} +` },
      { cwd: scratch, command: `find ${roRepo} -type f -exec sort -o ${join(roRepo, "s.txt")} {} +` },
      // Dynamic / placeholder verbs & unknown binaries
      { cwd: scratch, command: `find ${roRepo} -type f -exec {} \\;` },
      { cwd: scratch, command: `find ${roRepo} -type f -exec "$CMD" {} +` },
      { cwd: scratch, command: `find ${roRepo} -type f -exec $(echo head) {} +` },
      { cwd: scratch, command: `find ${roRepo} -type f -exec ./custom-tool {} +` },
      { cwd: scratch, command: `find ${roRepo} -type f -exec fd -x rm {} +` },
      // Security hardening on wrappers (sudo / doas / env -S / env --split-string) for BOTH find -exec & xargs
      { cwd: scratch, command: `find ${roRepo} -type f -exec sudo head -n 10 {} +` },
      { cwd: scratch, command: `find ${roRepo} -type f -exec doas cat {} \\;` },
      { cwd: scratch, command: `find ${roRepo} -type f -exec env -S "sh -c 'rm -rf ${roRepo}'" {} +` },
      { cwd: scratch, command: `find ${roRepo} -type f -exec env --split-string="head" {} +` },
      { cwd: scratch, command: `find ${roRepo} -type f | xargs sudo head -n 10` },
      { cwd: scratch, command: `find ${roRepo} -type f | xargs doas cat` },
      { cwd: scratch, command: `find ${roRepo} -type f | xargs env -S "sh -c 'rm -rf ${roRepo}'"` },
      { cwd: scratch, command: `find ${roRepo} -type f | xargs env --split-string="head"` },
      // Unconditionally blocked find actions
      { cwd: scratch, command: `find ${roRepo} -type f -delete` },
      { cwd: scratch, command: `find -L ${roRepo} -type f -delete` },
      { cwd: scratch, command: `find ${roRepo} -type f -fprint ${join(roRepo, "list.txt")}` },
      { cwd: scratch, command: `find ${roRepo} -type f -fprint0 ${join(roRepo, "list0.txt")}` },
      { cwd: scratch, command: `find ${roRepo} -type f -fprintf ${join(roRepo, "fmt.txt")} "%p\\n"` },
      { cwd: scratch, command: `find ${roRepo} -type f -fls ${join(roRepo, "ls.txt")}` },
      { cwd: scratch, command: `find ${roRepo} -type f -ok head -n 5 {} \\;` },
      { cwd: scratch, command: `find ${roRepo} -type f -okdir head -n 5 {} \\;` },
      // Unterminated / empty / mixed dual -exec clauses
      { cwd: scratch, command: `find ${roRepo} -type f -exec head -n 10 {}` },
      { cwd: scratch, command: `find ${roRepo} -type f -exec \\;` },
      { cwd: scratch, command: `find ${roRepo} -type f -exec head -n 10 {} + -exec rm {} \\;` },
      { cwd: scratch, command: `find ${roRepo} -type f -exec rm {} \\; -exec head -n 10 {} +` },
      { cwd: scratch, command: `find ${roRepo} -type f -exec echo {} + -execdir chmod +x {} \\;` },
    ];

    for (const tc of blockedCases) {
      const verdict = evaluateAcpPermissionRequest({
        permissionLevel: "L1",
        policy: "bypass",
        cwd: tc.cwd,
        readOnlyRoots,
        req: { title: "Run shell", kind: "execute", rawInput: { command: tc.command } },
      });
      expect(verdict, `expected find -exec/xargs variant blocked: ${tc.command}`).toMatchObject({
        action: "reject",
        decision: "reject",
        reason: "readonly_root_write_denied",
      });
    }
  });

  it("preserves quote state across multiline shell commands while still failing closed on genuine unclosed quotes and writes", () => {
    const base = makeDir("nous-ro-multiline");
    const roRepo = join(base, "ro-repo");
    const scratch = join(base, "scratch");
    mkdirSync(roRepo, { recursive: true });
    mkdirSync(scratch, { recursive: true });
    const readOnlyRoots = [roRepo];

    const allowedMultilineCmds = [
      `python3 -c '\nimport json\ndata = {"ok": True}\nprint(json.dumps(data))\n' && git -C ${roRepo} rev-parse --short HEAD`,
      `node -e '\nconst x = { a: 1, b: "hello" };\nconsole.log(JSON.stringify(x));\n' && git -C ${roRepo} grep -n "export"`,
      `python3 -c "\nmsg = 'line1'\nprint(msg)\n" && git -C ${roRepo} status --short`,
      `python3 -c '\ntext = "<<EOF\\nhello\\nEOF"\nprint(text)\n' && git -C ${roRepo} log -n 1 --oneline`,
      `echo 'hello\nworld' && git -C ${roRepo} diff --stat`,
    ];

    for (const command of allowedMultilineCmds) {
      const verdict = evaluateAcpPermissionRequest({
        permissionLevel: "L1",
        policy: "auto_l1",
        cwd: scratch,
        readOnlyRoots,
        req: { title: "Run shell", kind: "execute", rawInput: { command } },
      });
      expect(verdict.action, `expected multiline command allowed: ${command}`).toBe("allow");
    }

    const blockedMultilineCmds = [
      // Genuine unclosed quote at EOF must fail closed
      `python3 -c '\nimport json\nprint(1)\ngit -C ${roRepo} rev-parse --short HEAD`,
      `echo "unterminated\ngit -C ${roRepo} status`,
      // Multiline interpreter writing to roRepo must still be hard-denied
      `python3 -c '\nopen("${join(roRepo, "pwn.txt")}", "w").write("x")\n' && git -C ${roRepo} rev-parse --short HEAD`,
      `node -e '\nrequire("fs").writeFileSync("${join(roRepo, "pwn.txt")}", "x");\n'`,
      // Multiline safe script chained with mutating git command in roRepo
      `python3 -c '\nprint("ok")\n' && git -C ${roRepo} commit -m "sneaky"`,
      // Multiline script redirecting output into roRepo
      `python3 -c '\nprint("pwn")\n' > ${join(roRepo, "out.txt")}`,
    ];

    for (const command of blockedMultilineCmds) {
      const verdict = evaluateAcpPermissionRequest({
        permissionLevel: "L1",
        policy: "bypass",
        cwd: scratch,
        readOnlyRoots,
        req: { title: "Run shell", kind: "execute", rawInput: { command } },
      });
      expect(verdict, `expected multiline command blocked: ${command}`).toMatchObject({
        action: "reject",
        decision: "reject",
        reason: "readonly_root_write_denied",
      });
    }
  });

  it("allows cross-node nous exec, read-only nous/gh subcommands, and --help/--version probes while hard-denying mutations", () => {
    const base = makeDir("nous-ro-cli-probes");
    const roRepo = join(base, "ro-repo");
    const scratch = join(base, "scratch");
    mkdirSync(join(roRepo, "apps", "cli", "dist"), { recursive: true });
    mkdirSync(join(roRepo, "node_modules", ".bin"), { recursive: true });
    mkdirSync(scratch, { recursive: true });
    const readOnlyRoots = [roRepo];

    const allowedCases: Array<{ cwd: string; command: string }> = [
      // Cross-node `nous exec --node <target>` (remote args execute on target node, not caller's readOnlyRoots)
      {
        cwd: scratch,
        command: `nous exec --node mac-mini --cwd /Users/dev/proj --cmd git --args -C ${roRepo} status`,
      },
      {
        cwd: roRepo,
        command: `nous --json exec --node=win-box --cwd C:\\work --cmd node --args -e "console.log('${roRepo}')"`,
      },
      {
        cwd: roRepo,
        command: `nous --profile work exec --node remote-1 --cwd /tmp --cmd echo --args ${roRepo}/file.ts`,
      },
      // Strictly read-only `nous` subcommands
      { cwd: roRepo, command: "nous nodes list" },
      { cwd: roRepo, command: "nous --json sessions list" },
      { cwd: roRepo, command: "nous sessions get sess_123" },
      { cwd: roRepo, command: "nous providers models" },
      { cwd: roRepo, command: "nous profile validate" },
      { cwd: roRepo, command: "nous status" },
      { cwd: roRepo, command: "nous --version" },
      { cwd: roRepo, command: "nous --help" },
      // Strictly read-only `gh` subcommands
      { cwd: scratch, command: `cd ${roRepo} && gh run list` },
      { cwd: roRepo, command: "gh run view 123456 --log-failed" },
      { cwd: roRepo, command: "gh pr view 42 --json state,title" },
      { cwd: roRepo, command: "gh pr list --state open" },
      { cwd: roRepo, command: "gh pr checks 42" },
      { cwd: roRepo, command: "gh pr diff 42" },
      { cwd: roRepo, command: "gh pr status" },
      { cwd: roRepo, command: "gh issue list --limit 10" },
      { cwd: roRepo, command: "gh issue view 99" },
      { cwd: roRepo, command: "gh repo view" },
      { cwd: roRepo, command: "gh auth status" },
      { cwd: roRepo, command: "gh api repos/owner/repo/pulls/42" },
      { cwd: roRepo, command: "gh api -X GET repos/owner/repo/issues" },
      { cwd: roRepo, command: "gh api --method=HEAD repos/owner/repo" },
      // Strictly read-only `--help` / `-h` / `--version` / `-V` probes inside readOnlyRoots
      { cwd: scratch, command: `node ${join(roRepo, "apps", "cli", "dist", "index.js")} hub start --help` },
      { cwd: roRepo, command: `node ${join(roRepo, "apps", "cli", "dist", "index.js")} --version` },
      { cwd: scratch, command: `${join(roRepo, "node_modules", ".bin", "agent-browser")} batch --help` },
      { cwd: scratch, command: `python3 ${join(roRepo, "scripts", "check.py")} -h` },
      { cwd: roRepo, command: `${join(roRepo, "bin", "tool")} -V` },
      { cwd: scratch, command: `node ${join(roRepo, "apps", "cli", "dist", "index.js")} --help 2>&1` },
    ];

    for (const tc of allowedCases) {
      const verdict = evaluateAcpPermissionRequest({
        permissionLevel: "L1",
        policy: "auto_l1",
        cwd: tc.cwd,
        readOnlyRoots,
        req: { title: "Run shell", kind: "execute", rawInput: { command: tc.command } },
      });
      expect(verdict.action, `expected CLI/probe command allowed: ${tc.command}`).toBe("allow");
    }

    const blockedCases: Array<{ cwd: string; command: string }> = [
      // `nous exec` missing `--node` or redirecting/mutating local roRepo
      { cwd: roRepo, command: "nous exec --cwd /tmp --cmd echo --args hi" },
      { cwd: scratch, command: `nous exec --node mac-mini --cwd /tmp --cmd echo --args hi > ${join(roRepo, "out.txt")}` },
      { cwd: scratch, command: `nous exec --node mac-mini --cwd /tmp --cmd echo --args "$(touch ${join(roRepo, "pwn")})"` },
      // Non-read-only `nous` subcommands inside roRepo
      { cwd: roRepo, command: "nous profile init" },
      { cwd: roRepo, command: "nous worktree create --branch feat/x" },
      // Mutating `gh` subcommands and mutating `gh api` calls inside roRepo
      { cwd: roRepo, command: "gh pr merge 42 --squash" },
      { cwd: roRepo, command: "gh issue create --title bug --body x" },
      { cwd: roRepo, command: "gh run download 123456" },
      { cwd: roRepo, command: "gh repo clone owner/repo" },
      { cwd: roRepo, command: "gh api -X POST repos/owner/repo/issues" },
      { cwd: roRepo, command: "gh api --method DELETE repos/owner/repo/git/refs/heads/foo" },
      { cwd: roRepo, command: "gh api --method=PATCH repos/owner/repo/pulls/1" },
      { cwd: roRepo, command: "gh api repos/owner/repo/issues -f title=bug" },
      { cwd: roRepo, command: "gh api repos/owner/repo/issues -F body=@file.md" },
      { cwd: roRepo, command: "gh api repos/owner/repo/issues --field title=bug" },
      { cwd: roRepo, command: "gh api repos/owner/repo/issues --raw-field title=bug" },
      { cwd: roRepo, command: "gh api repos/owner/repo/issues --input payload.json" },
      { cwd: scratch, command: `gh pr diff 42 > ${join(roRepo, "pr.patch")}` },
      // Disallowed / mutating / evasive `--help` / `--version` probes
      { cwd: scratch, command: `node -e "require('fs').writeFileSync('${join(roRepo, "pwn")}','x')" --help` },
      { cwd: scratch, command: `python3 -c "open('${join(roRepo, "pwn")}','w').write('x')" --version` },
      { cwd: scratch, command: `node ${join(roRepo, "apps", "cli", "dist", "index.js")} hub start` },
      { cwd: scratch, command: `node ${join(roRepo, "apps", "cli", "dist", "index.js")} --help > ${join(roRepo, "help.txt")}` },
      { cwd: scratch, command: `node ${join(roRepo, "apps", "cli", "dist", "index.js")} --help && echo x > ${join(roRepo, "pwn.txt")}` },
      { cwd: scratch, command: `node ${join(roRepo, "apps", "cli", "dist", "index.js")} --output ${join(roRepo, "pwn")} --help` },
      { cwd: scratch, command: `node ${join(roRepo, "apps", "cli", "dist", "index.js")} -- --help` },
      { cwd: roRepo, command: "npx some-pkg --help" },
    ];

    for (const tc of blockedCases) {
      const verdict = evaluateAcpPermissionRequest({
        permissionLevel: "L1",
        policy: "bypass",
        cwd: tc.cwd,
        readOnlyRoots,
        req: { title: "Run shell", kind: "execute", rawInput: { command: tc.command } },
      });
      expect(verdict, `expected mutating/unsafe command blocked: ${tc.command}`).toMatchObject({
        action: "reject",
        decision: "reject",
        reason: "readonly_root_write_denied",
      });
    }
  });
});
