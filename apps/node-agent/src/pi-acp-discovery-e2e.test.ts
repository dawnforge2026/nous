import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { HubServer } from "@nous/hub";
import type { ProviderCatalogEntry } from "@nous/protocol";
import { NodeAgent } from "./node-agent.js";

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

describe("Node -> Hub pi-acp model discovery (zero secret leakage + dynamic heartbeat refresh)", () => {
  it("discovers models from isolated piAgentDir/models.json, merges into /api/v1/providers/models, refreshes on heartbeat, and never leaks auth.json/apiKey/baseUrl/headers", async () => {
    const root = makeTempDir("nous-pi-discovery-e2e-");
    const piDir = join(root, "profile", "providers", "pi");
    mkdirSync(piDir, { recursive: true });

    const authSecret = "sk-AUTH-JSON-SECRET-DO-NOT-LEAK";
    const modelsApiKey = "sk-MODELS-JSON-SECRET-DO-NOT-LEAK";
    const secretBaseUrl = "https://private-llm-gateway.example.invalid/v1";
    const secretHeader = "Bearer super-secret-gateway-header";

    writeFileSync(
      join(piDir, "auth.json"),
      JSON.stringify({ "corp-gw": { type: "api_key", key: authSecret } }),
      "utf-8",
    );
    writeFileSync(
      join(piDir, "models.json"),
      JSON.stringify({
        providers: {
          "corp-gw": {
            baseUrl: secretBaseUrl,
            apiKey: modelsApiKey,
            headers: { Authorization: secretHeader },
            models: [
              { id: "qwen-max", name: "Qwen Max", contextWindow: 131_072 },
              { id: "deepseek-r1", name: "DeepSeek R1", contextWindow: 65_536 },
            ],
          },
        },
      }),
      "utf-8",
    );

    const apiToken = "nous_pi_discovery_test_token";
    const hub = new HubServer({
      host: "127.0.0.1",
      port: 0,
      dbPath: join(root, "hub.sqlite"),
      artifactDir: join(root, "artifacts"),
      knowledgeDir: join(root, "knowledge"),
      apiToken,
    });
    const info = await hub.start();

    const agent = new NodeAgent({
      nodeId: "node-pi-test",
      name: "pi-workstation",
      hubWsUrl: info.localWsNodeUrl,
      enrollToken: apiToken,
      keyDir: join(root, "keys"),
      allowedRoots: [root],
      heartbeatIntervalMs: 150,
      providers: [
        {
          id: "pi-acp",
          command: process.execPath,
          args: ["-e", "process.exit(0)", "--agent-dir", piDir],
          extraEnv: { PI_CODING_AGENT_DIR: piDir, PI_SKIP_VERSION_CHECK: "1" },
          sandboxAllowWriteDirs: [piDir],
          cliBypassArgs: ["--bypass-permissions"],
        },
      ],
    });

    try {
      await agent.start();
      const headers = { Authorization: `Bearer ${apiToken}` };

      // 1. Verify GET /api/v1/nodes carries sanitized capabilities.providerModels["pi-acp"]
      const nodesRes = await fetch(`${info.baseUrl}/api/v1/nodes`, { headers });
      expect(nodesRes.status).toBe(200);
      const nodesText = await nodesRes.text();
      expect(nodesText).not.toContain(authSecret);
      expect(nodesText).not.toContain(modelsApiKey);
      expect(nodesText).not.toContain(secretBaseUrl);
      expect(nodesText).not.toContain(secretHeader);

      const nodesJson = JSON.parse(nodesText) as {
        nodes: Array<{
          id: string;
          capabilities: {
            acpProviders: string[];
            providerModels?: Record<string, Array<{ id: string; label: string; contextWindowTokens?: number }>>;
          };
        }>;
      };
      const node = nodesJson.nodes.find((n) => n.id === "node-pi-test");
      expect(node?.capabilities.acpProviders).toContain("pi-acp");
      expect(node?.capabilities.providerModels?.["pi-acp"]).toEqual([
        { id: "corp-gw/qwen-max", label: "Qwen Max (corp-gw)", contextWindowTokens: 131_072 },
        { id: "corp-gw/deepseek-r1", label: "DeepSeek R1 (corp-gw)", contextWindowTokens: 65_536 },
      ]);

      // 2. Verify GET /api/v1/providers/models merges pi-acp cleanly with zero secret leakage
      const catalogRes = await fetch(`${info.baseUrl}/api/v1/providers/models`, { headers });
      expect(catalogRes.status).toBe(200);
      const catalogText = await catalogRes.text();
      expect(catalogText).not.toContain(authSecret);
      expect(catalogText).not.toContain(modelsApiKey);
      expect(catalogText).not.toContain(secretBaseUrl);
      expect(catalogText).not.toContain(secretHeader);

      const catalogJson = JSON.parse(catalogText) as { providers: ProviderCatalogEntry[] };
      const piEntry = catalogJson.providers.find((p) => p.id === "pi-acp");
      expect(piEntry).toBeDefined();
      expect(piEntry?.label).toBe("Pi (ACP)");
      expect(piEntry?.defaultModel).toBe("corp-gw/qwen-max");
      expect(piEntry?.availableOnNodes).toEqual(["node-pi-test"]);
      expect(piEntry?.models).toEqual([
        { id: "corp-gw/qwen-max", label: "Qwen Max (corp-gw)", contextWindowTokens: 131_072 },
        { id: "corp-gw/deepseek-r1", label: "DeepSeek R1 (corp-gw)", contextWindowTokens: 65_536 },
      ]);

      // 3. Verify creating a Bot with provider pi-acp works cleanly
      const createBotRes = await fetch(`${info.baseUrl}/api/v1/bots`, {
        method: "POST",
        headers: { ...headers, "Content-Type": "application/json" },
        body: JSON.stringify({
          name: "pi-coder",
          defaultNodeId: "node-pi-test",
          defaultProvider: "pi-acp",
          defaultModel: "corp-gw/qwen-max",
          homeDir: root,
        }),
      });
      expect(createBotRes.status).toBe(201);

      // 4. Live models.json update propagates automatically on next heartbeat
      writeFileSync(
        join(piDir, "models.json"),
        JSON.stringify({
          providers: {
            "corp-gw": {
              baseUrl: secretBaseUrl,
              apiKey: modelsApiKey,
              models: [
                { id: "qwen-max", name: "Qwen Max", contextWindow: 131_072 },
                { id: "llama-4-maverick", name: "Llama 4 Maverick", contextWindow: 256_000 },
              ],
            },
          },
        }),
        "utf-8",
      );

      const deadline = Date.now() + 4_000;
      let refreshedPi: ProviderCatalogEntry | undefined;
      while (Date.now() < deadline) {
        const res = await fetch(`${info.baseUrl}/api/v1/providers/models`, { headers });
        const json = (await res.json()) as { providers: ProviderCatalogEntry[] };
        refreshedPi = json.providers.find((p) => p.id === "pi-acp");
        if (refreshedPi?.models.some((m) => m.id === "corp-gw/llama-4-maverick")) {
          break;
        }
        await new Promise((r) => setTimeout(r, 80));
      }
      expect(refreshedPi?.models.some((m) => m.id === "corp-gw/llama-4-maverick")).toBe(true);
    } finally {
      await agent.stop();
      await hub.stop();
    }
  }, 20_000);
});
