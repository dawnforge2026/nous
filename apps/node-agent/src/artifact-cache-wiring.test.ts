import { createHash } from "node:crypto";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, utimesSync, writeFileSync } from "node:fs";
import { createServer } from "node:http";
import { createRequire } from "node:module";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { pathToFileURL } from "node:url";
import { afterEach, describe, expect, it } from "vitest";
import { HubServer } from "@nous/hub";
import { resolveDefaultArtifactCacheDir, resolveSandboxFilesystemConfig } from "@nous/node-runtimes";
import { buildAgyAcpLaunchConfig, resolveEffectiveSpawnArgs } from "@nous/provider-acp";
import { buildTurnSandboxSpec, NodeAgent } from "./node-agent.js";

const tempDirs: string[] = [];

function makeTempDir(prefix: string): string {
  const dir = mkdtempSync(join(tmpdir(), prefix));
  tempDirs.push(dir);
  return dir;
}

afterEach(() => {
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop()!;
    rmSync(dir, { recursive: true, force: true });
  }
});

describe("NodeAgent Artifact Cache Wiring, Sandbox allowReadDirs & Startup GC", () => {
  it("wires artifactCacheDir into OS sandbox allowReadDirs without adding it to agy acp --add-dir", () => {
    const fakeHome = makeTempDir("nous-na-art-sbx-");
    const profileRoot = join(fakeHome, ".nous-profiles", "work");
    const artifactCacheDir = resolveDefaultArtifactCacheDir(profileRoot);
    const cwd = join(fakeHome, "repo");
    const extraDocDir = join(fakeHome, "docs");
    mkdirSync(artifactCacheDir, { recursive: true });
    mkdirSync(cwd, { recursive: true });
    mkdirSync(extraDocDir, { recursive: true });

    const sandboxSpec = buildTurnSandboxSpec({
      cwd,
      additionalReadDirs: [extraDocDir],
      artifactCacheDir,
      profileRootDir: profileRoot,
    });

    expect(sandboxSpec.allowReadDirs).toContain(artifactCacheDir);
    expect(sandboxSpec.allowReadDirs).toContain(extraDocDir);
    expect(sandboxSpec.denyReadDirs).toContain(join(resolve(profileRoot), "secrets"));

    const resolvedFs = resolveSandboxFilesystemConfig(sandboxSpec, fakeHome);
    expect(resolvedFs.allowRead).toContain(resolve(artifactCacheDir));
    expect(resolvedFs.denyRead).toContain(resolve(join(profileRoot, "secrets")));

    // AGY ACP --add-dir MUST only receive explicit additionalReadDirs, NEVER the multi-session artifactCacheDir
    const agyConfig = buildAgyAcpLaunchConfig({
      executable: "agy",
      additionalReadDirs: [extraDocDir],
    });
    const spawnArgs = resolveEffectiveSpawnArgs(agyConfig, "L1", "auto_l1", [extraDocDir], {
      permissionMode: "auto_edit",
    });
    expect(spawnArgs).toContain("--add-dir");
    expect(spawnArgs).toContain(resolve(extraDocDir));
    expect(spawnArgs).not.toContain(resolve(artifactCacheDir));
  });

  it("runs startup TTL GC and materializes non-image artifacts under NodeAgent artifactCacheDir during a real Hub->NodeAgent->ACP turn", async () => {
    const dir = makeTempDir("nous-na-art-e2e-");
    const profileRoot = join(dir, "profile-work");
    const artifactCacheDir = resolveDefaultArtifactCacheDir(profileRoot);
    const workspace = join(dir, "repo");
    mkdirSync(workspace, { recursive: true });

    // Pre-seed one expired cached artifact so startup GC removes it
    const staleDir = join(artifactCacheDir, "sess_stale");
    mkdirSync(staleDir, { recursive: true });
    const staleFile = join(staleDir, "art_old-stale.pdf");
    writeFileSync(staleFile, "old-bytes");
    const staleDate = new Date(Date.now() - 48 * 60 * 60 * 1000);
    utimesSync(staleFile, staleDate, staleDate);

    // Prepare a real PDF artifact served over local HTTP
    const pdfBytes = Buffer.from("%PDF-1.7 node-agent materialized test document");
    const pdfSha = createHash("sha256").update(pdfBytes).digest("hex");
    const artServer = createServer((req, res) => {
      if (req.url?.startsWith("/spec.pdf")) {
        res.writeHead(200, { "content-type": "application/pdf" });
        res.end(pdfBytes);
        return;
      }
      res.writeHead(404);
      res.end();
    });
    await new Promise<void>((r) => artServer.listen(0, "127.0.0.1", () => r()));
    const artAddr = artServer.address() as { port: number };

    // Mock ACP provider that echoes received prompt blocks as JSON
    const req = createRequire(import.meta.url);
    const sdkUrl = pathToFileURL(req.resolve("@agentclientprotocol/sdk")).href;
    const mockAgent = join(dir, "echo-blocks-agent.mjs");
    writeFileSync(
      mockAgent,
      `
import * as acp from ${JSON.stringify(sdkUrl)};
import { Readable, Writable } from "node:stream";

const stream = acp.ndJsonStream(
  Writable.toWeb(process.stdout),
  Readable.toWeb(process.stdin),
);

await acp
  .agent({ name: "echo-blocks-agent", version: "1.0.0" })
  .onRequest(acp.methods.agent.initialize, async () => ({
    protocolVersion: acp.PROTOCOL_VERSION,
    agentCapabilities: { promptCapabilities: { image: true } },
    agentInfo: { name: "echo-blocks-agent", version: "1.0.0" },
  }))
  .onRequest(acp.methods.agent.session.new, async () => ({ sessionId: "sess_mock_art" }))
  .onRequest(acp.methods.agent.session.prompt, async (ctx) => {
    await ctx.client.notify(acp.methods.client.session.update, {
      sessionId: ctx.params.sessionId,
      update: {
        sessionUpdate: "agent_message_chunk",
        content: { type: "text", text: JSON.stringify({ blocks: ctx.params.prompt }) },
      },
    });
    return { stopReason: "end_turn" };
  })
  .connect(stream).closed;
`,
      "utf-8",
    );

    const hub = new HubServer({
      dbPath: join(dir, "hub.sqlite"),
      artifactDir: join(dir, "hub-artifacts"),
      knowledgeDir: join(dir, "knowledge"),
      apiToken: "test-token",
      outboxPollMs: 40,
    });
    await hub.start();

    const node = new NodeAgent({
      nodeId: "node-art-1",
      hubWsUrl: hub.wsNodeUrl,
      keyDir: join(dir, "keys"),
      profileRootDir: profileRoot,
      artifactCacheDir,
      allowedRoots: [workspace],
      probeProvidersOnStartup: false,
      prewarmProvidersOnStartup: false,
      providers: [
        {
          id: "claude-acp",
          command: process.execPath,
          args: [mockAgent],
          initializeTimeoutMs: 10_000,
        },
      ],
    });

    try {
      await node.start(10_000);
      // Startup GC evicted the 48h-old stale file
      expect(existsSync(staleFile)).toBe(false);
      expect(node.artifactCachePath).toBe(resolve(artifactCacheDir));

      const bot = hub.orchestrator.createBot({
        name: "artifact-test-bot",
        defaultNodeId: "node-art-1",
        defaultProvider: "claude-acp",
        defaultModel: "claude-sonnet-4-5",
        permissionPolicy: "L1",
        homeDir: workspace,
      });
      const sess = hub.orchestrator.createSession({ botId: bot.id });

      const turnRes = await fetch(`${hub.baseUrl}/api/v1/sessions/${sess.id}/turns`, {
        method: "POST",
        headers: {
          authorization: "Bearer test-token",
          "content-type": "application/json",
        },
        body: JSON.stringify({
          userPrompt: "Read the attached PDF",
          cwd: workspace,
          artifacts: [
            {
              artifactId: "art_pdf_e2e",
              mime: "application/pdf",
              byteSize: pdfBytes.byteLength,
              sha256: pdfSha,
              filename: "design-spec.pdf",
              downloadUrl: `http://127.0.0.1:${artAddr.port}/spec.pdf?token=secret_e2e_tok`,
            },
          ],
        }),
      });
      expect(turnRes.status).toBe(202);

      // Wait for assistant_final event from Hub
      let finalText = "";
      const deadline = Date.now() + 15_000;
      while (Date.now() < deadline) {
        const evts = hub.orchestrator.listSessionEvents(sess.id);
        const doneEv = evts.find((e) => e.kind === "assistant_final");
        if (doneEv) {
          const payload = doneEv.payload as { text?: string; finalText?: string } | undefined;
          finalText = payload?.text ?? payload?.finalText ?? "";
          break;
        }
        await new Promise((r) => setTimeout(r, 50));
      }

      expect(finalText).toBeTruthy();
      const parsed = JSON.parse(finalText) as {
        blocks: Array<{ type: string; text?: string; name?: string }>;
      };
      const attachmentBlock = parsed.blocks.find(
        (b) => b.type === "text" && b.text?.includes("[Attached File (Materialized Locally)]"),
      );
      expect(attachmentBlock?.text).toBeTruthy();
      expect(attachmentBlock!.text).toContain("design-spec.pdf");
      expect(attachmentBlock!.text).not.toContain("secret_e2e_tok");

      const pathMatch = /- localPath:\s*(.+)/.exec(attachmentBlock!.text!);
      expect(pathMatch?.[1]).toBeTruthy();
      const materializedPath = pathMatch![1]!.trim();
      const canonicalCacheDir = realpathSync(artifactCacheDir);
      expect(materializedPath.toLowerCase().startsWith(canonicalCacheDir.toLowerCase())).toBe(true);
      expect(existsSync(materializedPath)).toBe(true);
      expect(readFileSync(materializedPath).equals(pdfBytes)).toBe(true);
    } finally {
      await node.stop();
      await hub.stop();
      await new Promise<void>((r) => artServer.close(() => r()));
    }
  }, 30_000);
});
