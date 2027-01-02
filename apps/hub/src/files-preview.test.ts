import { mkdirSync, realpathSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import WebSocket from "ws";
import { afterEach, describe, expect, it } from "vitest";
import { generateEd25519KeyPair, signChallenge } from "./auth.js";
import { HubServer } from "./hub-server.js";
import {
  FILE_RAW_RELAY_STREAM_CHUNK_BYTES,
  FILE_RAW_STREAM_CHUNK_BYTES,
  signFilePreviewMediaToken,
  verifyFilePreviewMediaToken,
} from "./routes/files-preview.js";
import { INTERNAL_RELAY_PEER_HEADER } from "./services/relay-tunnel.js";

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
      allowedRoots: ["/workspace"],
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
        homeDir: "/workspace",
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

  it("verifies mediaToken signing/expiry/binding and serves HEAD/GET Range 206, 2 MiB window capping, 416, inline audio/video whitelist, and ?download=1 attachment", async () => {
    // 1. Pure unit assertions for signFilePreviewMediaToken / verifyFilePreviewMediaToken
    const secret = "test-media-token-secret";
    const now = 1_700_000_000_000;
    const validTok = signFilePreviewMediaToken(secret, "node_m1", "/allowed/demo.mp4", 600_000, now);
    expect(verifyFilePreviewMediaToken(secret, validTok, "node_m1", "/allowed/demo.mp4", now + 1000)).toBe(true);
    expect(verifyFilePreviewMediaToken(secret, validTok, "node_other", "/allowed/demo.mp4", now + 1000)).toBe(false);
    expect(verifyFilePreviewMediaToken(secret, validTok, "node_m1", "/allowed/other.mp4", now + 1000)).toBe(false);
    expect(verifyFilePreviewMediaToken(secret, validTok, "node_m1", "/allowed/demo.mp4", now + 600_001)).toBe(false);
    expect(verifyFilePreviewMediaToken("wrong-secret", validTok, "node_m1", "/allowed/demo.mp4", now + 1000)).toBe(false);
    expect(verifyFilePreviewMediaToken(secret, "v1.notanumber.deadbeef", "node_m1", "/allowed/demo.mp4", now)).toBe(false);

    // 2. Live Hub HTTP Range 206, HEAD, open-ended 2 MiB cap, 416, and mediaToken enforcement
    const { info, headers } = await startHub();
    const rootDir = makeDir("media-hub-test");
    const mp4Path = join(rootDir, "movie.mp4");
    const mkvPath = join(rootDir, "movie.mkv");
    const mp3Path = join(rootDir, "podcast.mp3");

    const mp4Size = FILE_RAW_STREAM_CHUNK_BYTES + 128 * 1024; // 2.125 MiB (> 2 MiB single-chunk cap)
    const mp4Bytes = Buffer.alloc(mp4Size, 0x41);
    mp4Bytes.write("START_00", 0, "ascii");
    mp4Bytes.write("TAIL_END", mp4Size - 8, "ascii");
    const mkvBytes = Buffer.from("MKV-CONTAINER-DATA", "ascii");
    const mp3Bytes = Buffer.from("ID3-AUDIO-STREAM-DATA-1234567890", "ascii");

    const fileMap: Record<string, { kind: "video" | "audio"; mimeType: string; bytes: Buffer; ext: string; name: string }> = {
      [mp4Path]: { kind: "video", mimeType: "video/mp4", bytes: mp4Bytes, ext: ".mp4", name: "movie.mp4" },
      [mkvPath]: { kind: "video", mimeType: "video/x-matroska", bytes: mkvBytes, ext: ".mkv", name: "movie.mkv" },
      [mp3Path]: { kind: "audio", mimeType: "audio/mpeg", bytes: mp3Bytes, ext: ".mp3", name: "podcast.mp3" },
    };

    const { calls } = await connectMockNode({
      wsUrl: info.wsNodeUrl,
      nodeId: "node_media",
      allowedRoots: [rootDir],
      onRpc: (method, params) => {
        const p = String(params.path ?? "");
        const entry = fileMap[p];
        if (!entry) throw new Error(`FILE_NOT_FOUND: ${p}`);
        if (method === "fs.read_preview") {
          const isRaw = params.mode === "raw";
          return {
            path: p,
            name: entry.name,
            ext: entry.ext,
            kind: entry.kind,
            mimeType: entry.mimeType,
            size: entry.bytes.byteLength,
            mtimeMs: Date.now(),
            truncated: false,
            tooLarge: false,
            maxBytes: 512 * 1024 * 1024,
            streamable: true,
            ...(isRaw ? { rawBase64: entry.bytes.toString("base64") } : {}),
          };
        }
        if (method === "fs.read_chunk") {
          const offset = Number(params.offset ?? 0);
          const length = Math.min(Number(params.length ?? 0), FILE_RAW_STREAM_CHUNK_BYTES);
          if (offset < 0 || offset >= entry.bytes.byteLength) {
            throw new Error(`INVALID_RANGE: offset ${offset} out of bounds`);
          }
          const slice = entry.bytes.subarray(offset, Math.min(entry.bytes.byteLength, offset + length));
          return {
            path: p,
            name: entry.name,
            ext: entry.ext,
            kind: entry.kind,
            mimeType: entry.mimeType,
            size: entry.bytes.byteLength,
            mtimeMs: Date.now(),
            offset,
            length: slice.byteLength,
            chunkBase64: slice.toString("base64"),
          };
        }
        throw new Error(`Unexpected RPC ${method}`);
      },
    });

    // Fetch preview to obtain signed streamUrl
    const previewRes = await fetch(
      `${info.baseUrl}/api/v1/nodes/node_media/files/preview?path=${encodeURIComponent(mp4Path)}`,
      { headers },
    );
    expect(previewRes.status).toBe(200);
    const previewJson = (await previewRes.json()) as {
      kind: string;
      streamable?: boolean;
      streamUrl?: string;
    };
    expect(previewJson.kind).toBe("video");
    expect(previewJson.streamable).toBe(true);
    expect(previewJson.streamUrl).toBeTruthy();

    const streamUrl = `${info.baseUrl}${previewJson.streamUrl}`;
    const parsedStream = new URL(streamUrl);
    const validMediaToken = parsedStream.searchParams.get("mediaToken")!;

    // HEAD with mediaToken (no Bearer) -> 200 + Accept-Ranges + full Content-Length + inline
    const headRes = await fetch(streamUrl, { method: "HEAD" });
    expect(headRes.status).toBe(200);
    expect(headRes.headers.get("accept-ranges")).toBe("bytes");
    expect(headRes.headers.get("content-length")).toBe(String(mp4Size));
    expect(headRes.headers.get("content-type")).toBe("video/mp4");
    expect(headRes.headers.get("content-disposition")).toBe('inline; filename="movie.mp4"');
    expect(headRes.headers.get("x-content-type-options")).toBe("nosniff");
    expect(headRes.headers.get("content-security-policy")).toBe("default-src 'none'; sandbox");
    expect(headRes.headers.get("cache-control")).toBe("private, no-store");

    // Explicit small Range: bytes=0-7 -> 206 exact 8 bytes
    const explicitRes = await fetch(streamUrl, { headers: { range: "bytes=0-7" } });
    expect(explicitRes.status).toBe(206);
    expect(explicitRes.headers.get("content-range")).toBe(`bytes 0-7/${mp4Size}`);
    expect(explicitRes.headers.get("content-length")).toBe("8");
    expect(Buffer.from(await explicitRes.arrayBuffer()).toString("ascii")).toBe("START_00");

    // Open-ended Range: bytes=0- -> capped at FILE_RAW_STREAM_CHUNK_BYTES (2 MiB)
    const openEndedRes = await fetch(streamUrl, { headers: { range: "bytes=0-" } });
    expect(openEndedRes.status).toBe(206);
    expect(openEndedRes.headers.get("content-range")).toBe(
      `bytes 0-${FILE_RAW_STREAM_CHUNK_BYTES - 1}/${mp4Size}`,
    );
    expect(openEndedRes.headers.get("content-length")).toBe(String(FILE_RAW_STREAM_CHUNK_BYTES));
    expect((await openEndedRes.arrayBuffer()).byteLength).toBe(FILE_RAW_STREAM_CHUNK_BYTES);

    // Unranged GET on >2 MiB video (without download=1) -> capped 2 MiB 206 Partial Content
    const unrangedVideoRes = await fetch(streamUrl);
    expect(unrangedVideoRes.status).toBe(206);
    expect(unrangedVideoRes.headers.get("content-range")).toBe(
      `bytes 0-${FILE_RAW_STREAM_CHUNK_BYTES - 1}/${mp4Size}`,
    );
    expect((await unrangedVideoRes.arrayBuffer()).byteLength).toBe(FILE_RAW_STREAM_CHUNK_BYTES);

    // Suffix Range: bytes=-8 -> 206 exact last 8 bytes
    const suffixRes = await fetch(streamUrl, { headers: { range: "bytes=-8" } });
    expect(suffixRes.status).toBe(206);
    expect(suffixRes.headers.get("content-range")).toBe(`bytes ${mp4Size - 8}-${mp4Size - 1}/${mp4Size}`);
    expect(Buffer.from(await suffixRes.arrayBuffer()).toString("ascii")).toBe("TAIL_END");

    // Unsatisfiable Ranges -> 416 + Content-Range: bytes */<size>
    for (const badRange of [`bytes=${mp4Size}-`, "bytes=99999999-", "bytes=100-50"]) {
      const badRes = await fetch(streamUrl, { headers: { range: badRange } });
      expect(badRes.status).toBe(416);
      expect(badRes.headers.get("content-range")).toBe(`bytes */${mp4Size}`);
      expect(badRes.headers.get("x-content-type-options")).toBe("nosniff");
      expect(badRes.headers.get("content-security-policy")).toBe("default-src 'none'; sandbox");
    }

    // ?download=1 forces attachment + application/octet-stream even for safe video/mp4
    const downloadRes = await fetch(
      `${info.baseUrl}/api/v1/nodes/node_media/files/raw?path=${encodeURIComponent(mp4Path)}&download=1`,
      { headers },
    );
    expect(downloadRes.status).toBe(200);
    expect(downloadRes.headers.get("content-type")).toBe("application/octet-stream");
    expect(downloadRes.headers.get("content-disposition")).toBe('attachment; filename="movie.mp4"');

    // Audio whitelist (audio/mpeg) is served inline with Range support
    const mp3PreviewRes = await fetch(
      `${info.baseUrl}/api/v1/nodes/node_media/files/preview?path=${encodeURIComponent(mp3Path)}`,
      { headers },
    );
    expect(mp3PreviewRes.status).toBe(200);
    const mp3Preview = (await mp3PreviewRes.json()) as { kind: string; streamUrl?: string };
    expect(mp3Preview.kind).toBe("audio");
    expect(mp3Preview.streamUrl).toContain("mediaToken=");

    const mp3RawRes = await fetch(`${info.baseUrl}${mp3Preview.streamUrl}`, {
      headers: { range: "bytes=0-8" },
    });
    expect(mp3RawRes.status).toBe(206);
    expect(mp3RawRes.headers.get("content-type")).toBe("audio/mpeg");
    expect(mp3RawRes.headers.get("content-disposition")).toBe('inline; filename="podcast.mp3"');
    expect(Buffer.from(await mp3RawRes.arrayBuffer()).toString("ascii")).toBe("ID3-AUDIO");

    // Non-inline video format (.mkv) is forced to attachment + application/octet-stream
    const mkvRes = await fetch(
      `${info.baseUrl}/api/v1/nodes/node_media/files/raw?path=${encodeURIComponent(mkvPath)}`,
      { headers },
    );
    expect(mkvRes.status).toBe(200);
    expect(mkvRes.headers.get("content-type")).toBe("application/octet-stream");
    expect(mkvRes.headers.get("content-disposition")).toBe('attachment; filename="movie.mkv"');

    // Security: tampered path, expired token, or malformed token returns 401 without calling node RPC
    const callsBeforeTamper = calls.length;
    const tamperedPathRes = await fetch(
      `${info.baseUrl}/api/v1/nodes/node_media/files/raw?path=${encodeURIComponent(mp3Path)}&mediaToken=${encodeURIComponent(validMediaToken)}`,
    );
    expect(tamperedPathRes.status).toBe(401);

    const expiredTok = signFilePreviewMediaToken("any", "node_media", mp4Path, -5_000);
    const expiredRes = await fetch(
      `${info.baseUrl}/api/v1/nodes/node_media/files/raw?path=${encodeURIComponent(mp4Path)}&mediaToken=${encodeURIComponent(expiredTok)}`,
    );
    expect(expiredRes.status).toBe(401);

    const malformedRes = await fetch(
      `${info.baseUrl}/api/v1/nodes/node_media/files/raw?path=${encodeURIComponent(mp4Path)}&mediaToken=invalid-token`,
    );
    expect(malformedRes.status).toBe(401);
    expect(calls.length).toBe(callsBeforeTamper);

    // Security: spoofed x-nous-internal-relay-peer header on direct LAN (without internal secret)
    // must NOT be treated as a trusted relay request (keeps direct 2 MiB window)
    const spoofedRelayRes = await fetch(streamUrl, {
      headers: {
        range: "bytes=0-",
        [INTERNAL_RELAY_PEER_HEADER]: "peer_spoofed",
      },
    });
    expect(spoofedRelayRes.status).toBe(206);
    expect(spoofedRelayRes.headers.get("content-length")).toBe(String(FILE_RAW_STREAM_CHUNK_BYTES));
    expect((await spoofedRelayRes.arrayBuffer()).byteLength).toBe(FILE_RAW_STREAM_CHUNK_BYTES);
  });

  it("caps inline video artifact Range and unranged requests on /api/v1/artifacts/:id (2 MiB direct LAN, preserves HEAD full length and ?download=1 full download)", async () => {
    const { hub, info } = await startHub();
    const videoSize = FILE_RAW_STREAM_CHUNK_BYTES + 256 * 1024; // 2.25 MiB
    const videoBuf = Buffer.alloc(videoSize, 0x51);
    videoBuf.write("VID_HEAD", 0, "ascii");
    videoBuf.write("VID_TAIL", videoSize - 8, "ascii");

    const stored = hub.artifacts.put({ data: videoBuf, mimeType: "video/mp4" });
    const token = hub.artifacts.signToken(stored.id);
    const baseArtUrl = `${info.baseUrl}/api/v1/artifacts/${encodeURIComponent(stored.id)}?token=${encodeURIComponent(token)}`;

    // HEAD without Range returns 200 with full Content-Length
    const headRes = await fetch(baseArtUrl, { method: "HEAD" });
    expect(headRes.status).toBe(200);
    expect(headRes.headers.get("content-length")).toBe(String(videoSize));
    expect(headRes.headers.get("accept-ranges")).toBe("bytes");

    // Open-ended Range: bytes=0- capped at 2 MiB (direct LAN)
    const rangeRes = await fetch(baseArtUrl, { headers: { range: "bytes=0-" } });
    expect(rangeRes.status).toBe(206);
    expect(rangeRes.headers.get("content-range")).toBe(
      `bytes 0-${FILE_RAW_STREAM_CHUNK_BYTES - 1}/${videoSize}`,
    );
    expect(rangeRes.headers.get("content-length")).toBe(String(FILE_RAW_STREAM_CHUNK_BYTES));
    const rangeBody = Buffer.from(await rangeRes.arrayBuffer());
    expect(rangeBody.byteLength).toBe(FILE_RAW_STREAM_CHUNK_BYTES);
    expect(rangeBody.subarray(0, 8).toString("ascii")).toBe("VID_HEAD");

    // Unranged inline video GET > 2 MiB returns capped 206 Partial Content
    const unrangedRes = await fetch(baseArtUrl);
    expect(unrangedRes.status).toBe(206);
    expect(unrangedRes.headers.get("content-range")).toBe(
      `bytes 0-${FILE_RAW_STREAM_CHUNK_BYTES - 1}/${videoSize}`,
    );
    expect((await unrangedRes.arrayBuffer()).byteLength).toBe(FILE_RAW_STREAM_CHUNK_BYTES);

    // ?download=1 returns full 200 OK attachment without Range capping
    const downloadRes = await fetch(`${baseArtUrl}&download=1`);
    expect(downloadRes.status).toBe(200);
    expect(downloadRes.headers.get("content-disposition")).toContain("attachment");
    expect(downloadRes.headers.get("content-length")).toBe(String(videoSize));
    expect((await downloadRes.arrayBuffer()).byteLength).toBe(videoSize);

    // Verify relay default constant is strictly smaller than direct LAN constant
    expect(FILE_RAW_RELAY_STREAM_CHUNK_BYTES).toBe(512 * 1024);
    expect(FILE_RAW_RELAY_STREAM_CHUNK_BYTES).toBeLessThan(FILE_RAW_STREAM_CHUNK_BYTES);
  });
});
