import { describe, expect, it } from "vitest";
import { buildCli } from "./index.js";
import { CLI_SKILLS_MANUAL, CLI_VERSION } from "./skills-doc.js";

describe("@nous/cli", () => {
  it("exposes version-bound skill manual and complete Phase 1 subcommands", () => {
    const cli = buildCli();
    const names = cli.commands.map((c) => c.name());

    expect(names).toContain("doctor");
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
    expect(CLI_SKILLS_MANUAL).toContain("nous doctor --json");
    expect(CLI_SKILLS_MANUAL).toContain("nous drafts approve");
  });
});
