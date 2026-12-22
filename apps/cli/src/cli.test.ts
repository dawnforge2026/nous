import { existsSync, readFileSync, rmSync, statSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { buildCli } from "./index.js";
import {
  initProfile,
  renderDeploymentArtifact,
  validateProfilesIsolation,
} from "./profiles.js";
import {
  installBundledSkills,
  listBundledSkills,
  readBundledSkill,
} from "./skill-installer.js";
import { CLI_SKILLS_MANUAL, CLI_VERSION } from "./skills-doc.js";

describe("@nous/cli", () => {
  const dirs: string[] = [];

  afterEach(() => {
    for (const d of dirs.splice(0)) {
      rmSync(d, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
    }
  });

  it("exposes version-bound skill manual and 100% Hub domain subcommands", () => {
    const cli = buildCli();
    const names = cli.commands.map((c) => c.name());

    for (const expected of [
      "doctor",
      "profile",
      "deploy",
      "node",
      "skills",
      "schema",
      "hub",
      "all-in-one",
      "nodes",
      "bots",
      "session",
      "approve",
      "exec",
      "search",
      "knowledge",
      "drafts",
      "cron",
      "observatory",
      "timemachine",
      "pty",
      "browser",
    ]) {
      expect(names).toContain(expected);
    }

    expect(CLI_SKILLS_MANUAL).toContain(`v${CLI_VERSION}`);
    expect(CLI_SKILLS_MANUAL).toContain("nous skills install");
    expect(CLI_SKILLS_MANUAL).toContain("nous browser lease");
    expect(CLI_SKILLS_MANUAL).toContain("nous pty list|run|read|write|kill");
    expect(CLI_SKILLS_MANUAL).toContain("nous timemachine checkpoints|diff|rollback");
    expect(CLI_SKILLS_MANUAL).toContain("nous observatory status");
  });

  it("bundles 8 modular agentskills.io skills and installs them cleanly into external AI agent paths", () => {
    const skills = listBundledSkills();
    const names = skills.map((s) => s.name);
    for (const required of [
      "nous-core",
      "nous-pty",
      "nous-timemachine",
      "nous-ops",
      "browser-core",
      "bot-architect",
      "skill-distiller",
      "devtools-debug",
    ]) {
      expect(names).toContain(required);
    }

    const core = readBundledSkill("nous-core");
    expect(core?.markdown).toContain("nous session send");
    expect(core?.markdown).toContain("--json");

    const scratch = join(tmpdir(), `nous-skill-install-${Date.now()}`);
    const fakeHome = join(scratch, "home");
    const fakeProject = join(scratch, "project");
    dirs.push(scratch);

    const installed = installBundledSkills({
      target: "all",
      homeDir: fakeHome,
      projectDir: fakeProject,
    });
    expect(installed.installedDirs).toHaveLength(5);
    expect(installed.skills).toHaveLength(skills.length);
    expect(existsSync(join(fakeHome, ".claude", "skills", "nous-core", "SKILL.md"))).toBe(true);
    expect(existsSync(join(fakeHome, ".codex", "skills", "browser-core", "SKILL.md"))).toBe(true);
    expect(existsSync(join(fakeHome, ".gemini", "antigravity", "skills", "nous-pty", "SKILL.md"))).toBe(true);
    expect(existsSync(join(fakeHome, ".cursor", "skills", "nous-timemachine", "SKILL.md"))).toBe(true);
    expect(existsSync(join(fakeProject, ".agents", "skills", "nous-ops", "SKILL.md"))).toBe(true);
    expect(
      readFileSync(join(fakeHome, ".claude", "skills", "nous-core", "SKILL.md"), "utf-8"),
    ).toContain("name: nous-core");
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
