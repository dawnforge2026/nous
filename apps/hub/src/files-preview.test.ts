import { mkdirSync, realpathSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import WebSocket from "ws";
import { afterEach, describe, expect, it } from "vitest";
import { generateEd25519KeyPair, signChallenge } from "./auth.js";
import { HubServer } from "./hub-server.js";

const HOST_PLATFORM =
  process.platform === "win32" ? "win32" : process.platform === "darwin" ? "darwin" : "linux";

describe("@nous/hub Wave B1: authenticated /files/preview, /files/raw, /files/open & allowedRoots security", () => {
  const cleanups: Array<() => Promise<void> | void> = [];

  afterEach(async () => {
    for (const fn of cleanups.splice(0).reverse()) {
      try {
        await fn();
      } catch {
        // continue cleaning up
      }
    }
  });

  function makeDir(prefix: string): string {
    const dir = join(tmpdir(), `${prefix}-${Date.now()}-${Math.random().toString(36).slice(2, 7)}`);
    mkdirSync(dir, { recursive: true });
    cleanups.push(() => rmSync(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 }));
    return realpathSync(dir);
  }

  async function startHub() {
    const dir = makeDir("nous-b1-hub");
    const apiToken = "wave-b1-hub-secret-token";
    const hub = new HubServer({
      host: "127.0.0.1",
      port: 0,
      dbPath: join(dir, "hub.sqlite"),
      artifactDir: join(dir, "artifacts"),
      knowledgeDir: join(dir, "knowledge"),
      apiToken,
      allowAutoEnroll: true,
      requireNodeEnrollToken: false,
      outboxPollMs: 40,
      cronTickMs: 60_000,
      nodePingIntervalMs: 0,
      uiPingIntervalMs: 0,
      artifactPruneIntervalMs: 0,
      browserLeaseSweepIntervalMs: 0,
      lifecycleResumeDelayMs: 0,
    });
    const info = await hub.start();
    cleanups.push(() => hub.stop());
    const headers = {
      authorization: `Bearer ${apiToken}`,
      "content-type": "application/json",
    };
    return { hub, info, headers, dir };
  }

  async function connectMockNode(opts: {
    wsUrl: string;
    nodeId: string;
    platform?: "darwin" | "linux" | "win32";
    allowedRoots: string[];
    onRpc: (method: string, params: Record<string, unknown>) => unknown | Promise<unknown>;
  }) {
    const keyPair = generateEd25519KeyPair();
    const calls: Array<{ method: string; params: Record<string, unknown> }> = [];
    const ws = new WebSocket(opts.wsUrl);
    cleanups.push(() => {
      try {
        ws.terminate();
      } catch {
        // ignore
      }
    });

    await new Promise<void>((resolve, reject) => {
      const timer = setTimeout(() => reject(new Error(`Node ${opts.nodeId} handshake timeout`)), 5000);
      ws.on("message", async (raw) => {
        const msg = JSON.parse(raw.toString("utf-8")) as {
          id?: string;
          method?: string;
          params?: Record<string, unknown>;
          result?: { ok?: boolean };
        };
        if (msg.method === "node.challenge" && typeof msg.params?.nonce === "string") {
          const sig = signChallenge(msg.params.nonce, opts.nodeId, keyPair.privateKeyPem);
          ws.send(
            JSON.stringify({
              jsonrpc: "2.0",
              id: `reg-${opts.nodeId}`,
              priority: "control",
              method: "node.register",
              params: {
                nodeId: opts.nodeId,
                name: opts.nodeId,
                platform: opts.platform ?? HOST_PLATFORM,
                arch: "x64",
                publicKey: keyPair.publicKeyPem,
                challengeSignature: sig,
                capabilities: {
                  acpProviders: ["codex-acp"],
                  herdrCore: false,
                  agentBrowser: false,
                  osSandbox: "none",
                  cow: "none",
                },
                allowedRoots: opts.allowedRoots,
                activeRuns: [],
              },
            }),
          );
          return;
        }
        if (msg.id === `reg-${opts.nodeId}` && msg.result?.ok) {
          clearTimeout(timer);
          resolve();
          return;
        }
        if (msg.id && msg.method) {
          const params = msg.params ?? {};
          calls.push({ method: msg.method, params });
          try {
            const result = await opts.onRpc(msg.method, params);
            ws.send(JSON.stringify({ jsonrpc: "2.0", id: msg.id, result }));
          } catch (err) {
            ws.send(
              JSON.stringify({
                jsonrpc: "2.0",
                id: msg.id,
                error: { code: -32000, message: err instanceof Error ? err.message : String(err) },
              }),
            );
          }
        }
      });
      ws.on("error", (err) => {
        clearTimeout(timer);
        reject(err);
      });
    });

    return { ws, calls };
  }

  it("enforces authentication, allowedRoots 403, symlink escape 403, nosniff + sandbox CSP headers, and session-scoped preview without git worktree", async () => {
    const { info, headers } = await startHub();
    const rootBase = makeDir("b1-files");
    const allowedDir = join(rootBase, "allowed");
    const outsideDir = join(rootBase, "outside");
    mkdirSync(allowedDir, { recursive: true });
    mkdirSync(outsideDir, { recursive: true });

    const mdPath = join(allowedDir, "report.md");
    const svgPath = join(allowedDir, "chart.svg");
    const pdfPath = join(allowedDir, "manual.pdf");
    const outsidePath = join(outsideDir, "secret.txt");
    const symlinkEscapePath = join(allowedDir, "escape.txt");

    const svgBytes = Buffer.from('<svg xmlns="http://www.w3.org/2000/svg"><script>alert(1)</script></svg>', "utf-8");
    const pdfBytes = Buffer.from("%PDF-1.7\n%%EOF\n", "ascii");
    writeFileSync(mdPath, "# Report\nLine 2\nLine 3\n", "utf-8");
    writeFileSync(svgPath, svgBytes);
    writeFileSync(pdfPath, pdfBytes);
    writeFileSync(outsidePath, "top-secret", "utf-8");
    symlinkSync(outsidePath, symlinkEscapePath);

    const { calls } = await connectMockNode({
      wsUrl: info.wsNodeUrl,
      nodeId: "node_b1",
      allowedRoots: [allowedDir],
      onRpc: (method, params) => {
        if (method === "fs.read_preview") {
          const requestedPath = String(params.path ?? "");
          const mode = params.mode === "raw" ? "raw" : "preview";
          if (requestedPath === symlinkEscapePath) {
            throw new Error(
              `PATH_OUTSIDE_ALLOWED_ROOTS: "${requestedPath}" resolves outside allowedRoots`,
            );
          }
          if (requestedPath === mdPath || (requestedPath === "report.md" && params.cwd === allowedDir)) {
            return {
              path: mdPath,
              name: "report.md",
              ext: ".md",
              kind: "markdown",
              mimeType: "text/markdown; charset=utf-8",
              language: "markdown",
              size: 23,
              mtimeMs: Date.now(),
              truncated: false,
              tooLarge: false,
              maxBytes: 2 * 1024 * 1024,
              lineCount: 4,
              content: "# Report\nLine 2\nLine 3\n",
            };
          }
          if (requestedPath === svgPath) {
            return {
              path: svgPath,
              name: "chart.svg",
              ext: ".svg",
              kind: "image",
              mimeType: "image/svg+xml",
              size: svgBytes.byteLength,
              mtimeMs: Date.now(),
              truncated: false,
              tooLarge: false,
              maxBytes: 10 * 1024 * 1024,
              ...(mode === "raw" ? { rawBase64: svgBytes.toString("base64") } : {}),
            };
          }
          if (requestedPath === pdfPath) {
            return {
              path: pdfPath,
              name: "manual.pdf",
              ext: ".pdf",
              kind: "pdf",
              mimeType: "application/pdf",
              size: pdfBytes.byteLength,
              mtimeMs: Date.now(),
              truncated: false,
              tooLarge: false,
              maxBytes: 10 * 1024 * 1024,
              ...(mode === "raw" ? { rawBase64: pdfBytes.toString("base64") } : {}),
            };
          }
          throw new Error(`FILE_NOT_FOUND: ${requestedPath}`);
        }
        if (method === "fs.open_external") {
          return {
            ok: true,
            opened: true,
            path: String(params.path ?? ""),
            app: params.app === "vscode" ? "vscode" : "default",
            command: "/usr/local/bin/code",
          };
        }
        throw new Error(`Unexpected RPC ${method}`);
      },
    });

    // 1. Unauthenticated access to /files/preview and /files/raw must return 401
    const unauthPreview = await fetch(
      `${info.baseUrl}/api/v1/nodes/node_b1/files/preview?path=${encodeURIComponent(mdPath)}`,
    );
    expect(unauthPreview.status).toBe(401);

    const unauthRaw = await fetch(
      `${info.baseUrl}/api/v1/nodes/node_b1/files/raw?path=${encodeURIComponent(svgPath)}`,
    );
    expect(unauthRaw.status).toBe(401);

    // 2. Authenticated /files/preview returns markdown payload + nosniff
    const previewRes = await fetch(
      `${info.baseUrl}/api/v1/nodes/node_b1/files/preview?path=${encodeURIComponent(mdPath)}`,
      { headers },
    );
    expect(previewRes.status).toBe(200);
    expect(previewRes.headers.get("x-content-type-options")).toBe("nosniff");
    const previewJson = (await previewRes.json()) as {
      kind: string;
      path: string;
      content: string;
      rawUrl: string;
    };
    expect(previewJson.kind).toBe("markdown");
    expect(previewJson.path).toBe(mdPath);
    expect(previewJson.content).toContain("# Report");
    expect(previewJson.rawUrl).toContain("/api/v1/nodes/node_b1/files/raw?path=");

    // 3. Authenticated /files/raw forces SVG & PDF to attachment download (application/octet-stream) + sandbox CSP + nosniff
    const svgRawRes = await fetch(
      `${info.baseUrl}/api/v1/nodes/node_b1/files/raw?path=${encodeURIComponent(svgPath)}`,
      { headers },
    );
    expect(svgRawRes.status).toBe(200);
    expect(svgRawRes.headers.get("content-type")).toBe("application/octet-stream");
    expect(svgRawRes.headers.get("content-disposition")).toBe('attachment; filename="chart.svg"');
    expect(svgRawRes.headers.get("x-content-type-options")).toBe("nosniff");
    expect(svgRawRes.headers.get("content-security-policy")).toBe("default-src 'none'; sandbox");
    expect(Buffer.from(await svgRawRes.arrayBuffer()).equals(svgBytes)).toBe(true);

    const pdfRawRes = await fetch(
      `${info.baseUrl}/api/v1/nodes/node_b1/files/raw?path=${encodeURIComponent(pdfPath)}`,
      { headers },
    );
    expect(pdfRawRes.status).toBe(200);
    expect(pdfRawRes.headers.get("content-type")).toBe("application/octet-stream");
    expect(pdfRawRes.headers.get("content-disposition")).toBe('attachment; filename="manual.pdf"');
    expect(pdfRawRes.headers.get("x-content-type-options")).toBe("nosniff");
    expect(pdfRawRes.headers.get("content-security-policy")).toBe("default-src 'none'; sandbox");
    expect(Buffer.from(await pdfRawRes.arrayBuffer()).equals(pdfBytes)).toBe(true);

    // 4. Paths outside allowedRoots return 403 PATH_OUTSIDE_ALLOWED_ROOTS on preview, raw, and open
    const outsidePreview = await fetch(
      `${info.baseUrl}/api/v1/nodes/node_b1/files/preview?path=${encodeURIComponent(outsidePath)}`,
      { headers },
    );
    expect(outsidePreview.status).toBe(403);
    expect(((await outsidePreview.json()) as { error: string }).error).toBe(
      "PATH_OUTSIDE_ALLOWED_ROOTS",
    );

    const outsideRaw = await fetch(
      `${info.baseUrl}/api/v1/nodes/node_b1/files/raw?path=${encodeURIComponent(outsidePath)}`,
      { headers },
    );
    expect(outsideRaw.status).toBe(403);

    const outsideOpen = await fetch(`${info.baseUrl}/api/v1/nodes/node_b1/files/open`, {
      method: "POST",
      headers,
      body: JSON.stringify({ path: outsidePath, app: "vscode" }),
    });
    expect(outsideOpen.status).toBe(403);

    // 5. Symlink escape inside allowedRoots caught by node realpathSync -> Hub maps to 403!
    const symlinkRes = await fetch(
      `${info.baseUrl}/api/v1/nodes/node_b1/files/preview?path=${encodeURIComponent(symlinkEscapePath)}`,
      { headers },
    );
    expect(symlinkRes.status).toBe(403);
    expect(((await symlinkRes.json()) as { error: string }).error).toBe(
      "PATH_OUTSIDE_ALLOWED_ROOTS",
    );

    // 6. Session without git worktree can preview relative paths (resolved via bot.homeDir) and open externally
    const createBotRes = await fetch(`${info.baseUrl}/api/v1/bots`, {
      method: "POST",
      headers,
      body: JSON.stringify({
        name: "preview-bot",
        defaultNodeId: "node_b1",
        defaultProvider: "codex-acp",
        defaultModel: "gpt-5.4",
        homeDir: allowedDir,
      }),
    });
    expect(createBotRes.status).toBe(201);
    const createdBot = ((await createBotRes.json()) as { bot: { id: string } }).bot;

    const createSessRes = await fetch(`${info.baseUrl}/api/v1/sessions`, {
      method: "POST",
      headers,
      body: JSON.stringify({
        botId: createdBot.id,
        nodeId: "node_b1",
        title: "No Worktree Session",
      }),
    });
    expect(createSessRes.status).toBe(201);
    const createdSess = ((await createSessRes.json()) as { session: { id: string } }).session;

    const sessPreviewRes = await fetch(
      `${info.baseUrl}/api/v1/sessions/${encodeURIComponent(createdSess.id)}/files/preview?path=report.md`,
      { headers },
    );
    expect(sessPreviewRes.status).toBe(200);
    const sessPreview = (await sessPreviewRes.json()) as { path: string; kind: string; rawUrl: string };
    expect(sessPreview.path).toBe(mdPath);
    expect(sessPreview.kind).toBe("markdown");
    expect(sessPreview.rawUrl).toContain(`/api/v1/sessions/${createdSess.id}/files/raw`);

    const openRes = await fetch(
      `${info.baseUrl}/api/v1/sessions/${encodeURIComponent(createdSess.id)}/files/open`,
      {
        method: "POST",
        headers,
        body: JSON.stringify({ path: mdPath, app: "vscode", line: 12 }),
      },
    );
    expect(openRes.status).toBe(200);
    expect(await openRes.json()).toMatchObject({ ok: true, opened: true, app: "vscode" });
    expect(calls.some((c) => c.method === "fs.open_external" && c.params.line === 12)).toBe(true);

    // 7. Cross-origin desktop WebView Origins receive CORS headers on /files/preview, /files/raw, /files/open
    for (const trustedOrigin of ["nous-app://localhost", "http://tauri.localhost"]) {
      const originHeaders = { ...headers, origin: trustedOrigin };

      const nodePreviewCors = await fetch(
        `${info.baseUrl}/api/v1/nodes/node_b1/files/preview?path=${encodeURIComponent(mdPath)}`,
        { headers: originHeaders },
      );
      expect(nodePreviewCors.status).toBe(200);
      expect(nodePreviewCors.headers.get("access-control-allow-origin")).toBe(trustedOrigin);
      expect(nodePreviewCors.headers.get("access-control-allow-credentials")).toBe("true");
      expect(nodePreviewCors.headers.get("vary")?.toLowerCase()).toContain("origin");

      const nodeRawCors = await fetch(
        `${info.baseUrl}/api/v1/nodes/node_b1/files/raw?path=${encodeURIComponent(pdfPath)}`,
        { headers: originHeaders },
      );
      expect(nodeRawCors.status).toBe(200);
      expect(nodeRawCors.headers.get("access-control-allow-origin")).toBe(trustedOrigin);
      expect(nodeRawCors.headers.get("access-control-allow-credentials")).toBe("true");
      expect(nodeRawCors.headers.get("vary")?.toLowerCase()).toContain("origin");

      const nodeOpenCors = await fetch(`${info.baseUrl}/api/v1/nodes/node_b1/files/open`, {
        method: "POST",
        headers: originHeaders,
        body: JSON.stringify({ path: mdPath, app: "vscode" }),
      });
      expect(nodeOpenCors.status).toBe(200);
      expect(nodeOpenCors.headers.get("access-control-allow-origin")).toBe(trustedOrigin);
      expect(nodeOpenCors.headers.get("access-control-allow-credentials")).toBe("true");
      expect(nodeOpenCors.headers.get("vary")?.toLowerCase()).toContain("origin");

      const sessPreviewCors = await fetch(
        `${info.baseUrl}/api/v1/sessions/${encodeURIComponent(createdSess.id)}/files/preview?path=report.md`,
        { headers: originHeaders },
      );
      expect(sessPreviewCors.status).toBe(200);
      expect(sessPreviewCors.headers.get("access-control-allow-origin")).toBe(trustedOrigin);
      expect(sessPreviewCors.headers.get("access-control-allow-credentials")).toBe("true");

      const sessRawCors = await fetch(
        `${info.baseUrl}/api/v1/sessions/${encodeURIComponent(createdSess.id)}/files/raw?path=${encodeURIComponent(svgPath)}`,
        { headers: originHeaders },
      );
      expect(sessRawCors.status).toBe(200);
      expect(sessRawCors.headers.get("access-control-allow-origin")).toBe(trustedOrigin);
      expect(sessRawCors.headers.get("access-control-allow-credentials")).toBe("true");

      const sessOpenCors = await fetch(
        `${info.baseUrl}/api/v1/sessions/${encodeURIComponent(createdSess.id)}/files/open`,
        {
          method: "POST",
          headers: originHeaders,
          body: JSON.stringify({ path: mdPath, app: "default" }),
        },
      );
      expect(sessOpenCors.status).toBe(200);
      expect(sessOpenCors.headers.get("access-control-allow-origin")).toBe(trustedOrigin);
      expect(sessOpenCors.headers.get("access-control-allow-credentials")).toBe("true");
    }

    // Untrusted origin receives no Access-Control-Allow-Origin on /files/* routes
    const untrustedHeaders = { ...headers, origin: "https://evil-attacker.example" };
    const evilPreview = await fetch(
      `${info.baseUrl}/api/v1/nodes/node_b1/files/preview?path=${encodeURIComponent(mdPath)}`,
      { headers: untrustedHeaders },
    );
    expect(evilPreview.headers.get("access-control-allow-origin")).toBeNull();

    const evilRaw = await fetch(
      `${info.baseUrl}/api/v1/nodes/node_b1/files/raw?path=${encodeURIComponent(pdfPath)}`,
      { headers: untrustedHeaders },
    );
    expect(evilRaw.headers.get("access-control-allow-origin")).toBeNull();

    const evilOpen = await fetch(`${info.baseUrl}/api/v1/nodes/node_b1/files/open`, {
      method: "POST",
      headers: untrustedHeaders,
      body: JSON.stringify({ path: mdPath, app: "vscode" }),
    });
    expect(evilOpen.headers.get("access-control-allow-origin")).toBeNull();
  });

  it("auto-routes cross-node and cross-platform absolute paths in session-scoped /files/{preview,raw,open} while keeping /nodes/:nodeId strictly bound", async () => {
    const { info, headers } = await startHub();

    const linuxNode = await connectMockNode({
      wsUrl: info.wsNodeUrl,
      nodeId: "node-linux",
      platform: "linux",
      allowedRoots: ["/data00/work"],
      onRpc: (method, params) => {
        if (method === "fs.read_preview") {
          return {
            path: String(params.path ?? ""),
            name: "linux.md",
            ext: ".md",
            kind: "markdown",
            mimeType: "text/markdown; charset=utf-8",
            size: 10,
            mtimeMs: Date.now(),
            truncated: false,
            tooLarge: false,
            maxBytes: 2 * 1024 * 1024,
            content: "from-linux",
          };
        }
        throw new Error(`Unexpected RPC ${method}`);
      },
    });

    const macBroadCalls: Array<{ method: string; params: Record<string, unknown> }> = [];
    await connectMockNode({
      wsUrl: info.wsNodeUrl,
      nodeId: "node-mac-broad",
      platform: "darwin",
      allowedRoots: ["/Users/alice"],
      onRpc: (method, params) => {
        macBroadCalls.push({ method, params });
        const p = String(params.path ?? "");
        if (p === "/Users/alice/projects/only-on-broad.md") {
          if (method === "fs.open_external") {
            return { ok: true, opened: true, path: p, app: "vscode" };
          }
          const rawBytes = Buffer.from("from-mac-broad", "utf-8");
          return {
            path: p,
            name: "only-on-broad.md",
            ext: ".md",
            kind: "markdown",
            mimeType: "text/markdown; charset=utf-8",
            size: rawBytes.byteLength,
            mtimeMs: Date.now(),
            truncated: false,
            tooLarge: false,
            maxBytes: 2 * 1024 * 1024,
            content: "from-mac-broad",
            ...(params.mode === "raw" ? { rawBase64: rawBytes.toString("base64") } : {}),
          };
        }
        throw new Error(`FILE_NOT_FOUND: ${p}`);
      },
    });

    const macSpecCalls: Array<{ method: string; params: Record<string, unknown> }> = [];
    await connectMockNode({
      wsUrl: info.wsNodeUrl,
      nodeId: "node-mac-spec",
      platform: "darwin",
      allowedRoots: ["/Users/alice/projects"],
      onRpc: (method, params) => {
        macSpecCalls.push({ method, params });
        const p = String(params.path ?? "");
        if (p === "/Users/alice/projects/readme.md") {
          const rawBytes = Buffer.from("from-mac-spec", "utf-8");
          return {
            path: p,
            name: "readme.md",
            ext: ".md",
            kind: "markdown",
            mimeType: "text/markdown; charset=utf-8",
            size: rawBytes.byteLength,
            mtimeMs: Date.now(),
            truncated: false,
            tooLarge: false,
            maxBytes: 2 * 1024 * 1024,
            content: "from-mac-spec",
            ...(params.mode === "raw" ? { rawBase64: rawBytes.toString("base64") } : {}),
          };
        }
        throw new Error(`FILE_NOT_FOUND: ${p}`);
      },
    });

    const winCalls: Array<{ method: string; params: Record<string, unknown> }> = [];
    await connectMockNode({
      wsUrl: info.wsNodeUrl,
      nodeId: "node-win",
      platform: "win32",
      allowedRoots: ["D:\\Projects"],
      onRpc: (method, params) => {
        winCalls.push({ method, params });
        const p = String(params.path ?? "");
        if (method === "fs.open_external") {
          return { ok: true, opened: true, path: p, app: "default" };
        }
        const rawBytes = Buffer.from("from-win-node", "utf-8");
        return {
          path: p,
          name: "spec.md",
          ext: ".md",
          kind: "markdown",
          mimeType: "text/markdown; charset=utf-8",
          size: rawBytes.byteLength,
          mtimeMs: Date.now(),
          truncated: false,
          tooLarge: false,
          maxBytes: 2 * 1024 * 1024,
          content: "from-win-node",
          ...(params.mode === "raw" ? { rawBase64: rawBytes.toString("base64") } : {}),
        };
      },
    });

    // Register an offline node whose root matches /Users/offline — must NEVER be chosen once disconnected
    const offlineConn = await connectMockNode({
      wsUrl: info.wsNodeUrl,
      nodeId: "node-mac-offline",
      platform: "darwin",
      allowedRoots: ["/Users/offline"],
      onRpc: () => {
        throw new Error("Should not be called while offline");
      },
    });
    offlineConn.ws.close();
    await new Promise((r) => setTimeout(r, 80));

    // Create bot & session on node-linux
    const botRes = await fetch(`${info.baseUrl}/api/v1/bots`, {
      method: "POST",
      headers,
      body: JSON.stringify({
        name: "cross-node-bot",
        defaultNodeId: "node-linux",
        defaultProvider: "codex-acp",
        defaultModel: "gpt-5.4",
        homeDir: "/data00/work",
      }),
    });
    expect(botRes.status).toBe(201);
    const botId = ((await botRes.json()) as { bot: { id: string } }).bot.id;

    const sessRes = await fetch(`${info.baseUrl}/api/v1/sessions`, {
      method: "POST",
      headers,
      body: JSON.stringify({
        botId,
        nodeId: "node-linux",
        title: "Cross-Node Preview Session",
      }),
    });
    expect(sessRes.status).toBe(201);
    const sessionId = ((await sessRes.json()) as { session: { id: string } }).session.id;

    // 1. Longest matching normalized root prefix wins (/Users/alice/projects > /Users/alice)
    const macPreviewRes = await fetch(
      `${info.baseUrl}/api/v1/sessions/${encodeURIComponent(sessionId)}/files/preview?path=${encodeURIComponent("/Users/alice/projects/readme.md")}`,
      { headers },
    );
    expect(macPreviewRes.status).toBe(200);
    const macPreview = (await macPreviewRes.json()) as { nodeId: string; content: string; rawUrl: string };
    expect(macPreview.nodeId).toBe("node-mac-spec");
    expect(macPreview.content).toBe("from-mac-spec");
    expect(macPreview.rawUrl).toContain("/api/v1/nodes/node-mac-spec/files/raw?path=");
    expect(macSpecCalls.length).toBe(1);
    expect(macBroadCalls.length).toBe(0);

    // Follow returned rawUrl seamlessly
    const macRawFollowRes = await fetch(`${info.baseUrl}${macPreview.rawUrl}`, { headers });
    expect(macRawFollowRes.status).toBe(200);
    expect(await macRawFollowRes.text()).toBe("from-mac-spec");

    // 2. Cross-platform Windows path on Linux session auto-routes to node-win for preview, raw, and open
    const winPath = "D:\\Projects\\app\\spec.md";
    const winPreviewRes = await fetch(
      `${info.baseUrl}/api/v1/sessions/${encodeURIComponent(sessionId)}/files/preview?path=${encodeURIComponent(winPath)}`,
      { headers },
    );
    expect(winPreviewRes.status).toBe(200);
    expect(await winPreviewRes.json()).toMatchObject({
      nodeId: "node-win",
      content: "from-win-node",
    });

    const winRawRes = await fetch(
      `${info.baseUrl}/api/v1/sessions/${encodeURIComponent(sessionId)}/files/raw?path=${encodeURIComponent(winPath)}`,
      { headers },
    );
    expect(winRawRes.status).toBe(200);
    expect(await winRawRes.text()).toBe("from-win-node");

    const winOpenRes = await fetch(
      `${info.baseUrl}/api/v1/sessions/${encodeURIComponent(sessionId)}/files/open`,
      {
        method: "POST",
        headers,
        body: JSON.stringify({ path: winPath, app: "default" }),
      },
    );
    expect(winOpenRes.status).toBe(200);
    expect(await winOpenRes.json()).toMatchObject({ nodeId: "node-win", ok: true, opened: true });
    expect(winCalls.some((c) => c.method === "fs.open_external")).toBe(true);

    // 3. Fallback on FILE_NOT_FOUND: node-mac-spec misses -> falls back to node-mac-broad
    const fallbackPath = "/Users/alice/projects/only-on-broad.md";
    const fallbackPreviewRes = await fetch(
      `${info.baseUrl}/api/v1/sessions/${encodeURIComponent(sessionId)}/files/preview?path=${encodeURIComponent(fallbackPath)}`,
      { headers },
    );
    expect(fallbackPreviewRes.status).toBe(200);
    expect(await fallbackPreviewRes.json()).toMatchObject({
      nodeId: "node-mac-broad",
      content: "from-mac-broad",
    });

    const fallbackRawRes = await fetch(
      `${info.baseUrl}/api/v1/sessions/${encodeURIComponent(sessionId)}/files/raw?path=${encodeURIComponent(fallbackPath)}`,
      { headers },
    );
    expect(fallbackRawRes.status).toBe(200);
    expect(await fallbackRawRes.text()).toBe("from-mac-broad");

    const fallbackOpenRes = await fetch(
      `${info.baseUrl}/api/v1/sessions/${encodeURIComponent(sessionId)}/files/open`,
      {
        method: "POST",
        headers,
        body: JSON.stringify({ path: fallbackPath, app: "vscode" }),
      },
    );
    expect(fallbackOpenRes.status).toBe(200);
    expect(await fallbackOpenRes.json()).toMatchObject({ nodeId: "node-mac-broad", ok: true });

    // 4. All matching candidates return FILE_NOT_FOUND -> 404 FILE_NOT_FOUND
    const missingRes = await fetch(
      `${info.baseUrl}/api/v1/sessions/${encodeURIComponent(sessionId)}/files/preview?path=${encodeURIComponent("/Users/alice/projects/nope.md")}`,
      { headers },
    );
    expect(missingRes.status).toBe(404);
    expect(((await missingRes.json()) as { error: string }).error).toBe("FILE_NOT_FOUND");

    // 5. No online node authorizes path (including offline-only root) -> 403 PATH_OUTSIDE_ALLOWED_ROOTS
    for (const deniedPath of ["/etc/passwd", "/Users/offline/secret.md"]) {
      const deniedRes = await fetch(
        `${info.baseUrl}/api/v1/sessions/${encodeURIComponent(sessionId)}/files/preview?path=${encodeURIComponent(deniedPath)}`,
        { headers },
      );
      expect(deniedRes.status).toBe(403);
      expect(((await deniedRes.json()) as { error: string }).error).toBe("PATH_OUTSIDE_ALLOWED_ROOTS");
    }

    // 6. .git segment on cross-platform path is immediately blocked (403 SENSITIVE_FILE_BLOCKED)
    const gitCrossRes = await fetch(
      `${info.baseUrl}/api/v1/sessions/${encodeURIComponent(sessionId)}/files/preview?path=${encodeURIComponent("D:\\Projects\\app\\.git\\config")}`,
      { headers },
    );
    expect(gitCrossRes.status).toBe(403);
    expect(((await gitCrossRes.json()) as { error: string }).error).toBe("SENSITIVE_FILE_BLOCKED");

    // 7. Relative traversal path never cross-node redirects
    const relEscapeRes = await fetch(
      `${info.baseUrl}/api/v1/sessions/${encodeURIComponent(sessionId)}/files/preview?path=${encodeURIComponent("../../etc/passwd")}`,
      { headers },
    );
    expect(relEscapeRes.status).toBe(403);
    expect(((await relEscapeRes.json()) as { error: string }).error).toBe("PATH_OUTSIDE_ALLOWED_ROOTS");

    // 8. Explicit node-scoped /api/v1/nodes/:nodeId/files/* NEVER redirects cross-node
    const nodeScopedMacRes = await fetch(
      `${info.baseUrl}/api/v1/nodes/node-linux/files/preview?path=${encodeURIComponent("/Users/alice/projects/readme.md")}`,
      { headers },
    );
    expect(nodeScopedMacRes.status).toBe(403);
    expect(((await nodeScopedMacRes.json()) as { error: string }).error).toBe("PATH_OUTSIDE_ALLOWED_ROOTS");

    const nodeScopedWinRaw = await fetch(
      `${info.baseUrl}/api/v1/nodes/node-linux/files/raw?path=${encodeURIComponent(winPath)}`,
      { headers },
    );
    expect(nodeScopedWinRaw.status).toBe(403);

    const nodeScopedWinOpen = await fetch(`${info.baseUrl}/api/v1/nodes/node-linux/files/open`, {
      method: "POST",
      headers,
      body: JSON.stringify({ path: winPath, app: "default" }),
    });
    expect(nodeScopedWinOpen.status).toBe(403);
    expect(linuxNode.calls).toHaveLength(0);
  });
});
