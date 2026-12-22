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

  it("bundles single mainstream `nous` skill (+ references/) and installs only 1 top-level skill into external AI tools by default", () => {
    const skills = listBundledSkills();
    const names = skills.map((s) => s.name);
    expect(names).toEqual(["bot-architect", "nous", "skill-distiller"]);

    const nousSkill = skills.find((s) => s.name === "nous");
    expect(nousSkill?.scope).toBe("external_cli");
    expect(nousSkill?.references).toEqual([
      "references/browser.md",
      "references/ops.md",
      "references/pty.md",
      "references/timemachine.md",
    ]);

    const core = readBundledSkill("nous");
    expect(core?.markdown).toContain("nous session send");
    expect(core?.markdown).toContain("references/browser.md");

    const browserRef = readBundledSkill("nous/browser");
    expect(browserRef?.markdown).toContain("nous browser lease");

    const scratch = join(tmpdir(), `nous-skill-install-${Date.now()}`);
    const fakeHome = join(scratch, "home");
    const fakeProject = join(scratch, "project");
    dirs.push(scratch);

    // Default install: ONLY 1 top-level skill (`nous` + its `references/`), zero clutter!
    const installed = installBundledSkills({
      target: "all",
      homeDir: fakeHome,
      projectDir: fakeProject,
    });
    expect(installed.installedDirs).toHaveLength(5);
    expect(installed.skills).toEqual(["nous"]);
    expect(existsSync(join(fakeHome, ".claude", "skills", "nous", "SKILL.md"))).toBe(true);
    expect(existsSync(join(fakeHome, ".claude", "skills", "nous", "references", "browser.md"))).toBe(true);
    expect(existsSync(join(fakeHome, ".codex", "skills", "nous", "references", "pty.md"))).toBe(true);
    expect(existsSync(join(fakeHome, ".gemini", "antigravity", "skills", "nous", "references", "timemachine.md"))).toBe(true);
    expect(existsSync(join(fakeHome, ".cursor", "skills", "nous", "references", "ops.md"))).toBe(true);
    expect(existsSync(join(fakeProject, ".agents", "skills", "nous", "SKILL.md"))).toBe(true);
    // Internal meta-skills NOT installed by default
    expect(existsSync(join(fakeHome, ".claude", "skills", "bot-architect", "SKILL.md"))).toBe(false);
    expect(
      readFileSync(join(fakeHome, ".claude", "skills", "nous", "SKILL.md"), "utf-8"),
    ).toContain("name: nous");

    // Opt-in `--include-meta` installs internal platform meta-skills too
    const withMeta = installBundledSkills({
      target: "claude",
      includeMeta: true,
      homeDir: fakeHome,
    });
    expect(withMeta.skills).toEqual(["bot-architect", "nous", "skill-distiller"]);
    expect(existsSync(join(fakeHome, ".claude", "skills", "bot-architect", "SKILL.md"))).toBe(true);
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
