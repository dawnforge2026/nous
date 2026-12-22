import { existsSync, rmSync, statSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { buildCli } from "./index.js";
import {
  initProfile,
  renderDeploymentArtifact,
  validateProfilesIsolation,
} from "./profiles.js";
import { CLI_SKILLS_MANUAL, CLI_VERSION } from "./skills-doc.js";

describe("@nous/cli", () => {
  const dirs: string[] = [];

  afterEach(() => {
    for (const d of dirs.splice(0)) {
      rmSync(d, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
    }
  });

  it("exposes version-bound skill manual and complete Phase 1-4 subcommands", () => {
    const cli = buildCli();
    const names = cli.commands.map((c) => c.name());

    expect(names).toContain("doctor");
    expect(names).toContain("profile");
    expect(names).toContain("deploy");
    expect(names).toContain("node");
    expect(names).toContain("skills");
    expect(names).toContain("schema");
    expect(names).toContain("hub");
    expect(names).toContain("all-in-one");
    expect(names).toContain("nodes");
    expect(names).toContain("bots");
    expect(names).toContain("session");
    expect(names).toContain("approve");
    expect(names).toContain("exec");
    expect(names).toContain("search");
    expect(names).toContain("knowledge");
    expect(names).toContain("drafts");
    expect(names).toContain("cron");
    expect(CLI_SKILLS_MANUAL).toContain(`v${CLI_VERSION}`);
    expect(CLI_SKILLS_MANUAL).toContain("nous doctor --sync");
    expect(CLI_SKILLS_MANUAL).toContain("nous profile validate");
    expect(CLI_SKILLS_MANUAL).toContain("nous deploy render");
  });

  it("scaffolds physically isolated work/home instances and renders verified 3-OS deployment artifacts", () => {
    const baseDir = join(tmpdir(), `nous-cli-profiles-${Date.now()}`);
    dirs.push(baseDir);

    const work = initProfile({ profile: "work", baseDir });
    const home = initProfile({ profile: "home", baseDir });

    expect(work.created).toBe(true);
    expect(home.created).toBe(true);
    expect(existsSync(work.profile.paths.credentialsFile)).toBe(true);
    expect(existsSync(home.profile.paths.credentialsFile)).toBe(true);
    expect(existsSync(join(work.profile.paths.knowledgeDir, "SOUL.md"))).toBe(true);
    expect(existsSync(join(home.profile.paths.knowledgeDir, "INVARIANTS.md"))).toBe(true);

    if (process.platform !== "win32") {
      // Credentials template MUST be 0600 on Unix
      expect(statSync(work.profile.paths.credentialsFile).mode & 0o777).toBe(0o600);
      expect(statSync(home.profile.paths.credentialsFile).mode & 0o777).toBe(0o600);
    }

    const report = validateProfilesIsolation(["work", "home"], baseDir);
    expect(report.isolated).toBe(true);
    expect(report.violations).toEqual([]);

    // Render and assert all 3 OS daemon invariants
    const linux = renderDeploymentArtifact({ profile: work.profile, os: "linux", role: "hub" });
    expect(linux.content).toContain("UMask=0077");
    expect(linux.content).toContain("WantedBy=default.target");
    expect(linux.content).toContain("--profile work");

    const macos = renderDeploymentArtifact({ profile: home.profile, os: "macos", role: "all-in-one" });
    expect(macos.content).toContain("<string>Aqua</string>");
    expect(macos.content).toContain("<string>dev.nous.home.all-in-one</string>");

    const windows = renderDeploymentArtifact({ profile: work.profile, os: "windows", role: "node" });
    expect(windows.content).toContain("<LogonType>InteractiveToken</LogonType>");
    expect(windows.content).toContain("<RunLevel>LeastPrivilege</RunLevel>");
    expect(windows.content).not.toContain("Session 0");
  });
});
