import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { homedir, tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { buildDefaultProfileConfig } from "@nous/protocol";
import { initProfile, resolveNodeProviders } from "./profiles.js";
import { startHubRuntime } from "./runtime.js";

describe("resolveNodeProviders dual-profile Claude/Codex isolation (Phase 3)", () => {
  const tempDirs: string[] = [];

  function makeTempBase(): string {
    const dir = mkdtempSync(join(tmpdir(), "nous-cli-prof-iso-"));
    tempDirs.push(dir);
    return dir;
  }

  afterEach(() => {
    while (tempDirs.length > 0) {
      rmSync(tempDirs.pop()!, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
    }
  });

  const fakeLookup = (name: string): string | null => {
    if (name === "claude-agent-acp") return "/usr/local/bin/claude-agent-acp";
    if (name === "codex-acp") return "/usr/local/bin/codex-acp";
    return null;
  };

  it("keeps backward compatibility when <profileRoot>/providers/{claude,codex} do not exist", () => {
    const baseDir = makeTempBase();
    const profile = buildDefaultProfileConfig("work", { baseDir });

    const providers = resolveNodeProviders(profile, { lookupExecutable: fakeLookup });
    const claude = providers.find((p) => p.id === "claude-acp");
    const codex = providers.find((p) => p.id === "codex-acp");

    expect(claude).toBeDefined();
    expect(codex).toBeDefined();
    expect(claude!.extraEnv?.CLAUDE_CONFIG_DIR).toBeUndefined();
    expect(codex!.extraEnv?.CODEX_HOME).toBeUndefined();
  });

  it("automatically isolates CLAUDE_CONFIG_DIR and CODEX_HOME when profile provider directories exist on disk", () => {
    const baseDir = makeTempBase();
    const profile = buildDefaultProfileConfig("work", { baseDir });
    const claudeDir = join(profile.paths.rootDir, "providers", "claude");
    const codexDir = join(profile.paths.rootDir, "providers", "codex");
    mkdirSync(claudeDir, { recursive: true });
    mkdirSync(codexDir, { recursive: true });

    const providers = resolveNodeProviders(profile, { lookupExecutable: fakeLookup });
    const claude = providers.find((p) => p.id === "claude-acp");
    const codex = providers.find((p) => p.id === "codex-acp");

    expect(claude?.extraEnv?.CLAUDE_CONFIG_DIR).toBe(resolve(claudeDir));
    expect(codex?.extraEnv?.CODEX_HOME).toBe(resolve(codexDir));
  });

  it("preserves explicit custom CLAUDE_CONFIG_DIR / CODEX_HOME overrides even when profile dirs exist", () => {
    const baseDir = makeTempBase();
    const profile = buildDefaultProfileConfig("work", { baseDir });
    mkdirSync(join(profile.paths.rootDir, "providers", "claude"), { recursive: true });
    mkdirSync(join(profile.paths.rootDir, "providers", "codex"), { recursive: true });
    const customClaudeDir = join(baseDir, "explicit-claude");
    const customCodexDir = join(baseDir, "explicit-codex");

    const providers = resolveNodeProviders(
      {
        ...profile,
        node: {
          ...profile.node,
          providers: [
            {
              id: "claude-acp",
              command: "/usr/local/bin/claude-agent-acp",
              args: [],
              allowlistEnvKeys: [],
              extraEnv: { CLAUDE_CONFIG_DIR: customClaudeDir },
            },
            {
              id: "codex-acp",
              command: "/usr/local/bin/codex-acp",
              args: [],
              allowlistEnvKeys: [],
              extraEnv: { CODEX_HOME: customCodexDir },
            },
          ],
        },
      },
      { lookupExecutable: fakeLookup },
    );

    const claude = providers.find((p) => p.id === "claude-acp");
    const codex = providers.find((p) => p.id === "codex-acp");
    expect(claude?.extraEnv?.CLAUDE_CONFIG_DIR).toBe(customClaudeDir);
    expect(codex?.extraEnv?.CODEX_HOME).toBe(customCodexDir);
  });

  it("propagates knowledge.includeDefaultExternalSkills=false from profile.json through startHubRuntime to KnowledgeRegistry", async () => {
    const baseDir = makeTempBase();
    const { profile: config, configPath: profileFile } = initProfile({
      profile: "isolated-skills",
      baseDir,
      host: "127.0.0.1",
      port: 18799,
    });
    const customExtDir = join(baseDir, "custom-profile-skills");
    mkdirSync(customExtDir, { recursive: true });
    writeFileSync(
      profileFile,
      `${JSON.stringify(
        {
          ...config,
          knowledge: {
            ...config.knowledge,
            externalSkillDirs: [customExtDir],
            includeDefaultExternalSkills: false,
          },
        },
        null,
        2,
      )}\n`,
      "utf8",
    );

    const started = await startHubRuntime({
      profile: "isolated-skills",
      profilesRoot: baseDir,
      port: 0,
    });
    try {
      const resolvedDirs = started.hub.knowledge.resolveExternalSkillDirs();
      expect(resolvedDirs).toEqual([resolve(customExtDir)]);
      expect(resolvedDirs).not.toContain(resolve(join(homedir(), ".agents", "skills")));
    } finally {
      await started.hub.stop();
    }
  });
});
