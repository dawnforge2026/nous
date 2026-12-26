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

  it("validates canonical readOnlyRoots, flags malformed relative paths, warns on writable overlaps, and checks cross-profile write boundaries", () => {
    const baseDir = makeTempRoot("nous-cli-ro-validate");
    const sharedRepo = join(baseDir, "managed-repo");
    mkdirSync(sharedRepo, { recursive: true });

    initProfile({ profile: "work", baseDir, port: 18787 });
    initProfile({ profile: "home", baseDir, port: 18788 });

    // 1. Clean one-way isolation: `work` has read-write access to sharedRepo, `home` has readOnlyRoots on sharedRepo -> 0 violations, 0 cross-profile overlap warnings!
    const workCfg = loadProfile("work", baseDir);
    workCfg.node.allowedRoots = [join(workCfg.paths.rootDir, "workspaces"), sharedRepo];
    writeFileSync(profileConfigPath("work", baseDir), JSON.stringify(workCfg, null, 2), "utf-8");

    const homeCfg = loadProfile("home", baseDir);
    homeCfg.node.allowedRoots = [join(homeCfg.paths.rootDir, "workspaces"), sharedRepo];
    homeCfg.node.readOnlyRoots = [sharedRepo];
    writeFileSync(profileConfigPath("home", baseDir), JSON.stringify(homeCfg, null, 2), "utf-8");

    const cleanReport = validateProfilesIsolation(["work", "home"], baseDir);
    expect(cleanReport.isolated).toBe(true);
    expect(cleanReport.violations).toEqual([]);
    expect(cleanReport.warnings).toEqual([]);
    expect(cleanReport.readOnlyChecks.find((c) => c.profile === "home")?.canonicalReadOnlyRoots).toHaveLength(1);

    // 2. Removing readOnlyRoots from `home` while both share `sharedRepo` -> emits multi-profile write overlap warning!
    homeCfg.node.readOnlyRoots = [];
    writeFileSync(profileConfigPath("home", baseDir), JSON.stringify(homeCfg, null, 2), "utf-8");
    const overlapReport = validateProfilesIsolation(["work", "home"], baseDir);
    expect(overlapReport.isolated).toBe(true);
    expect(overlapReport.warnings.some((w) => w.includes("overlapping writable node.allowedRoots"))).toBe(true);

    // 3. Relative path in readOnlyRoots -> violation; readOnlyRoots overlapping own artifactDir -> warning
    homeCfg.node.readOnlyRoots = ["relative/bad-path", homeCfg.paths.artifactDir];
    writeFileSync(profileConfigPath("home", baseDir), JSON.stringify(homeCfg, null, 2), "utf-8");
    const invalidReport = validateProfilesIsolation(["home"], baseDir);
    expect(invalidReport.isolated).toBe(false);
    expect(invalidReport.violations.some((v) => v.includes("must be an absolute path"))).toBe(true);
    expect(invalidReport.warnings.some((w) => w.includes("overlaps writable"))).toBe(true);
  });
});
