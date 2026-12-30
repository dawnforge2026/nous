import { join } from "node:path";
import { describe, expect, it } from "vitest";
import {
  assertProfilesPhysicallyIsolated,
  buildDefaultProfileConfig,
  type NousProfileConfig,
} from "./profile.js";

function withProviders(
  base: NousProfileConfig,
  providers: NousProfileConfig["node"]["providers"],
): NousProfileConfig {
  return {
    ...base,
    node: {
      ...base.node,
      providers,
    },
  };
}

describe("assertProfilesPhysicallyIsolated provider path isolation (Phase 3)", () => {
  const rootBase = "/tmp/nous-phase3-iso-test";

  it("detects overlapping geminiDir across profiles", () => {
    const work = withProviders(buildDefaultProfileConfig("work", { baseDir: rootBase }), [
      {
        id: "agy-acp",
        command: "agy",
        args: ["acp"],
        allowlistEnvKeys: [],
        extraEnv: {},
        geminiDir: join(rootBase, "shared-gemini"),
      },
    ]);
    const home = withProviders(buildDefaultProfileConfig("home", { baseDir: rootBase }), [
      {
        id: "agy-acp",
        command: "agy",
        args: ["acp"],
        allowlistEnvKeys: [],
        extraEnv: {},
        geminiDir: join(rootBase, "shared-gemini", "nested"),
      },
    ]);

    const report = assertProfilesPhysicallyIsolated([work, home]);
    expect(report.isolated).toBe(false);
    expect(report.violations.some((v) => v.includes("overlapping geminiDir"))).toBe(true);
  });

  it("detects overlapping appDataDir (relative without geminiDir and absolute) while allowing identical relative names under disjoint geminiDirs", () => {
    const workRel = withProviders(buildDefaultProfileConfig("work", { baseDir: rootBase }), [
      {
        id: "agy-acp",
        command: "agy",
        args: ["acp"],
        allowlistEnvKeys: [],
        extraEnv: {},
        appDataDir: "shared-agy-profile",
      },
    ]);
    const homeRel = withProviders(buildDefaultProfileConfig("home", { baseDir: rootBase }), [
      {
        id: "agy-acp",
        command: "agy",
        args: ["acp"],
        allowlistEnvKeys: [],
        extraEnv: {},
        appDataDir: "shared-agy-profile",
      },
    ]);
    const relReport = assertProfilesPhysicallyIsolated([workRel, homeRel]);
    expect(relReport.isolated).toBe(false);
    expect(relReport.violations.some((v) => v.includes("overlapping appDataDir"))).toBe(true);

    // Same relative appDataDir under physically separate geminiDirs is cleanly isolated
    const workDisjoint = withProviders(buildDefaultProfileConfig("work", { baseDir: rootBase }), [
      {
        id: "agy-acp",
        command: "agy",
        args: ["acp"],
        allowlistEnvKeys: [],
        extraEnv: {},
        geminiDir: join(rootBase, "work", "providers", "gemini"),
        appDataDir: "agy-data",
      },
    ]);
    const homeDisjoint = withProviders(buildDefaultProfileConfig("home", { baseDir: rootBase }), [
      {
        id: "agy-acp",
        command: "agy",
        args: ["acp"],
        allowlistEnvKeys: [],
        extraEnv: {},
        geminiDir: join(rootBase, "home", "providers", "gemini"),
        appDataDir: "agy-data",
      },
    ]);
    expect(assertProfilesPhysicallyIsolated([workDisjoint, homeDisjoint])).toEqual({
      isolated: true,
      violations: [],
    });
  });

  it("detects overlapping extraEnv.CLAUDE_CONFIG_DIR and extraEnv.CODEX_HOME across profiles", () => {
    const work = withProviders(buildDefaultProfileConfig("work", { baseDir: rootBase }), [
      {
        id: "claude-acp",
        command: "claude-agent-acp",
        args: [],
        allowlistEnvKeys: [],
        extraEnv: { CLAUDE_CONFIG_DIR: join(rootBase, "shared-claude") },
      },
      {
        id: "codex-acp",
        command: "codex-acp",
        args: [],
        allowlistEnvKeys: [],
        extraEnv: { CODEX_HOME: join(rootBase, "shared-codex") },
      },
    ]);
    const home = withProviders(buildDefaultProfileConfig("home", { baseDir: rootBase }), [
      {
        id: "claude-acp",
        command: "claude-agent-acp",
        args: [],
        allowlistEnvKeys: [],
        extraEnv: { CLAUDE_CONFIG_DIR: join(rootBase, "shared-claude") },
      },
      {
        id: "codex-acp",
        command: "codex-acp",
        args: [],
        allowlistEnvKeys: [],
        extraEnv: { CODEX_HOME: join(rootBase, "shared-codex", "sub") },
      },
    ]);

    const report = assertProfilesPhysicallyIsolated([work, home]);
    expect(report.isolated).toBe(false);
    expect(report.violations.some((v) => v.includes("overlapping extraEnv.CLAUDE_CONFIG_DIR"))).toBe(
      true,
    );
    expect(report.violations.some((v) => v.includes("overlapping extraEnv.CODEX_HOME"))).toBe(true);
  });
});
