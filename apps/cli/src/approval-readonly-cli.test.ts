import { mkdirSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { initProfile, loadProfile, profileConfigPath, validateProfilesIsolation } from "./profiles.js";

describe("Wave A1: CLI profile validate readOnlyRoots inspection & multi-profile write boundary checks", () => {
  const cleanups: Array<() => void> = [];

  afterEach(() => {
    for (const fn of cleanups.splice(0).reverse()) {
      fn();
    }
  });

  function makeTempRoot(prefix: string): string {
    const dir = join(tmpdir(), `${prefix}-${Date.now()}-${Math.random().toString(36).slice(2, 6)}`);
    mkdirSync(dir, { recursive: true });
    cleanups.push(() => rmSync(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 }));
    return dir;
  }

  it("validates profile physical isolation without readOnlyRoots coupling and scaffolds default workspaceRoots with empty allowedRoots", () => {
    const baseDir = makeTempRoot("nous-cli-ro-validate");
    const sharedRepo = join(baseDir, "managed-repo");
    mkdirSync(sharedRepo, { recursive: true });

    initProfile({ profile: "work", baseDir, port: 18787 });
    initProfile({ profile: "home", baseDir, port: 18788 });

    // 1. Default initialized profiles use unrestricted allowedRoots: [] + non-blocking workspaceRoots
    const workCfg = loadProfile("work", baseDir);
    const homeCfg = loadProfile("home", baseDir);
    expect(workCfg.node.allowedRoots).toEqual([]);
    expect(workCfg.node.workspaceRoots).toEqual([join(workCfg.paths.rootDir, "workspaces")]);
    expect(homeCfg.node.allowedRoots).toEqual([]);
    expect(homeCfg.node.workspaceRoots).toEqual([join(homeCfg.paths.rootDir, "workspaces")]);

    // 2. Physical isolation stays clean even if legacy deprecated readOnlyRoots is present in profile.json
    workCfg.node.allowedRoots = [join(workCfg.paths.rootDir, "workspaces"), sharedRepo];
    writeFileSync(profileConfigPath("work", baseDir), JSON.stringify(workCfg, null, 2), "utf-8");

    homeCfg.node.allowedRoots = [join(homeCfg.paths.rootDir, "workspaces"), sharedRepo];
    homeCfg.node.readOnlyRoots = [sharedRepo];
    writeFileSync(profileConfigPath("home", baseDir), JSON.stringify(homeCfg, null, 2), "utf-8");

    const report = validateProfilesIsolation(["work", "home"], baseDir);
    expect(report.isolated).toBe(true);
    expect(report.violations).toEqual([]);
    expect(report.readOnlyChecks).toEqual([]);
  });
});
