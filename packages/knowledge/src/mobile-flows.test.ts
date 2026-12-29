import { mkdtempSync, realpathSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import type { MobileCuaFlowInput } from "@nous/protocol";
import { KnowledgeGuardError, KnowledgeRegistry } from "./index.js";

const tempDirs: string[] = [];

function makeTempKnowledgeDir(prefix = "nous-mobile-flows-"): string {
  const dir = realpathSync(mkdtempSync(join(tmpdir(), prefix)));
  tempDirs.push(dir);
  return dir;
}

function makeSampleMobileFlow(overrides: Partial<MobileCuaFlowInput> = {}): MobileCuaFlowInput {
  return {
    slug: "quick-mobile-search",
    version: 1,
    title: "Quick Mobile Search Flow",
    description: "Search and submit in sample mobile app",
    platform: "android",
    appId: "com.example.mobileapp",
    inputs: [{ key: "query", type: "string", required: true }],
    steps: [
      {
        id: "step_1_tap",
        op: "tap",
        locators: [
          { strategy: "resource_id", resourceId: "com.example.mobileapp:id/btn_search" },
          { strategy: "role_text", role: "button", text: "Search" },
        ],
      },
      {
        id: "step_2_type",
        op: "type_text",
        locators: [
          { strategy: "resource_id", resourceId: "com.example.mobileapp:id/input_query" },
        ],
        value: "{{inputs.query}}",
      },
      {
        id: "step_3_submit",
        op: "tap",
        locators: [{ strategy: "role_text", role: "button", text: "Submit" }],
      },
    ],
    assertions: [
      {
        kind: "foreground_app_equals",
        expected: "com.example.mobileapp",
      },
      {
        kind: "element_visible",
        locators: [{ strategy: "role_text", role: "button", text: "Submit" }],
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

describe("KnowledgeRegistry Mobile CUA Flows (`mobile-flows/<slug>.json`)", () => {
  it("supports CRUD lifecycle with Git commits under mobile-flows/<slug>.json", async () => {
    const dir = makeTempKnowledgeDir();
    const repo = new KnowledgeRegistry(dir, { includeDefaultExternalSkills: false });
    await repo.init();

    expect(repo.listMobileFlows()).toEqual([]);
    expect(repo.getMobileFlow("quick-mobile-search")).toBeNull();

    const saved = await repo.saveMobileFlow(makeSampleMobileFlow());
    expect(saved.path).toBe("mobile-flows/quick-mobile-search.json");
    expect(saved.changed).toBe(true);
    expect(saved.commitOid).toMatch(/^[0-9a-f]{40}$/);
    expect(saved.flow.slug).toBe("quick-mobile-search");
    expect(saved.flow.version).toBe(1);

    const listed = repo.listMobileFlows();
    expect(listed).toHaveLength(1);
    expect(listed[0]?.slug).toBe("quick-mobile-search");
    expect(listed[0]?.path).toBe("mobile-flows/quick-mobile-search.json");

    const fetched = repo.getMobileFlow("quick-mobile-search");
    expect(fetched).not.toBeNull();
    expect(fetched?.steps).toHaveLength(3);

    const updated = await repo.saveMobileFlow(
      makeSampleMobileFlow({ version: 2, title: "Quick Mobile Search Flow v2" }),
      { expectedVersion: 1 },
    );
    expect(updated.flow.version).toBe(2);
    expect(updated.flow.title).toBe("Quick Mobile Search Flow v2");

    const deleted = await repo.deleteMobileFlow("quick-mobile-search");
    expect(deleted.deleted).toBe(true);
    expect(deleted.slug).toBe("quick-mobile-search");
    expect(repo.getMobileFlow("quick-mobile-search")).toBeNull();
    expect(repo.listMobileFlows()).toEqual([]);
  });

  it("rejects path traversal and invalid slugs", async () => {
    const dir = makeTempKnowledgeDir();
    const repo = new KnowledgeRegistry(dir, { includeDefaultExternalSkills: false });
    await repo.init();

    for (const badSlug of ["../escape", "nested/flow", "Upper_Case", ".hidden", "has space"]) {
      expect(() => repo.getMobileFlow(badSlug)).toThrow(KnowledgeGuardError);
      await expect(repo.saveMobileFlow(makeSampleMobileFlow({ slug: badSlug }))).rejects.toThrow(
        KnowledgeGuardError,
      );
      await expect(repo.deleteMobileFlow(badSlug)).rejects.toThrow(KnowledgeGuardError);
    }
  });

  it("rejects ephemeral @mN element refs and disallowed ops", async () => {
    const dir = makeTempKnowledgeDir();
    const repo = new KnowledgeRegistry(dir, { includeDefaultExternalSkills: false });
    await repo.init();

    await expect(
      repo.saveMobileFlow(
        makeSampleMobileFlow({
          steps: [
            {
              id: "step_bad",
              op: "tap",
              locators: [{ strategy: "resource_id", resourceId: "@m12" }],
            },
          ],
        }),
      ),
    ).rejects.toThrow(/INVALID_MOBILE_FLOW_DEFINITION|Ephemeral element ref/);

    for (const badOp of ["launch_app", "stop_app", "open_url", "script"]) {
      await expect(
        repo.saveMobileFlow(
          makeSampleMobileFlow({
            steps: [
              {
                id: "step_bad_op",
                op: badOp as unknown as "tap",
              },
            ],
          }),
        ),
      ).rejects.toThrow(KnowledgeGuardError);
    }
  });

  it("blocks secrets/tokens via assertNoSecrets before writing or committing", async () => {
    const dir = makeTempKnowledgeDir();
    const repo = new KnowledgeRegistry(dir, { includeDefaultExternalSkills: false });
    await repo.init();

    const syntheticGhToken = ["ghp", "1234567890abcdef1234567890abcdef1234"].join("_");
    await expect(
      repo.saveMobileFlow(
        makeSampleMobileFlow({
          description: `Leaked token ${syntheticGhToken}`,
        }),
      ),
    ).rejects.toMatchObject({ code: "SECRET_DETECTED" });

    expect(repo.getMobileFlow("quick-mobile-search")).toBeNull();
  });

  it("enforces optimistic concurrency via expectedVersion", async () => {
    const dir = makeTempKnowledgeDir();
    const repo = new KnowledgeRegistry(dir, { includeDefaultExternalSkills: false });
    await repo.init();

    await expect(
      repo.saveMobileFlow(makeSampleMobileFlow({ version: 2 }), { expectedVersion: 1 }),
    ).rejects.toMatchObject({ code: "MOBILE_FLOW_VERSION_CONFLICT" });

    await repo.saveMobileFlow(makeSampleMobileFlow({ version: 1 }));

    await expect(
      repo.saveMobileFlow(makeSampleMobileFlow({ version: 3 }), { expectedVersion: 2 }),
    ).rejects.toMatchObject({ code: "MOBILE_FLOW_VERSION_CONFLICT" });

    const ok = await repo.saveMobileFlow(makeSampleMobileFlow({ version: 2 }), {
      expectedVersion: 1,
    });
    expect(ok.flow.version).toBe(2);
  });
});
