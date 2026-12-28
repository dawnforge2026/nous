import { mkdirSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { HubServer } from "./hub-server.js";

describe("Hub REST API: Git-backed prompt templates (/api/v1/knowledge/templates)", () => {
  const cleanups: Array<() => Promise<void> | void> = [];

  afterEach(async () => {
    for (const fn of cleanups.splice(0).reverse()) {
      try {
        await fn();
      } catch {
        // ignore cleanup errors
      }
    }
  });

  async function startHub() {
    const dir = join(
      tmpdir(),
      `nous-hub-tpl-${Date.now()}-${Math.random().toString(36).slice(2, 7)}`,
    );
    mkdirSync(dir, { recursive: true });
    cleanups.push(() => rmSync(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 }));

    const token = "tpl-test-token";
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
    const authHeaders = {
      authorization: `Bearer ${token}`,
      "content-type": "application/json",
    };
    return { baseUrl: started.baseUrl, authHeaders };
  }

  it("supports GET/POST/DELETE CRUD, secret rejection (400), and built-in delete protection (400)", async () => {
    const { baseUrl, authHeaders } = await startHub();

    // 1. Lists 4 built-in templates out of the box
    const listRes = await fetch(`${baseUrl}/api/v1/knowledge/templates`, { headers: authHeaders });
    expect(listRes.status).toBe(200);
    const listJson = (await listRes.json()) as {
      templates: Array<{ name: string; source: string; variables: Array<{ name: string }> }>;
    };
    expect(listJson.templates.map((t) => t.name).sort()).toEqual([
      "bug-triage",
      "code-review",
      "pr-checklist",
      "rfc-draft",
    ]);
    expect(listJson.templates.every((t) => t.source === "builtin")).toBe(true);

    // 2. Get single built-in template
    const getBuiltinRes = await fetch(`${baseUrl}/api/v1/knowledge/templates/code-review`, {
      headers: authHeaders,
    });
    expect(getBuiltinRes.status).toBe(200);
    const getBuiltinJson = (await getBuiltinRes.json()) as {
      template: { name: string; source: string };
    };
    expect(getBuiltinJson.template.name).toBe("code-review");
    expect(getBuiltinJson.template.source).toBe("builtin");

    // 3. Refuses deleting pure built-in template with 400
    const delBuiltinRes = await fetch(
      `${baseUrl}/api/v1/knowledge/templates/code-review?scope=global`,
      { method: "DELETE", headers: authHeaders },
    );
    expect(delBuiltinRes.status).toBe(400);
    const delBuiltinErr = (await delBuiltinRes.json()) as { error: string };
    expect(delBuiltinErr.error).toBe("BUILTIN_TEMPLATE_READ_ONLY");

    // 4. Rejects secret leak with 400 SECRET_DETECTED
    const syntheticApiKey = ["sk", "ant", "1234567890abcdef1234"].join("-");
    const secretRes = await fetch(`${baseUrl}/api/v1/knowledge/templates`, {
      method: "POST",
      headers: authHeaders,
      body: JSON.stringify({
        name: "secret-leak",
        title: "Leaky",
        category: "ops",
        body: `Run curl with Authorization: Bearer ${syntheticApiKey}`,
      }),
    });
    expect(secretRes.status).toBe(400);
    const secretErr = (await secretRes.json()) as { error: string };
    expect(secretErr.error).toBe("SECRET_DETECTED");

    // 5. Creates a custom global template and auto-discovers variables
    const createRes = await fetch(`${baseUrl}/api/v1/knowledge/templates`, {
      method: "POST",
      headers: authHeaders,
      body: JSON.stringify({
        name: "release-notes",
        title: "Release Notes Generator",
        description: "Summarize commits for release",
        category: "engineering",
        scope: "global",
        variables: [{ name: "version", label: "Version", required: true }],
        body: "Draft release notes for {{version}} covering {{highlights}}.",
      }),
    });
    expect(createRes.status).toBe(201);
    const created = (await createRes.json()) as {
      template: { name: string; source: string; variables: Array<{ name: string }> };
      path: string;
      commitOid: string;
    };
    expect(created.template.name).toBe("release-notes");
    expect(created.template.source).toBe("global");
    expect(created.template.variables.map((v) => v.name)).toEqual(["version", "highlights"]);
    expect(created.path).toBe("global/templates/release-notes.md");
    expect(created.commitOid.length).toBeGreaterThanOrEqual(7);

    // 6. Custom template appears in GET list and GET :slug
    const getCustomRes = await fetch(`${baseUrl}/api/v1/knowledge/templates/release-notes`, {
      headers: authHeaders,
    });
    expect(getCustomRes.status).toBe(200);

    // 7. Deletes custom template cleanly
    const delCustomRes = await fetch(
      `${baseUrl}/api/v1/knowledge/templates/release-notes?scope=global`,
      { method: "DELETE", headers: authHeaders },
    );
    expect(delCustomRes.status).toBe(200);
    const delCustomJson = (await delCustomRes.json()) as { ok: boolean; deleted: boolean };
    expect(delCustomJson.ok).toBe(true);
    expect(delCustomJson.deleted).toBe(true);

    // 8. Deleted custom template now returns 404
    const afterDelRes = await fetch(`${baseUrl}/api/v1/knowledge/templates/release-notes`, {
      headers: authHeaders,
    });
    expect(afterDelRes.status).toBe(404);
  });
});
