import { mkdtempSync, realpathSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import type { DesktopCuaFlowInput } from "@nous/protocol";
import { KnowledgeGuardError, KnowledgeRegistry } from "./index.js";

const tempDirs: string[] = [];

function makeTempKnowledgeDir(prefix = "nous-desktop-flows-"): string {
  const dir = realpathSync(mkdtempSync(join(tmpdir(), prefix)));
  tempDirs.push(dir);
  return dir;
}

function makeSampleFlow(overrides: Partial<DesktopCuaFlowInput> = {}): DesktopCuaFlowInput {
  return {
    slug: "quick-search",
    version: 1,
    title: "Quick Search Flow",
    description: "Search and submit in sample desktop app",
    appId: "com.example.benchapp",
    platform: "darwin",
    inputs: [{ key: "query", type: "string", required: true }],
    steps: [
      {
        id: "step_1_click",
        op: "click",
        locators: [
          { strategy: "role_name", role: "button", name: "Search" },
          { strategy: "path_roles", rolePath: ["window", "toolbar", "button"] },
        ],
      },
      {
        id: "step_2_type",
        op: "type_text",
        locators: [{ strategy: "role_name", role: "text_field", name: "Query" }],
        value: "{{inputs.query}}",
      },
      {
        id: "step_3_submit",
        op: "click",
        locators: [{ strategy: "role_name", role: "button", name: "Submit" }],
      },
    ],
    assertions: [
      {
        kind: "element_visible",
        locators: [{ strategy: "role_name", role: "button", name: "Submit" }],
      },
    ],
    ...overrides,
  };
}

afterEach(() => {
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop()!;
    rmSync(dir, { recursive: true, force: true });
  }
});

describe("KnowledgeRegistry Desktop CUA Flows (`desktop-flows/<slug>.json`)", () => {
  it("supports CRUD lifecycle with Git commits under desktop-flows/<slug>.json", async () => {
    const dir = makeTempKnowledgeDir();
    const repo = new KnowledgeRegistry(dir, { includeDefaultExternalSkills: false });
    await repo.init();

    expect(repo.listDesktopFlows()).toEqual([]);
    expect(repo.getDesktopFlow("quick-search")).toBeNull();

    const saved = await repo.saveDesktopFlow(makeSampleFlow());
    expect(saved.path).toBe("desktop-flows/quick-search.json");
    expect(saved.changed).toBe(true);
    expect(saved.commitOid).toMatch(/^[0-9a-f]{40}$/);
    expect(saved.flow.slug).toBe("quick-search");
    expect(saved.flow.version).toBe(1);

    const listed = repo.listDesktopFlows();
    expect(listed).toHaveLength(1);
    expect(listed[0]?.slug).toBe("quick-search");
    expect(listed[0]?.path).toBe("desktop-flows/quick-search.json");

    const fetched = repo.getDesktopFlow("quick-search");
    expect(fetched).not.toBeNull();
    expect(fetched?.steps).toHaveLength(3);

    // Update with optimistic expectedVersion=1 -> version=2
    const updated = await repo.saveDesktopFlow(
      makeSampleFlow({ version: 2, title: "Quick Search Flow v2" }),
      { expectedVersion: 1 },
    );
    expect(updated.flow.version).toBe(2);
    expect(updated.flow.title).toBe("Quick Search Flow v2");

    // Delete cleanly
    const deleted = await repo.deleteDesktopFlow("quick-search");
    expect(deleted.deleted).toBe(true);
    expect(deleted.slug).toBe("quick-search");
    expect(repo.getDesktopFlow("quick-search")).toBeNull();
    expect(repo.listDesktopFlows()).toEqual([]);
  });

  it("rejects path traversal and invalid slugs", async () => {
    const dir = makeTempKnowledgeDir();
    const repo = new KnowledgeRegistry(dir, { includeDefaultExternalSkills: false });
    await repo.init();

    for (const badSlug of ["../escape", "nested/flow", "Upper_Case", ".hidden", "has space"]) {
      expect(() => repo.getDesktopFlow(badSlug)).toThrow(KnowledgeGuardError);
      await expect(repo.saveDesktopFlow(makeSampleFlow({ slug: badSlug }))).rejects.toThrow(
        KnowledgeGuardError,
      );
      await expect(repo.deleteDesktopFlow(badSlug)).rejects.toThrow(KnowledgeGuardError);
    }
  });

  it("rejects ephemeral @uN element refs and disallowed ops", async () => {
    const dir = makeTempKnowledgeDir();
    const repo = new KnowledgeRegistry(dir, { includeDefaultExternalSkills: false });
    await repo.init();

    // Ephemeral @uN ref in locator name
    await expect(
      repo.saveDesktopFlow(
        makeSampleFlow({
          steps: [
            {
              id: "step_bad",
              op: "click",
              locators: [{ strategy: "role_name", role: "button", name: "@u12" }],
            },
          ],
        }),
      ),
    ).rejects.toThrow(/INVALID_DESKTOP_FLOW_DEFINITION|Ephemeral element ref/);

    // Disallowed op `launch_app`
    await expect(
      repo.saveDesktopFlow(
        makeSampleFlow({
          steps: [
            {
              id: "step_bad_op",
              op: "launch_app" as unknown as "click",
            },
          ],
        }),
      ),
    ).rejects.toThrow(KnowledgeGuardError);
  });

  it("blocks secrets/tokens via assertNoSecrets before writing or committing", async () => {
    const dir = makeTempKnowledgeDir();
    const repo = new KnowledgeRegistry(dir, { includeDefaultExternalSkills: false });
    await repo.init();

    const syntheticGhToken = ["ghp", "1234567890abcdef1234567890abcdef1234"].join("_");
    await expect(
      repo.saveDesktopFlow(
        makeSampleFlow({
          description: `Leaked token ${syntheticGhToken}`,
        }),
      ),
    ).rejects.toMatchObject({ code: "SECRET_DETECTED" });

    expect(repo.getDesktopFlow("quick-search")).toBeNull();
  });

  it("enforces optimistic concurrency via expectedVersion", async () => {
    const dir = makeTempKnowledgeDir();
    const repo = new KnowledgeRegistry(dir, { includeDefaultExternalSkills: false });
    await repo.init();

    // Expected version on missing flow fails with DESKTOP_FLOW_VERSION_CONFLICT
    await expect(
      repo.saveDesktopFlow(makeSampleFlow({ version: 2 }), { expectedVersion: 1 }),
    ).rejects.toMatchObject({ code: "DESKTOP_FLOW_VERSION_CONFLICT" });

    await repo.saveDesktopFlow(makeSampleFlow({ version: 1 }));

    // Wrong expectedVersion fails
    await expect(
      repo.saveDesktopFlow(makeSampleFlow({ version: 3 }), { expectedVersion: 2 }),
    ).rejects.toMatchObject({ code: "DESKTOP_FLOW_VERSION_CONFLICT" });

    // Matching expectedVersion succeeds
    const ok = await repo.saveDesktopFlow(makeSampleFlow({ version: 2 }), { expectedVersion: 1 });
    expect(ok.flow.version).toBe(2);
  });
});
