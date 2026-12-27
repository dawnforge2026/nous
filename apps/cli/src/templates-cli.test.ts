import { mkdirSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import { HubServer } from "@nous/hub";
import { buildCli } from "./index.js";

describe("CLI: nous templates list|show|create|render|delete", () => {
  const cleanups: Array<() => Promise<void> | void> = [];

  afterEach(async () => {
    vi.restoreAllMocks();
    for (const fn of cleanups.splice(0).reverse()) {
      try {
        await fn();
      } catch {
        // ignore cleanup errors
      }
    }
  });

  async function runCliJson(args: string[]): Promise<unknown> {
    const logs: string[] = [];
    const spy = vi.spyOn(console, "log").mockImplementation((...parts: unknown[]) => {
      logs.push(parts.map((p) => String(p)).join(" "));
    });
    try {
      const cli = buildCli();
      cli.exitOverride();
      await cli.parseAsync(["node", "nous", ...args]);
    } finally {
      spy.mockRestore();
    }
    return JSON.parse(logs.join("\n"));
  }

  it("lists built-in templates, creates, shows, renders, and deletes custom templates via --json", async () => {
    const dir = join(
      tmpdir(),
      `nous-cli-tpl-${Date.now()}-${Math.random().toString(36).slice(2, 7)}`,
    );
    mkdirSync(dir, { recursive: true });
    cleanups.push(() => rmSync(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 }));

    const token = "cli-tpl-token";
    const hub = new HubServer({
      host: "127.0.0.1",
      port: 0,
      dbPath: join(dir, "hub.sqlite"),
      artifactDir: join(dir, "artifacts"),
      knowledgeDir: join(dir, "knowledge"),
      apiToken: token,
      allowAutoEnroll: true,
      requireNodeEnrollToken: false,
      outboxPollMs: 50,
      cronTickMs: 60_000,
      nodePingIntervalMs: 0,
      uiPingIntervalMs: 0,
      artifactPruneIntervalMs: 0,
      browserLeaseSweepIntervalMs: 0,
    });
    const started = await hub.start();
    cleanups.push(() => hub.stop());

    const baseArgs = ["--hub", started.baseUrl, "--token", token, "--json"];

    const listRes = (await runCliJson([...baseArgs, "templates", "list"])) as {
      templates: Array<{ name: string; source: string }>;
    };
    expect(listRes.templates.map((t) => t.name).sort()).toEqual([
      "bug-triage",
      "code-review",
      "pr-checklist",
      "rfc-draft",
    ]);

    const createRes = (await runCliJson([
      ...baseArgs,
      "templates",
      "create",
      "--name",
      "deploy-check",
      "--title",
      "Deploy Check",
      "--category",
      "ops",
      "--var",
      "service::required",
      "--var",
      "env:staging",
      "--body",
      "Verify {{service}} on {{env}} before rollout.",
    ])) as { template: { name: string; source: string }; path: string };
    expect(createRes.template.name).toBe("deploy-check");
    expect(createRes.template.source).toBe("global");

    const showRes = (await runCliJson([...baseArgs, "templates", "show", "deploy-check"])) as {
      template: { name: string; title: string };
    };
    expect(showRes.template.title).toBe("Deploy Check");

    const renderRes = (await runCliJson([
      ...baseArgs,
      "templates",
      "render",
      "deploy-check",
      "--var",
      "service=api-gateway",
    ])) as { rendered: string; missingRequired: string[] };
    expect(renderRes.missingRequired).toEqual([]);
    expect(renderRes.rendered).toBe("Verify api-gateway on staging before rollout.");

    const delRes = (await runCliJson([
      ...baseArgs,
      "templates",
      "delete",
      "deploy-check",
      "--scope",
      "global",
    ])) as { ok: boolean; deleted: boolean };
    expect(delRes.ok).toBe(true);
    expect(delRes.deleted).toBe(true);
  });
});
