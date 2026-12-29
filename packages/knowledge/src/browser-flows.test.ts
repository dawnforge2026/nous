import { existsSync, mkdirSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { KnowledgeGuardError, KnowledgeRegistry } from "./index.js";

describe("KnowledgeRegistry BrowserFlow storage (browser-flows/<slug>.json)", () => {
  const dirs: string[] = [];

  const makeRepo = async () => {
    const dir = join(
      tmpdir(),
      `nous-kb-flows-${Date.now()}-${Math.random().toString(36).slice(2, 8)}`,
    );
    mkdirSync(dir, { recursive: true });
    dirs.push(dir);
    const repo = new KnowledgeRegistry(dir, { includeDefaultExternalSkills: false });
    await repo.init();
    return { dir, repo };
  };

  afterEach(() => {
    for (const dir of dirs.splice(0)) {
      rmSync(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 });
    }
  });

  const sampleFlow = {
    slug: "filter-dashboard",
    name: "Filter Dashboard",
    description: "Parameterized generic dashboard filter flow",
    allowedDomains: ["127.0.0.1"],
    inputs: [{ key: "q", label: "Query", type: "string" as const, required: true }],
    steps: [
      { op: "open" as const, url: "http://127.0.0.1:8080/" },
      { op: "fill" as const, locators: ["#search-input"], value: "{{inputs.q}}" },
      { op: "click" as const, locators: ["#filter-submit"] },
    ],
    assertions: [{ type: "url_contains" as const, value: "127.0.0.1" }],
    tags: ["generic"],
  };

  it("supports save, list, get, update, and delete with clean Git commits", async () => {
    const { dir, repo } = await makeRepo();
    expect(repo.listBrowserFlows()).toEqual([]);
    expect(repo.getBrowserFlow("filter-dashboard")).toBeNull();

    const saved = await repo.saveBrowserFlow(sampleFlow);
    expect(saved.changed).toBe(true);
    expect(saved.path).toBe("browser-flows/filter-dashboard.json");
    expect(saved.commitOid).toMatch(/^[0-9a-f]{40}$/);
    expect(existsSync(join(dir, "browser-flows", "filter-dashboard.json"))).toBe(true);

    const listed = repo.listBrowserFlows();
    expect(listed).toHaveLength(1);
    expect(listed[0]?.slug).toBe("filter-dashboard");
    expect(listed[0]?.version).toBe(1);

    const loaded = repo.getBrowserFlow("filter-dashboard");
    expect(loaded?.name).toBe("Filter Dashboard");
    expect(loaded?.steps).toHaveLength(3);

    // Idempotent save produces changed=false
    const resaved = await repo.saveBrowserFlow(sampleFlow);
    expect(resaved.changed).toBe(false);

    // Update bumps version cleanly
    const updated = await repo.saveBrowserFlow({
      ...sampleFlow,
      version: 2,
      selfHealCount: 1,
    });
    expect(updated.changed).toBe(true);
    expect(repo.getBrowserFlow("filter-dashboard")?.version).toBe(2);
    expect(repo.getBrowserFlow("filter-dashboard")?.selfHealCount).toBe(1);

    // Delete removes file and commits
    const deleted = await repo.deleteBrowserFlow("filter-dashboard");
    expect(deleted.deleted).toBe(true);
    expect(repo.getBrowserFlow("filter-dashboard")).toBeNull();
    expect(repo.listBrowserFlows()).toEqual([]);
    expect(existsSync(join(dir, "browser-flows", "filter-dashboard.json"))).toBe(false);
  });

  it("rejects path traversal slugs and ephemeral @eN refs", async () => {
    const { repo } = await makeRepo();

    expect(() => repo.getBrowserFlow("../etc/passwd")).toThrow(KnowledgeGuardError);
    await expect(
      repo.saveBrowserFlow({ ...sampleFlow, slug: "../escape" }),
    ).rejects.toThrow(KnowledgeGuardError);
    await expect(repo.deleteBrowserFlow("sub/dir")).rejects.toThrow(KnowledgeGuardError);

    await expect(
      repo.saveBrowserFlow({
        ...sampleFlow,
        steps: [{ op: "click", locators: ["@e4"] }],
      }),
    ).rejects.toThrow(KnowledgeGuardError);
  });

  it("strictly enforces assertNoSecrets across all flow fields (API keys, Bearer, JWT, cookies)", async () => {
    const { dir, repo } = await makeRepo();

    const syntheticGhToken = ["ghp", "1234567890abcdef1234567890abcdef1234"].join("_");
    const syntheticAnthropicKey = ["sk-ant-api03", "abcdefghijklmnopqrstuvwxyz0123456789"].join("-");
    const secretPayloads = [
      { ...sampleFlow, description: `uses token ${syntheticGhToken}` },
      {
        ...sampleFlow,
        steps: [
          {
            op: "fill" as const,
            locators: ["#api-key"],
            value: syntheticAnthropicKey,
          },
        ],
      },
      {
        ...sampleFlow,
        steps: [
          {
            op: "fill" as const,
            locators: ["#auth"],
            value: "Bearer super_secret_token_value_1234567890",
          },
        ],
      },
      {
        ...sampleFlow,
        steps: [
          {
            op: "fill" as const,
            locators: ["#jwt"],
            value:
              "eyJhbGciOiJIUzI1NiIsInR5cCI6IkpXVCJ9.eyJzdWIiOiIxMjM0NTY3ODkwIn0.dozjgNryP4J3jVmNHl0w5N_XgL0n3I9PlFUP0THsR8U",
          },
        ],
      },
      {
        ...sampleFlow,
        description: "Cookie: session_id=supersecretcookievalue12345",
      },
    ];

    for (const payload of secretPayloads) {
      await expect(repo.saveBrowserFlow(payload)).rejects.toThrow(KnowledgeGuardError);
    }

    expect(existsSync(join(dir, "browser-flows", "filter-dashboard.json"))).toBe(false);
    expect(repo.listBrowserFlows()).toEqual([]);
  });
});
