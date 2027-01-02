import { existsSync, mkdirSync, readFileSync, realpathSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { HubServer } from "@nous/hub";
import { resolveAuthorizedSymlinkRoots } from "./allowed-roots.js";
import {
  FilePreviewError,
  MAX_FILE_CHUNK_BYTES,
  MAX_MEDIA_STREAM_BYTES,
  MAX_RAW_PREVIEW_BYTES,
  openFileExternally,
  readFileChunk,
  readFilePreview,
} from "./file-preview.js";
import { NodeAgent } from "./node-agent.js";

describe("@nous/node-agent Wave B1: file-preview & open_external security and kind detection", () => {
  const dirsToClean: string[] = [];
  const asyncCleanups: Array<() => Promise<void> | void> = [];

  afterEach(async () => {
    for (const fn of asyncCleanups.splice(0).reverse()) {
      try {
        await fn();
      } catch {
        // ignore teardown errors
      }
    }
    for (const d of dirsToClean.splice(0).reverse()) {
      try {
        rmSync(d, { recursive: true, force: true });
      } catch {
        // ignore cleanup errors
      }
    }
  });

  function makeDir(label: string): string {
    const dir = join(
      tmpdir(),
      `nous-file-preview-${label}-${Date.now()}-${Math.random().toString(36).slice(2, 7)}`,
    );
    mkdirSync(dir, { recursive: true });
    dirsToClean.push(dir);
    return realpathSync(dir);
  }

  it("enforces allowedRoots strictly and blocks traversal, sibling-prefix, symlink escape, and sensitive files", () => {
    const base = makeDir("roots");
    const allowed = join(base, "allowed");
    const siblingEvil = join(base, "allowed-evil");
    const outside = join(base, "outside");
    mkdirSync(allowed, { recursive: true });
    mkdirSync(siblingEvil, { recursive: true });
    mkdirSync(outside, { recursive: true });

    const okFile = join(allowed, "notes.md");
    const evilSiblingFile = join(siblingEvil, "leak.txt");
    const outsideSecret = join(outside, "secret.txt");
    const envSecret = join(allowed, ".env");
    const envExample = join(allowed, ".env.example");
    const gitDir = join(allowed, ".git");
    mkdirSync(gitDir, { recursive: true });
    const gitConfig = join(gitDir, "config");

    writeFileSync(okFile, "# Hello\nWorld\n", "utf-8");
    writeFileSync(evilSiblingFile, "sibling-secret", "utf-8");
    writeFileSync(outsideSecret, "outside-secret", "utf-8");
    writeFileSync(envSecret, "API_KEY=super-secret", "utf-8");
    writeFileSync(envExample, "API_KEY=replace-me\n", "utf-8");
    writeFileSync(gitConfig, "[core]\n\trepositoryformatversion = 0\n", "utf-8");

    const escapeLink = join(allowed, "escape-link.txt");
    symlinkSync(outsideSecret, escapeLink);

    // Allowed file succeeds
    const res = readFilePreview({ path: okFile }, { allowedRoots: [allowed] });
    expect(res.kind).toBe("markdown");
    expect(res.path).toBe(realpathSync(okFile));
    expect(res.content).toBe("# Hello\nWorld\n");
    expect(res.lineCount).toBe(3);

    // .env.example is explicitly allowed
    const exampleRes = readFilePreview({ path: envExample }, { allowedRoots: [allowed] });
    expect(exampleRes.kind).toBe("text");
    expect(exampleRes.content).toContain("replace-me");

    // Outside path rejected with PATH_OUTSIDE_ALLOWED_ROOTS
    expect(() => readFilePreview({ path: outsideSecret }, { allowedRoots: [allowed] })).toThrow(
      FilePreviewError,
    );
    expect(() => readFilePreview({ path: outsideSecret }, { allowedRoots: [allowed] })).toThrow(
      /PATH_OUTSIDE_ALLOWED_ROOTS/,
    );

    // Sibling prefix bypass (/allowed-evil vs /allowed) rejected
    expect(() => readFilePreview({ path: evilSiblingFile }, { allowedRoots: [allowed] })).toThrow(
      /PATH_OUTSIDE_ALLOWED_ROOTS/,
    );

    // Traversal escaping allowed root rejected
    expect(() =>
      readFilePreview(
        { path: "../outside/secret.txt", cwd: allowed },
        { allowedRoots: [allowed] },
      ),
    ).toThrow(/PATH_OUTSIDE_ALLOWED_ROOTS/);

    // Symlink escape inside allowedRoots pointing outside is strictly blocked
    expect(() => readFilePreview({ path: escapeLink }, { allowedRoots: [allowed] })).toThrow(
      /PATH_OUTSIDE_ALLOWED_ROOTS/,
    );

    // Sensitive files (.env, .git/config) blocked with SENSITIVE_FILE_BLOCKED
    expect(() => readFilePreview({ path: envSecret }, { allowedRoots: [allowed] })).toThrow(
      /SENSITIVE_FILE_BLOCKED/,
    );
    expect(() => readFilePreview({ path: gitConfig }, { allowedRoots: [allowed] })).toThrow(
      /SENSITIVE_FILE_BLOCKED/,
    );

    // Missing file returns FILE_NOT_FOUND
    expect(() =>
      readFilePreview({ path: join(allowed, "missing.md") }, { allowedRoots: [allowed] }),
    ).toThrow(/FILE_NOT_FOUND/);

    // Directory target returns NOT_A_FILE
    expect(() => readFilePreview({ path: allowed }, { allowedRoots: [allowed] })).toThrow(
      /NOT_A_FILE/,
    );
  });

  it("detects markdown, text, images (including SVG), PDF, and binary files accurately and enforces size caps", () => {
    const root = makeDir("kinds");

    const mdFile = join(root, "guide.md");
    const tsFile = join(root, "app.ts");
    const pngFile = join(root, "shot.png");
    const svgFile = join(root, "diagram.svg");
    const pdfFile = join(root, "spec.pdf");
    const binFile = join(root, "archive.dat");
    const largeTextFile = join(root, "big.log");
    const largeImgFile = join(root, "huge.png");

    const pngBytes = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 0x00, 0x00]);
    const svgText = '<svg xmlns="http://www.w3.org/2000/svg"><circle cx="5" cy="5" r="4"/></svg>';
    const pdfBytes = Buffer.from("%PDF-1.7\n1 0 obj\n<<>>\nendobj\n%%EOF\n", "ascii");
    const binBytes = Buffer.from([0x7f, 0x45, 0x4c, 0x46, 0x00, 0x02, 0x01, 0x01]);

    writeFileSync(mdFile, "## Title\nBody", "utf-8");
    writeFileSync(tsFile, "export const answer = 42;\n", "utf-8");
    writeFileSync(pngFile, pngBytes);
    writeFileSync(svgFile, svgText, "utf-8");
    writeFileSync(pdfFile, pdfBytes);
    writeFileSync(binFile, binBytes);
    writeFileSync(largeTextFile, "你好世界\n".repeat(40), "utf-8");
    writeFileSync(largeImgFile, Buffer.alloc(2048, 0x41));

    const md = readFilePreview({ path: mdFile }, { allowedRoots: [root] });
    expect(md).toMatchObject({
      kind: "markdown",
      mimeType: "text/markdown; charset=utf-8",
      language: "markdown",
      truncated: false,
      tooLarge: false,
      content: "## Title\nBody",
    });

    // Relative path with cwd works
    const ts = readFilePreview({ path: "app.ts", cwd: root }, { allowedRoots: [root] });
    expect(ts).toMatchObject({
      kind: "text",
      language: "typescript",
      content: "export const answer = 42;\n",
    });

    // PNG preview metadata + raw payload
    const pngMeta = readFilePreview({ path: pngFile }, { allowedRoots: [root] });
    expect(pngMeta.kind).toBe("image");
    expect(pngMeta.mimeType).toBe("image/png");
    expect(pngMeta.content).toBeUndefined();
    expect(pngMeta.tooLarge).toBe(false);

    const pngRaw = readFilePreview({ path: pngFile, mode: "raw" }, { allowedRoots: [root] });
    expect(Buffer.from(pngRaw.rawBase64 ?? "", "base64").equals(pngBytes)).toBe(true);

    // SVG classified as image (never inline text script)
    const svgMeta = readFilePreview({ path: svgFile }, { allowedRoots: [root] });
    expect(svgMeta.kind).toBe("image");
    expect(svgMeta.mimeType).toBe("image/svg+xml");

    // PDF detected & raw streamed
    const pdfMeta = readFilePreview({ path: pdfFile }, { allowedRoots: [root] });
    expect(pdfMeta.kind).toBe("pdf");
    expect(pdfMeta.mimeType).toBe("application/pdf");
    const pdfRaw = readFilePreview({ path: pdfFile, mode: "raw" }, { allowedRoots: [root] });
    expect(Buffer.from(pdfRaw.rawBase64 ?? "", "base64").equals(pdfBytes)).toBe(true);

    // Arbitrary binary detected via NUL probe
    const binMeta = readFilePreview({ path: binFile }, { allowedRoots: [root] });
    expect(binMeta.kind).toBe("binary");
    expect(binMeta.content).toBeUndefined();

    // Text size cap truncates cleanly on UTF-8 boundary
    const truncText = readFilePreview(
      { path: largeTextFile, maxTextBytes: 20 },
      { allowedRoots: [root] },
    );
    expect(truncText.truncated).toBe(true);
    expect(Buffer.byteLength(truncText.content ?? "", "utf-8")).toBeLessThanOrEqual(20);
    expect(truncText.content).not.toContain("\ufffd");

    // Raw/Image size cap marks tooLarge in preview and throws FILE_TOO_LARGE in raw mode
    const hugePreview = readFilePreview(
      { path: largeImgFile, maxRawBytes: 512 },
      { allowedRoots: [root] },
    );
    expect(hugePreview.kind).toBe("image");
    expect(hugePreview.tooLarge).toBe(true);

    expect(() =>
      readFilePreview({ path: largeImgFile, mode: "raw", maxRawBytes: 512 }, { allowedRoots: [root] }),
    ).toThrow(/FILE_TOO_LARGE/);
  });

  it("controls fs.open_external safely within allowedRoots across macOS, Linux (GUI & headless), and Windows", async () => {
    const base = makeDir("open-ext");
    const allowed = join(base, "allowed");
    const outside = join(base, "outside");
    mkdirSync(allowed, { recursive: true });
    mkdirSync(outside, { recursive: true });

    const docPath = join(allowed, "index.ts");
    const outsidePath = join(outside, "nope.ts");
    writeFileSync(docPath, "console.log('ok');\n", "utf-8");
    writeFileSync(outsidePath, "secret", "utf-8");

    const spawned: Array<{ command: string; args: string[] }> = [];
    const mockSpawn = async (command: string, args: string[]) => {
      spawned.push({ command, args });
    };

    // Outside allowedRoots is strictly rejected before spawning
    await expect(
      openFileExternally(
        { path: outsidePath, app: "vscode" },
        { allowedRoots: [allowed], platform: "darwin", spawnDetached: mockSpawn },
      ),
    ).rejects.toThrow(/PATH_OUTSIDE_ALLOWED_ROOTS/);
    expect(spawned).toHaveLength(0);

    // Headless Linux returns structured HEADLESS_NODE fallback without throwing
    const headlessRes = await openFileExternally(
      { path: docPath, app: "vscode", line: 12 },
      {
        allowedRoots: [allowed],
        platform: "linux",
        env: {},
        findExecutable: () => "/usr/bin/code",
        spawnDetached: mockSpawn,
      },
    );
    expect(headlessRes.opened).toBe(false);
    expect(headlessRes.reason).toBe("HEADLESS_NODE");
    expect(spawned).toHaveLength(0);

    // Linux with virtual Xvfb display (via NOUS_CUA_XVFB=1) refuses to spawn hidden Electron apps
    const xvfbEnvRes = await openFileExternally(
      { path: docPath, app: "vscode", line: 12 },
      {
        allowedRoots: [allowed],
        platform: "linux",
        env: { DISPLAY: ":99", NOUS_CUA_XVFB: "1" },
        findExecutable: () => "/usr/bin/code",
        spawnDetached: mockSpawn,
      },
    );
    expect(xvfbEnvRes.ok).toBe(false);
    expect(xvfbEnvRes.opened).toBe(false);
    expect(xvfbEnvRes.reason).toBe("HEADLESS_NODE");
    expect(spawned).toHaveLength(0);

    // Linux with Xvfb detected via injectable display probe also returns HEADLESS_NODE
    const xvfbProbeRes = await openFileExternally(
      { path: docPath, app: "default" },
      {
        allowedRoots: [allowed],
        platform: "linux",
        env: { DISPLAY: ":99" },
        isVirtualXvfbDisplay: (disp) => disp === ":99",
        findExecutable: () => "/usr/bin/xdg-open",
        spawnDetached: mockSpawn,
      },
    );
    expect(xvfbProbeRes.ok).toBe(false);
    expect(xvfbProbeRes.opened).toBe(false);
    expect(xvfbProbeRes.reason).toBe("HEADLESS_NODE");
    expect(spawned).toHaveLength(0);

    // Real Linux desktop display (not Xvfb) still launches normally
    const linuxGuiRes = await openFileExternally(
      { path: docPath, app: "default" },
      {
        allowedRoots: [allowed],
        platform: "linux",
        env: { DISPLAY: ":0" },
        isVirtualXvfbDisplay: () => false,
        findExecutable: (name) => (name === "xdg-open" ? "/usr/bin/xdg-open" : null),
        spawnDetached: mockSpawn,
      },
    );
    expect(linuxGuiRes.opened).toBe(true);
    expect(spawned).toHaveLength(1);
    expect(spawned[0]).toEqual({
      command: "/usr/bin/xdg-open",
      args: [realpathSync(docPath)],
    });
    spawned.length = 0;

    // macOS VS Code --goto line
    const macVscode = await openFileExternally(
      { path: docPath, app: "vscode", line: 24 },
      {
        allowedRoots: [allowed],
        platform: "darwin",
        findExecutable: (name) => (name === "code" ? "/usr/local/bin/code" : null),
        spawnDetached: mockSpawn,
      },
    );
    expect(macVscode.opened).toBe(true);
    expect(spawned[0]).toEqual({
      command: "/usr/local/bin/code",
      args: ["--goto", `${realpathSync(docPath)}:24`],
    });

    // Windows default app uses rundll32 FileProtocolHandler (zero shell interpolation)
    const winDefault = await openFileExternally(
      { path: docPath, app: "default" },
      {
        allowedRoots: [allowed],
        platform: "win32",
        spawnDetached: mockSpawn,
      },
    );
    expect(winDefault.opened).toBe(true);
    expect(spawned[1]).toEqual({
      command: "rundll32.exe",
      args: ["url.dll,FileProtocolHandler", realpathSync(docPath)],
    });
  });

  it("wires live HubServer <-> NodeAgent fs.read_preview end-to-end with realpathSync symlink blocking and raw security headers", async () => {
    const base = makeDir("live-e2e");
    const allowed = join(base, "allowed");
    const outside = join(base, "outside");
    const keyDir = join(base, "keys");
    mkdirSync(allowed, { recursive: true });
    mkdirSync(outside, { recursive: true });

    const mdFile = join(allowed, "design.md");
    const svgFile = join(allowed, "diagram.svg");
    const envFile = join(allowed, ".env");
    const outsideSecret = join(outside, "secret.txt");
    const symlinkEscape = join(allowed, "bad-link.md");

    writeFileSync(mdFile, "# Architecture\nLine 2\n", "utf-8");
    writeFileSync(svgFile, '<svg xmlns="http://www.w3.org/2000/svg"><rect width="10" height="10"/></svg>', "utf-8");
    writeFileSync(envFile, "SECRET=123\n", "utf-8");
    writeFileSync(outsideSecret, "do-not-read", "utf-8");
    symlinkSync(outsideSecret, symlinkEscape);

    const apiToken = "live-b1-e2e-token";
    const hub = new HubServer({
      host: "127.0.0.1",
      port: 0,
      dbPath: join(base, "hub.sqlite"),
      artifactDir: join(base, "artifacts"),
      knowledgeDir: join(base, "knowledge"),
      apiToken,
      allowAutoEnroll: true,
      requireNodeEnrollToken: false,
      outboxPollMs: 50,
      cronTickMs: 60_000,
      nodePingIntervalMs: 0,
      uiPingIntervalMs: 0,
      artifactPruneIntervalMs: 0,
      browserLeaseSweepIntervalMs: 0,
      lifecycleResumeDelayMs: 0,
    });
    const hubInfo = await hub.start();
    asyncCleanups.push(() => hub.stop());

    const node = new NodeAgent({
      nodeId: "node-b1-live",
      hubWsUrl: hubInfo.wsNodeUrl,
      keyDir,
      allowedRoots: [allowed],
      herdrStatusWatcherOptions: { enabled: false },
      pingIntervalMs: 0,
      heartbeatIntervalMs: 60_000,
    });
    await node.start(10_000);
    asyncCleanups.push(() => node.stop());

    const authHeaders = { authorization: `Bearer ${apiToken}` };

    // Live Markdown preview through real NodeAgent RPC
    const mdRes = await fetch(
      `${hubInfo.baseUrl}/api/v1/nodes/node-b1-live/files/preview?path=${encodeURIComponent(mdFile)}`,
      { headers: authHeaders },
    );
    expect(mdRes.status).toBe(200);
    expect(await mdRes.json()).toMatchObject({
      kind: "markdown",
      path: realpathSync(mdFile),
      content: "# Architecture\nLine 2\n",
    });

    // Live raw SVG forced to attachment download (application/octet-stream) + nosniff + sandbox CSP
    const svgRes = await fetch(
      `${hubInfo.baseUrl}/api/v1/nodes/node-b1-live/files/raw?path=${encodeURIComponent(svgFile)}`,
      { headers: authHeaders },
    );
    expect(svgRes.status).toBe(200);
    expect(svgRes.headers.get("content-type")).toBe("application/octet-stream");
    expect(svgRes.headers.get("content-disposition")).toBe('attachment; filename="diagram.svg"');
    expect(svgRes.headers.get("x-content-type-options")).toBe("nosniff");
    expect(svgRes.headers.get("content-security-policy")).toBe("default-src 'none'; sandbox");

    // Real symlink inside allowedRoots escaping outside -> 403 PATH_OUTSIDE_ALLOWED_ROOTS
    const escapeRes = await fetch(
      `${hubInfo.baseUrl}/api/v1/nodes/node-b1-live/files/preview?path=${encodeURIComponent(symlinkEscape)}`,
      { headers: authHeaders },
    );
    expect(escapeRes.status).toBe(403);
    expect(((await escapeRes.json()) as { error: string }).error).toBe(
      "PATH_OUTSIDE_ALLOWED_ROOTS",
    );

    // Real .env file inside allowedRoots -> 403 SENSITIVE_FILE_BLOCKED
    const envRes = await fetch(
      `${hubInfo.baseUrl}/api/v1/nodes/node-b1-live/files/preview?path=${encodeURIComponent(envFile)}`,
      { headers: authHeaders },
    );
    expect(envRes.status).toBe(403);
    expect(((await envRes.json()) as { error: string }).error).toBe("SENSITIVE_FILE_BLOCKED");
  });

  it("allows non-secret documents inside .nous* profiles and normal repo history/.env.development while strictly blocking .nous* secrets/creds/DBs", () => {
    const fakeHome = makeDir("nous-granular");
    const profileDir = join(fakeHome, ".nous-profiles", "work");
    const repoDir = join(fakeHome, "repo");

    const allowedFiles = [
      join(profileDir, "knowledge", "global", "INVARIANTS.md"),
      join(profileDir, "memory", "2026-12-30.md"),
      join(profileDir, "skills", "demo", "SKILL.md"),
      join(profileDir, "bots", "main", "SOUL.md"),
      join(profileDir, "artifacts", "report.md"),
      join(profileDir, "logs", "run.log"),
      join(profileDir, ".env.example"),
      join(repoDir, "history"),
      join(repoDir, "local state"),
      join(repoDir, "web data"),
      join(repoDir, ".env.development"),
      join(repoDir, ".env.test"),
      join(repoDir, ".env.schema"),
    ];

    for (const f of allowedFiles) {
      mkdirSync(join(f, ".."), { recursive: true });
      writeFileSync(f, `content for ${f}\n`, "utf-8");
    }

    const blockedFiles = [
      join(profileDir, "secrets", "credentials.env"),
      join(profileDir, "keys", "signing.key"),
      join(profileDir, "profile.json"),
      join(profileDir, "providers", "codex", "auth.json"),
      join(profileDir, "providers", "gemini", "oauth_creds.json"),
      join(profileDir, "providers", "claude", ".credentials.json"),
      join(profileDir, "token.json"),
      join(profileDir, "tokens.json"),
      join(profileDir, "browser-profiles", "default", "Cookies"),
      join(profileDir, "data", "hub.sqlite"),
      join(profileDir, "data", "hub.sqlite-wal"),
      join(profileDir, "data", "state.db"),
      join(fakeHome, ".nous-profiles", "client.env"),
      join(fakeHome, ".nous-profiles", "oss-client.env"),
      join(profileDir, "hub.env"),
      join(fakeHome, ".ssh", "id_rsa"),
      join(fakeHome, ".claude", ".credentials.json"),
      join(fakeHome, ".codex", "auth.json"),
      join(fakeHome, ".npmrc"),
      join(fakeHome, ".netrc"),
      join(fakeHome, ".pypirc"),
      join(repoDir, ".env"),
      join(repoDir, ".env.local"),
      join(repoDir, ".env.development.local"),
      join(repoDir, ".env.production"),
      join(repoDir, ".env.secret"),
    ];

    for (const f of blockedFiles) {
      mkdirSync(join(f, ".."), { recursive: true });
      writeFileSync(f, "SENSITIVE_DATA\n", "utf-8");
    }

    const runtimeOpts = {
      allowedRoots: [fakeHome],
      homeDir: fakeHome,
      browserProfilesDir: join(profileDir, "browser-profiles"),
    };

    for (const f of allowedFiles) {
      const preview = readFilePreview({ path: f }, runtimeOpts);
      expect(preview.content, `expected readable preview for ${f}`).toContain("content for");
    }

    for (const f of blockedFiles) {
      expect(() => readFilePreview({ path: f }, runtimeOpts), `expected SENSITIVE_FILE_BLOCKED for ${f}`).toThrow(
        /SENSITIVE_FILE_BLOCKED/,
      );
    }
  });

  it("computes authorized symlink roots cleanly and wires repo.list_files / repo.read_file symlinks within allowedRoots", async () => {
    // Unit-check resolveAuthorizedSymlinkRoots across POSIX & Windows paths
    expect(resolveAuthorizedSymlinkRoots(["/workspace"], undefined, { platform: "linux", exists: () => false })).toEqual([
      "/workspace",
    ]);
    expect(resolveAuthorizedSymlinkRoots([], undefined, { platform: "linux", exists: () => false })).toBeUndefined();
    expect(
      resolveAuthorizedSymlinkRoots(["/workspace"], [], { platform: "linux", exists: () => false }),
    ).toBeUndefined();
    expect(
      resolveAuthorizedSymlinkRoots(["/workspace"], ["/workspace/project-a"], {
        platform: "linux",
        exists: () => false,
      }),
    ).toEqual(["/workspace/project-a"]);
    expect(
      resolveAuthorizedSymlinkRoots(["/workspace/project-a"], ["/workspace"], {
        platform: "linux",
        exists: () => false,
      }),
    ).toEqual(["/workspace/project-a"]);
    expect(
      resolveAuthorizedSymlinkRoots(["D:\\Work"], ["d:\\work\\repo-a"], {
        platform: "win32",
        exists: () => false,
      }),
    ).toEqual(["d:\\work\\repo-a"]);

    // Live HubServer <-> NodeAgent test for repo.list_files & repo.read_file symlink support
    const base = makeDir("repo-symlink-e2e");
    const allowed = join(base, "allowed");
    const repoDir = join(allowed, "repo");
    const sharedDir = join(allowed, "shared");
    const outsideDir = join(base, "outside");
    const keyDir = join(base, "keys");
    mkdirSync(repoDir, { recursive: true });
    mkdirSync(sharedDir, { recursive: true });
    mkdirSync(outsideDir, { recursive: true });

    writeFileSync(join(repoDir, "README.md"), "# Repo\n", "utf-8");
    writeFileSync(join(sharedDir, "spec.md"), "# Shared Spec\n", "utf-8");
    writeFileSync(join(outsideDir, "secret.txt"), "OUTSIDE\n", "utf-8");

    const dirLinkType = process.platform === "win32" ? "junction" : "dir";
    symlinkSync(sharedDir, join(repoDir, "shared-link"), dirLinkType);
    symlinkSync(outsideDir, join(repoDir, "escape-link"), dirLinkType);

    const apiToken = "live-repo-symlink-token";
    const hub = new HubServer({
      host: "127.0.0.1",
      port: 0,
      dbPath: join(base, "hub.sqlite"),
      artifactDir: join(base, "artifacts"),
      knowledgeDir: join(base, "knowledge"),
      apiToken,
      allowAutoEnroll: true,
      requireNodeEnrollToken: false,
      outboxPollMs: 50,
      cronTickMs: 60_000,
      nodePingIntervalMs: 0,
      uiPingIntervalMs: 0,
      artifactPruneIntervalMs: 0,
      browserLeaseSweepIntervalMs: 0,
      lifecycleResumeDelayMs: 0,
    });
    const hubInfo = await hub.start();
    asyncCleanups.push(() => hub.stop());

    const node = new NodeAgent({
      nodeId: "node-repo-symlink",
      hubWsUrl: hubInfo.wsNodeUrl,
      keyDir,
      allowedRoots: [allowed],
      herdrStatusWatcherOptions: { enabled: false },
      pingIntervalMs: 0,
      heartbeatIntervalMs: 60_000,
    });
    await node.start(10_000);
    asyncCleanups.push(() => node.stop());

    const authHeaders = { authorization: `Bearer ${apiToken}` };

    const listRes = await fetch(
      `${hubInfo.baseUrl}/api/v1/nodes/node-repo-symlink/files/tree?cwd=${encodeURIComponent(repoDir)}`,
      { headers: authHeaders },
    );
    expect(listRes.status).toBe(200);
    const listing = (await listRes.json()) as { entries: Array<{ name: string; kind: string }> };
    const names = listing.entries.map((e) => e.name);
    expect(names).toContain("README.md");
    expect(names).toContain("shared-link");
    expect(names).not.toContain("escape-link");

    const readSharedRes = await fetch(
      `${hubInfo.baseUrl}/api/v1/nodes/node-repo-symlink/files/content?cwd=${encodeURIComponent(repoDir)}&path=${encodeURIComponent("shared-link/spec.md")}`,
      { headers: authHeaders },
    );
    expect(readSharedRes.status).toBe(200);
    expect(await readSharedRes.json()).toMatchObject({
      path: "shared-link/spec.md",
      content: "# Shared Spec\n",
    });

    const readEscapeRes = await fetch(
      `${hubInfo.baseUrl}/api/v1/nodes/node-repo-symlink/files/content?cwd=${encodeURIComponent(repoDir)}&path=${encodeURIComponent("escape-link/secret.txt")}`,
      { headers: authHeaders },
    );
    expect(readEscapeRes.status).toBe(400);
  });

  it("strips Hub, IM, Git, and LLM secrets from defaultSpawnDetached child env in openFileExternally", async () => {
    const base = makeDir("spawn-env-isolation");
    const outFile = join(base, "child-env.json");
    const tmpOutFile = join(base, "child-env.json.tmp");
    const probeScript = join(base, "dump-env.mjs");
    writeFileSync(
      probeScript,
      [
        'import { renameSync, writeFileSync } from "node:fs";',
        `writeFileSync(${JSON.stringify(tmpOutFile)}, JSON.stringify(process.env), "utf-8");`,
        `renameSync(${JSON.stringify(tmpOutFile)}, ${JSON.stringify(outFile)});`,
      ].join("\n"),
      "utf-8",
    );

    const injectedVars: Record<string, string> = {
      FEISHU_APP_SECRET: "synthetic-feishu-secret-val",
      TELEGRAM_BOT_TOKEN: "synthetic-telegram-token-val",
      GITHUB_TOKEN: "synthetic-github-token-val",
      NOUS_API_TOKEN: "synthetic-nous-api-token-val",
      NOUS_HUB_TOKEN: "synthetic-nous-hub-token-val",
      ANTHROPIC_API_KEY: "synthetic-anthropic-key-val",
      OPENAI_API_KEY: "synthetic-openai-key-val",
      NOUS_FILE_PREVIEW_SAFE_MARKER: "safe-marker-preserved",
    };

    const previousValues = new Map<string, string | undefined>();
    for (const [k, v] of Object.entries(injectedVars)) {
      previousValues.set(k, process.env[k]);
      process.env[k] = v;
    }

    try {
      // Exercise the real `defaultSpawnDetached` (no custom spawnDetached override)
      const res = await openFileExternally(
        { path: probeScript, app: "vscode" },
        {
          allowedRoots: [base],
          platform: "linux",
          env: { DISPLAY: ":0" },
          isVirtualXvfbDisplay: () => false,
          findExecutable: () => process.execPath,
        },
      );
      expect(res.ok).toBe(true);
      expect(res.opened).toBe(true);

      const deadline = Date.now() + 5_000;
      while (!existsSync(outFile) && Date.now() < deadline) {
        await new Promise((r) => setTimeout(r, 25));
      }
      expect(existsSync(outFile)).toBe(true);

      const childEnv = JSON.parse(readFileSync(outFile, "utf-8")) as Record<string, string | undefined>;
      expect(childEnv.FEISHU_APP_SECRET).toBeUndefined();
      expect(childEnv.TELEGRAM_BOT_TOKEN).toBeUndefined();
      expect(childEnv.GITHUB_TOKEN).toBeUndefined();
      expect(childEnv.NOUS_API_TOKEN).toBeUndefined();
      expect(childEnv.NOUS_HUB_TOKEN).toBeUndefined();
      expect(childEnv.ANTHROPIC_API_KEY).toBeUndefined();
      expect(childEnv.OPENAI_API_KEY).toBeUndefined();
      expect(childEnv.NOUS_FILE_PREVIEW_SAFE_MARKER).toBe("safe-marker-preserved");
    } finally {
      for (const [k, prev] of previousValues.entries()) {
        if (prev === undefined) {
          delete process.env[k];
        } else {
          process.env[k] = prev;
        }
      }
    }
  });

  it("detects video/audio kinds (even with NUL bytes), lifts 10 MiB tooLarge cap for media preview, and enforces fs.read_chunk bounds & security", () => {
    const base = makeDir("media-chunk");
    const allowed = join(base, "allowed");
    const outside = join(base, "outside");
    mkdirSync(allowed, { recursive: true });
    mkdirSync(outside, { recursive: true });

    const binaryMediaPayload = Buffer.from([0x00, 0x00, 0x00, 0x18, 0x66, 0x74, 0x79, 0x70]);
    const mediaCases: Array<{ file: string; kind: "video" | "audio"; mime: string }> = [
      { file: "clip.mp4", kind: "video", mime: "video/mp4" },
      { file: "clip.m4v", kind: "video", mime: "video/mp4" },
      { file: "clip.webm", kind: "video", mime: "video/webm" },
      { file: "clip.mov", kind: "video", mime: "video/quicktime" },
      { file: "clip.mkv", kind: "video", mime: "video/x-matroska" },
      { file: "clip.avi", kind: "video", mime: "video/x-msvideo" },
      { file: "track.mp3", kind: "audio", mime: "audio/mpeg" },
      { file: "track.wav", kind: "audio", mime: "audio/wav" },
      { file: "track.m4a", kind: "audio", mime: "audio/mp4" },
      { file: "track.ogg", kind: "audio", mime: "audio/ogg" },
      { file: "track.aac", kind: "audio", mime: "audio/aac" },
      { file: "track.flac", kind: "audio", mime: "audio/flac" },
    ];
    for (const tc of mediaCases) {
      const p = join(allowed, tc.file);
      writeFileSync(p, binaryMediaPayload);
      const res = readFilePreview({ path: p }, { allowedRoots: [allowed] });
      expect(res.kind).toBe(tc.kind);
      expect(res.mimeType).toBe(tc.mime);
      expect(res.tooLarge).toBe(false);
      expect(res.streamable).toBe(true);
      expect(res.maxBytes).toBe(MAX_MEDIA_STREAM_BYTES);
    }

    // > 10 MiB video file must NOT be marked tooLarge in preview mode and must cap single-call readFileChunk at 2 MiB
    const largeSize = MAX_RAW_PREVIEW_BYTES + 1024 * 1024; // 11 MiB
    const largeBuf = Buffer.alloc(largeSize, 0);
    // Write deterministic markers at offset 0, 2 MiB, and tail
    largeBuf.write("HEAD-MP4", 0, "ascii");
    largeBuf.write("MID-2MIB", MAX_FILE_CHUNK_BYTES, "ascii");
    largeBuf.write("TAIL-END", largeSize - 8, "ascii");
    const largeMp4 = join(allowed, "large-11mb.mp4");
    writeFileSync(largeMp4, largeBuf);

    const previewRes = readFilePreview({ path: largeMp4 }, { allowedRoots: [allowed] });
    expect(previewRes.kind).toBe("video");
    expect(previewRes.mimeType).toBe("video/mp4");
    expect(previewRes.size).toBe(largeSize);
    expect(previewRes.tooLarge).toBe(false);
    expect(previewRes.streamable).toBe(true);
    expect(previewRes.maxBytes).toBe(MAX_MEDIA_STREAM_BYTES);

    // Asking for 10 MiB in one readFileChunk call must hard-cap at MAX_FILE_CHUNK_BYTES (2 MiB)
    const firstChunk = readFileChunk(
      { path: largeMp4, offset: 0, length: 10 * 1024 * 1024 },
      { allowedRoots: [allowed] },
    );
    expect(firstChunk.offset).toBe(0);
    expect(firstChunk.length).toBe(MAX_FILE_CHUNK_BYTES);
    expect(firstChunk.size).toBe(largeSize);
    const firstBytes = Buffer.from(firstChunk.chunkBase64, "base64");
    expect(firstBytes.byteLength).toBe(MAX_FILE_CHUNK_BYTES);
    expect(firstBytes.subarray(0, 8).toString("ascii")).toBe("HEAD-MP4");

    // Offset at 2 MiB reads next slice accurately
    const midChunk = readFileChunk(
      { path: largeMp4, offset: MAX_FILE_CHUNK_BYTES, length: 16 },
      { allowedRoots: [allowed] },
    );
    expect(Buffer.from(midChunk.chunkBase64, "base64").subarray(0, 8).toString("ascii")).toBe("MID-2MIB");

    // Tail read truncates cleanly at EOF
    const tailChunk = readFileChunk(
      { path: largeMp4, offset: largeSize - 8, length: 1024 },
      { allowedRoots: [allowed] },
    );
    expect(tailChunk.length).toBe(8);
    expect(Buffer.from(tailChunk.chunkBase64, "base64").toString("ascii")).toBe("TAIL-END");

    // Out-of-bounds / negative offset or length rejected with INVALID_RANGE
    expect(() =>
      readFileChunk({ path: largeMp4, offset: largeSize, length: 16 }, { allowedRoots: [allowed] }),
    ).toThrow(FilePreviewError);
    try {
      readFileChunk({ path: largeMp4, offset: -1, length: 16 }, { allowedRoots: [allowed] });
      expect.unreachable("should throw INVALID_RANGE");
    } catch (err) {
      expect(err).toBeInstanceOf(FilePreviewError);
      expect((err as FilePreviewError).code).toBe("INVALID_RANGE");
    }

    // Security invariants on readFileChunk: outside allowedRoots, symlink escape, .env, .git
    const outsideVideo = join(outside, "secret.mp4");
    const symlinkEscape = join(allowed, "escape.mp4");
    const envFile = join(allowed, ".env");
    const gitDir = join(allowed, ".git");
    mkdirSync(gitDir, { recursive: true });
    const gitConfig = join(gitDir, "config");
    writeFileSync(outsideVideo, binaryMediaPayload);
    symlinkSync(outsideVideo, symlinkEscape);
    writeFileSync(envFile, "API_KEY=secret\n");
    writeFileSync(gitConfig, "[core]\n");

    for (const [targetPath, expectedCode] of [
      [outsideVideo, "PATH_OUTSIDE_ALLOWED_ROOTS"],
      [symlinkEscape, "PATH_OUTSIDE_ALLOWED_ROOTS"],
      [envFile, "SENSITIVE_FILE_BLOCKED"],
      [gitConfig, "SENSITIVE_FILE_BLOCKED"],
    ] as const) {
      try {
        readFileChunk({ path: targetPath, offset: 0, length: 8 }, { allowedRoots: [allowed] });
        expect.unreachable(`Expected ${expectedCode} for ${targetPath}`);
      } catch (err) {
        expect(err).toBeInstanceOf(FilePreviewError);
        expect((err as FilePreviewError).code).toBe(expectedCode);
      }
    }
  });

  it("streams >10 MiB MP4 end-to-end through live HubServer <-> NodeAgent via fs.read_chunk, Range 206, HEAD, and signed mediaToken", async () => {
    const base = makeDir("live-media-e2e");
    const allowed = join(base, "allowed");
    const keyDir = join(base, "keys");
    mkdirSync(allowed, { recursive: true });

    const videoSize = MAX_RAW_PREVIEW_BYTES + 512 * 1024; // 10.5 MiB
    const videoBuf = Buffer.alloc(videoSize, 0x5a);
    videoBuf.write("MP4START", 0, "ascii");
    videoBuf.write("MP4CHUNK2", MAX_FILE_CHUNK_BYTES, "ascii");
    videoBuf.write("MP4EOF!!", videoSize - 8, "ascii");
    const videoFile = join(allowed, "demo-1080p.mp4");
    writeFileSync(videoFile, videoBuf);

    const audioBuf = Buffer.from("ID3-SYNTHETIC-MP3-PAYLOAD", "ascii");
    const audioFile = join(allowed, "voice-note.mp3");
    writeFileSync(audioFile, audioBuf);

    const apiToken = "live-media-stream-token";
    const hub = new HubServer({
      host: "127.0.0.1",
      port: 0,
      dbPath: join(base, "hub.sqlite"),
      artifactDir: join(base, "artifacts"),
      knowledgeDir: join(base, "knowledge"),
      apiToken,
      allowAutoEnroll: true,
      requireNodeEnrollToken: false,
      outboxPollMs: 50,
      cronTickMs: 60_000,
      nodePingIntervalMs: 0,
      uiPingIntervalMs: 0,
      artifactPruneIntervalMs: 0,
      browserLeaseSweepIntervalMs: 0,
      lifecycleResumeDelayMs: 0,
    });
    const hubInfo = await hub.start();
    asyncCleanups.push(() => hub.stop());

    const node = new NodeAgent({
      nodeId: "node-media-live",
      hubWsUrl: hubInfo.wsNodeUrl,
      keyDir,
      allowedRoots: [allowed],
      herdrStatusWatcherOptions: { enabled: false },
      pingIntervalMs: 0,
      heartbeatIntervalMs: 60_000,
    });
    await node.start(10_000);
    asyncCleanups.push(() => node.stop());

    const authHeaders = { authorization: `Bearer ${apiToken}` };

    // 1. Preview returns video metadata + signed streamUrl (without tooLarge despite >10 MiB)
    const previewRes = await fetch(
      `${hubInfo.baseUrl}/api/v1/nodes/node-media-live/files/preview?path=${encodeURIComponent(videoFile)}`,
      { headers: authHeaders },
    );
    expect(previewRes.status).toBe(200);
    const previewJson = (await previewRes.json()) as {
      kind: string;
      mimeType: string;
      size: number;
      tooLarge: boolean;
      streamable?: boolean;
      streamUrl?: string;
    };
    expect(previewJson.kind).toBe("video");
    expect(previewJson.mimeType).toBe("video/mp4");
    expect(previewJson.size).toBe(videoSize);
    expect(previewJson.tooLarge).toBe(false);
    expect(previewJson.streamable).toBe(true);
    expect(previewJson.streamUrl).toContain("mediaToken=");

    // 2. HEAD streamUrl without Bearer auth returns 200 + Accept-Ranges + full Content-Length + inline + security headers
    const headRes = await fetch(`${hubInfo.baseUrl}${previewJson.streamUrl}`, { method: "HEAD" });
    expect(headRes.status).toBe(200);
    expect(headRes.headers.get("accept-ranges")).toBe("bytes");
    expect(headRes.headers.get("content-length")).toBe(String(videoSize));
    expect(headRes.headers.get("content-type")).toBe("video/mp4");
    expect(headRes.headers.get("content-disposition")).toContain("inline;");
    expect(headRes.headers.get("x-content-type-options")).toBe("nosniff");
    expect(headRes.headers.get("content-security-policy")).toBe("default-src 'none'; sandbox");

    // 3. Open-ended Range: bytes=0- without Bearer auth returns capped 2 MiB 206 Partial Content
    const range0Res = await fetch(`${hubInfo.baseUrl}${previewJson.streamUrl}`, {
      headers: { range: "bytes=0-" },
    });
    expect(range0Res.status).toBe(206);
    expect(range0Res.headers.get("content-range")).toBe(
      `bytes 0-${MAX_FILE_CHUNK_BYTES - 1}/${videoSize}`,
    );
    const chunk0 = Buffer.from(await range0Res.arrayBuffer());
    expect(chunk0.byteLength).toBe(MAX_FILE_CHUNK_BYTES);
    expect(chunk0.subarray(0, 8).toString("ascii")).toBe("MP4START");

    // 4. Seek to chunk 2 and suffix tail via Range 206
    const seekRes = await fetch(`${hubInfo.baseUrl}${previewJson.streamUrl}`, {
      headers: { range: `bytes=${MAX_FILE_CHUNK_BYTES}-${MAX_FILE_CHUNK_BYTES + 15}` },
    });
    expect(seekRes.status).toBe(206);
    const seekBytes = Buffer.from(await seekRes.arrayBuffer());
    expect(seekBytes.subarray(0, 9).toString("ascii")).toBe("MP4CHUNK2");

    const suffixRes = await fetch(`${hubInfo.baseUrl}${previewJson.streamUrl}`, {
      headers: { range: "bytes=-8" },
    });
    expect(suffixRes.status).toBe(206);
    expect(Buffer.from(await suffixRes.arrayBuffer()).toString("ascii")).toBe("MP4EOF!!");

    // 5. Tampering path with valid video mediaToken is rejected with 401
    const parsedStream = new URL(`${hubInfo.baseUrl}${previewJson.streamUrl}`);
    const videoToken = parsedStream.searchParams.get("mediaToken")!;
    const tamperedRes = await fetch(
      `${hubInfo.baseUrl}/api/v1/nodes/node-media-live/files/raw?path=${encodeURIComponent(realpathSync(audioFile))}&mediaToken=${encodeURIComponent(videoToken)}`,
    );
    expect(tamperedRes.status).toBe(401);
  });
});
