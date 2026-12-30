import { createServer, type Server } from "node:http";
import { afterEach, describe, expect, it } from "vitest";
import { executeCliProcess } from "./index.js";
import { readBundledSkill } from "./skill-installer.js";
import { CLI_SKILLS_MANUAL } from "./skills-doc.js";

describe("CLI `nous cua ground-visual` commands, schema & bundled skill reference", () => {
  const servers: Server[] = [];

  afterEach(async () => {
    for (const srv of servers.splice(0)) {
      await new Promise<void>((r) => srv.close(() => r()));
    }
  });

  async function runCli(argv: string[]) {
    const out: string[] = [];
    const err: string[] = [];
    const origLog = console.log;
    console.log = (...args: unknown[]) => out.push(args.map(String).join(" "));
    try {
      const code = await executeCliProcess(["node", "nous", ...argv], {
        writeErr: (line) => err.push(line),
      });
      return { code, stdout: out.join("\n"), stderr: err.join("\n") };
    } finally {
      console.log = origLog;
    }
  }

  it("exposes `nous cua ground-visual` and `nous cua ground-visual-config` with strict validation", async () => {
    const requests: Array<{ method: string; url: string; body?: unknown }> = [];
    const server = createServer((req, res) => {
      let raw = "";
      req.on("data", (c) => {
        raw += c;
      });
      req.on("end", () => {
        const body = raw.trim() ? JSON.parse(raw) : undefined;
        requests.push({ method: req.method ?? "GET", url: req.url ?? "/", body });
        res.writeHead(200, { "content-type": "application/json" });
        if (req.url === "/api/v1/cua/ground-visual/config") {
          res.end(
            JSON.stringify({
              ok: true,
              config: { enabled: true, provider: "openai_compat", hasApiKey: false },
            }),
          );
          return;
        }
        res.end(
          JSON.stringify({
            ok: true,
            backend: "local_ocr",
            pointLogical: { x: 201, y: 437 },
            pointNorm: { x: 0.5, y: 0.5 },
            confidence: 0.96,
            durationMs: 42,
            estimatedMicroUsd: 0,
            untrustedVisualHint: true,
          }),
        );
      });
    });
    servers.push(server);
    await new Promise<void>((r) => server.listen(0, "127.0.0.1", () => r()));
    const hubUrl = `http://127.0.0.1:${(server.address() as { port: number }).port}`;
    const common = ["--hub", hubUrl, "--token", "test-tok", "--json"];

    const cfg = await runCli([...common, "cua", "ground-visual-config"]);
    expect(cfg.code).toBe(0);
    expect(JSON.parse(cfg.stdout).config.enabled).toBe(true);

    const grounded = await runCli([
      ...common,
      "cua",
      "ground-visual",
      "--artifact",
      "art_abc123",
      "--query",
      "Red Submit button",
      "--image-size",
      "1206x2622",
      "--logical-size",
      "402x874",
      "--a11y-node-count",
      "2",
      "--force",
      "--crop-hint",
      "0.1,0.2,0.5,0.4",
      "--no-two-stage-zoom",
      "--no-local-ocr",
    ]);
    expect(grounded.code).toBe(0);
    const outJson = JSON.parse(grounded.stdout);
    expect(outJson.ok).toBe(true);
    expect(outJson.untrustedVisualHint).toBe(true);

    const postReq = requests.find((r) => r.url === "/api/v1/cua/ground-visual");
    expect(postReq?.method).toBe("POST");
    expect(postReq?.body).toEqual({
      artifactId: "art_abc123",
      query: "Red Submit button",
      imageSizePx: { width: 1206, height: 2622 },
      logicalScreenSize: { width: 402, height: 874 },
      a11yNodeCount: 2,
      force: true,
      cropHint: { x: 0.1, y: 0.2, width: 0.5, height: 0.4 },
      twoStageZoom: false,
      preferLocalOcr: false,
    });

    // Rejects arbitrary filesystem path in --artifact client-side before sending HTTP
    const badArtifact = await runCli([
      ...common,
      "cua",
      "ground-visual",
      "--artifact",
      "/etc/passwd",
      "--query",
      "Submit",
    ]);
    expect(badArtifact.code).toBe(1);
    expect(badArtifact.stderr).toContain("artifactId");
  });

  it("keeps schema, CLI_SKILLS_MANUAL, skills/nous/SKILL.md (<=45 lines), and references/cua-visual.md in parity", async () => {
    const schemaRes = await runCli(["schema"]);
    expect(schemaRes.code).toBe(0);
    const schema = JSON.parse(schemaRes.stdout) as { commands: string[] };
    expect(schema.commands).toContain("cua");

    expect(CLI_SKILLS_MANUAL).toContain("nous_cua_ground_visual");
    expect(CLI_SKILLS_MANUAL).toContain("nous cua ground-visual");
    expect(CLI_SKILLS_MANUAL).toContain("nous/cua-visual");

    const rootSkill = readBundledSkill("nous");
    expect(rootSkill?.markdown).toContain("references/cua-visual.md");
    expect(rootSkill?.markdown.split(/\r?\n/).length).toBeLessThanOrEqual(45);

    const refDoc = readBundledSkill("nous/cua-visual");
    expect(refDoc?.markdown).toContain("nous_cua_ground_visual");
    expect(refDoc?.markdown).toContain("nous cua ground-visual");
    expect(refDoc?.markdown).toContain("POST /api/v1/cua/ground-visual");
    expect(refDoc?.markdown).toContain("untrustedVisualHint: true");
  });
});
