import { createServer } from "node:http";
import { mkdirSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { afterEach, describe, expect, it, vi } from "vitest";
import { HubServer } from "@nous/hub";
import { buildCli } from "./index.js";
import { CLI_SKILLS_MANUAL } from "./skills-doc.js";

const THIS_DIR = dirname(fileURLToPath(import.meta.url));
const REPO_ROOT = resolve(THIS_DIR, "../../..");

describe("@nous/cli permission v2 flags, deprecated governance stubs & Rule 6 docs sync", () => {
  const cleanups: Array<() => Promise<void> | void> = [];

  afterEach(async () => {
    vi.restoreAllMocks();
    for (const fn of cleanups.splice(0).reverse()) {
      await fn();
    }
  });

  async function runCli(args: string[]): Promise<string> {
    const out: string[] = [];
    const spy = vi.spyOn(console, "log").mockImplementation((...parts: unknown[]) => {
      out.push(parts.map(String).join(" "));
    });
    try {
      const cli = buildCli();
      await cli.parseAsync(["node", "nous", ...args]);
      return out.join("\n");
    } finally {
      spy.mockRestore();
    }
  }

  it("handles bots --permission-mode, --allow-lifecycle, legacy aliases, session --permission-mode, and deprecated 410 stubs end-to-end against Hub", async () => {
    const dir = join(
      tmpdir(),
      `nous-cli-perm-v2-${Date.now()}-${Math.random().toString(36).slice(2, 6)}`,
    );
    mkdirSync(dir, { recursive: true });
    cleanups.push(() => rmSync(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 }));

    const hub = new HubServer({
      host: "127.0.0.1",
      port: 0,
      dbPath: join(dir, "hub.sqlite"),
      artifactDir: join(dir, "artifacts"),
      knowledgeDir: join(dir, "knowledge"),
      apiToken: "cli-perm-v2-token",
      outboxPollMs: 30,
      cronTickMs: 60_000,
    });
    const info = await hub.start();
    cleanups.push(() => hub.stop());

    hub.orchestrator.upsertNode({
      id: "node-cli-v2",
      name: "CLI Perm V2 Node",
      platform: "linux",
      arch: "x64",
      publicKey: "pub_cli_v2",
      capabilities: {
        acpProviders: ["codex-acp"],
        herdrCore: false,
        agentBrowser: false,
        osSandbox: "none",
        cow: "none",
      },
      allowedRoots: [],
    });

    const baseArgs = ["--hub", info.baseUrl, "--token", hub.apiToken];

    // 1. `bots create` defaults to `full_access` and `allowLifecycleTools: false`
    const createdDefault = JSON.parse(
      await runCli([
        ...baseArgs,
        "--json",
        "bots",
        "create",
        "--name",
        "default-bot",
        "--node",
        "node-cli-v2",
        "--provider",
        "codex-acp",
        "--model",
        "gpt-5.4",
        "--home",
        dir,
      ]),
    ) as { bot: { id: string; permissionMode: string; allowLifecycleTools: boolean } };
    expect(createdDefault.bot.permissionMode).toBe("full_access");
    expect(createdDefault.bot.allowLifecycleTools).toBe(false);

    // 2. `bots create` with explicit `--permission-mode` and `--allow-lifecycle`
    const createdMaint = JSON.parse(
      await runCli([
        ...baseArgs,
        "--json",
        "bots",
        "create",
        "--name",
        "maint-bot",
        "--node",
        "node-cli-v2",
        "--provider",
        "codex-acp",
        "--model",
        "gpt-5.4",
        "--home",
        dir,
        "--permission-mode",
        "auto_edit",
        "--allow-lifecycle",
      ]),
    ) as { bot: { id: string; permissionMode: string; allowLifecycleTools: boolean } };
    expect(createdMaint.bot.permissionMode).toBe("auto_edit");
    expect(createdMaint.bot.allowLifecycleTools).toBe(true);

    // 3. `bots create` backward-compatible `--policy L0` and `--acp-policy strict_ask`
    const createdLegacyL0 = JSON.parse(
      await runCli([
        ...baseArgs,
        "--json",
        "bots",
        "create",
        "--name",
        "legacy-l0-bot",
        "--node",
        "node-cli-v2",
        "--provider",
        "codex-acp",
        "--model",
        "gpt-5.4",
        "--home",
        dir,
        "--policy",
        "L0",
      ]),
    ) as { bot: { permissionMode: string; permissionPolicy: string } };
    expect(createdLegacyL0.bot.permissionMode).toBe("read_only");
    expect(createdLegacyL0.bot.permissionPolicy).toBe("L0");

    const createdLegacyAsk = JSON.parse(
      await runCli([
        ...baseArgs,
        "--json",
        "bots",
        "create",
        "--name",
        "legacy-ask-bot",
        "--node",
        "node-cli-v2",
        "--provider",
        "codex-acp",
        "--model",
        "gpt-5.4",
        "--home",
        dir,
        "--policy",
        "L1",
        "--acp-policy",
        "strict_ask",
      ]),
    ) as { bot: { permissionMode: string } };
    expect(createdLegacyAsk.bot.permissionMode).toBe("ask");

    // 4. `bots update` with `--permission-mode` and `--no-allow-lifecycle`
    const updatedMaint = JSON.parse(
      await runCli([
        ...baseArgs,
        "--json",
        "bots",
        "update",
        createdMaint.bot.id,
        "--permission-mode",
        "ask",
        "--no-allow-lifecycle",
      ]),
    ) as { bot: { permissionMode: string; allowLifecycleTools: boolean } };
    expect(updatedMaint.bot.permissionMode).toBe("ask");
    expect(updatedMaint.bot.allowLifecycleTools).toBe(false);

    // 5. `session create` and `session update` with `--permission-mode`
    const createdSess = JSON.parse(
      await runCli([
        ...baseArgs,
        "--json",
        "session",
        "create",
        "--bot",
        createdDefault.bot.id,
        "--permission-mode",
        "auto_edit",
      ]),
    ) as { session: { id: string; permissionMode: string | null } };
    expect(createdSess.session.permissionMode).toBe("auto_edit");

    const updatedSess = JSON.parse(
      await runCli([
        ...baseArgs,
        "--json",
        "session",
        "update",
        createdSess.session.id,
        "--permission-mode",
        "clear",
      ]),
    ) as { session: { permissionMode: string | null } };
    expect(updatedSess.session.permissionMode).toBeNull();

    // 6. Deprecated `bots simulate-policy` handles Hub 410 Gone gracefully (JSON + human)
    const simJson = JSON.parse(
      await runCli([
        ...baseArgs,
        "--json",
        "bots",
        "simulate-policy",
        createdDefault.bot.id,
        "--tool",
        "run_command",
        "--command",
        "git push origin main",
      ]),
    ) as { ok: boolean; deprecated: boolean; error: string; message: string };
    expect(simJson.ok).toBe(false);
    expect(simJson.deprecated).toBe(true);
    expect(simJson.error).toBe("DEPRECATED_ENDPOINT");

    const simHuman = await runCli([
      ...baseArgs,
      "bots",
      "simulate-policy",
      createdDefault.bot.id,
    ]);
    expect(simHuman).toContain("[DEPRECATED]");

    // 7. Deprecated `bots approval-rules` handles Hub 410 Gone gracefully (JSON + human)
    const rulesJson = JSON.parse(
      await runCli([...baseArgs, "--json", "bots", "approval-rules", createdDefault.bot.id]),
    ) as { ok: boolean; deprecated: boolean; error: string };
    expect(rulesJson.ok).toBe(false);
    expect(rulesJson.deprecated).toBe(true);
    expect(rulesJson.error).toBe("DEPRECATED_ENDPOINT");

    const rulesHuman = await runCli([...baseArgs, "bots", "approval-rules", createdDefault.bot.id]);
    expect(rulesHuman).toContain("[DEPRECATED]");

    // 8. Deprecated `approval-grants list` and `revoke` surface deprecated: true cleanly
    const grantsListJson = JSON.parse(
      await runCli([...baseArgs, "--json", "approval-grants", "list"]),
    ) as { grants: unknown[]; deprecated: boolean };
    expect(grantsListJson.grants).toEqual([]);
    expect(grantsListJson.deprecated).toBe(true);

    const grantsListHuman = await runCli([...baseArgs, "approval-grants", "list"]);
    expect(grantsListHuman).toContain("[DEPRECATED]");

    const grantsRevokeJson = JSON.parse(
      await runCli([...baseArgs, "--json", "approval-grants", "revoke", "grant_legacy_1"]),
    ) as { ok: boolean; id: string; deprecated: boolean };
    expect(grantsRevokeJson.ok).toBe(true);
    expect(grantsRevokeJson.id).toBe("grant_legacy_1");
    expect(grantsRevokeJson.deprecated).toBe(true);

    const grantsRevokeHuman = await runCli([
      ...baseArgs,
      "approval-grants",
      "revoke",
      "grant_legacy_1",
    ]);
    expect(grantsRevokeHuman).toContain("[DEPRECATED]");
  });

  it("sends permissionMode on `session send`, coerces legacy `allow_tree` -> `allow_session` on `approve`, and validates invalid values", async () => {
    const requests: Array<{ method: string; url: string; body: Record<string, unknown> }> = [];
    const server = createServer((req, res) => {
      const chunks: Buffer[] = [];
      req.on("data", (c) => chunks.push(Buffer.from(c)));
      req.on("end", () => {
        const text = Buffer.concat(chunks).toString("utf-8");
        const body = text ? (JSON.parse(text) as Record<string, unknown>) : {};
        requests.push({ method: req.method ?? "GET", url: req.url ?? "", body });
        res.writeHead(200, { "content-type": "application/json" });
        res.end(JSON.stringify({ ok: true }));
      });
    });
    await new Promise<void>((resolveListen) => server.listen(0, "127.0.0.1", resolveListen));
    cleanups.push(() => new Promise<void>((resolveClose) => server.close(() => resolveClose())));
    const addr = server.address();
    const port = typeof addr === "object" && addr ? addr.port : 0;
    const baseArgs = ["--hub", `http://127.0.0.1:${port}`, "--token", "tok"];

    // 1. `session send --permission-mode read_only` sends `permissionMode` in body
    await runCli([
      ...baseArgs,
      "--json",
      "session",
      "send",
      "sess_123",
      "--prompt",
      "inspect only",
      "--permission-mode",
      "read_only",
    ]);
    expect(requests.at(-1)?.url).toBe("/api/v1/sessions/sess_123/turns");
    expect(requests.at(-1)?.body.permissionMode).toBe("read_only");

    // 2. `approve --decision allow_tree` coerces to `allow_session`
    await runCli([
      ...baseArgs,
      "--json",
      "approve",
      "--approval",
      "appr_1",
      "--session",
      "sess_123",
      "--decision",
      "allow_tree",
    ]);
    expect(requests.at(-1)?.url).toBe("/api/v1/approvals/appr_1/resolve");
    expect(requests.at(-1)?.body.decision).toBe("allow_session");

    // 3. Invalid `--decision` and invalid `--permission-mode` fail fast with usage error
    await expect(
      runCli([
        ...baseArgs,
        "approve",
        "--approval",
        "appr_1",
        "--session",
        "sess_123",
        "--decision",
        "allow_forever",
      ]),
    ).rejects.toThrow(/Invalid --decision/);

    await expect(
      runCli([
        ...baseArgs,
        "session",
        "send",
        "sess_123",
        "--prompt",
        "hi",
        "--permission-mode",
        "yolo",
      ]),
    ).rejects.toThrow(/Invalid --permission-mode/);
  });

  it("exposes --allow-public-insecure-cua-transport and preserves legacy --allow-insecure-desktop-cua-transport on hub start & all-in-one", () => {
    const cli = buildCli();
    const hubStart = cli.commands
      .find((c) => c.name() === "hub")
      ?.commands.find((c) => c.name() === "start");
    const allInOne = cli.commands.find((c) => c.name() === "all-in-one");

    for (const cmd of [hubStart, allInOne]) {
      expect(cmd?.options.some((o) => o.long === "--allow-public-insecure-cua-transport")).toBe(true);
      expect(cmd?.options.some((o) => o.long === "--allow-insecure-desktop-cua-transport")).toBe(true);
    }
  });

  it("keeps CLI skills-doc.ts and skills/nous/** synchronized with canonical SessionPermissionMode and new flags", () => {
    const skillMd = readFileSync(join(REPO_ROOT, "skills/nous/SKILL.md"), "utf-8");
    const opsMd = readFileSync(join(REPO_ROOT, "skills/nous/references/ops.md"), "utf-8");
    const computerMd = readFileSync(join(REPO_ROOT, "skills/nous/references/computer.md"), "utf-8");
    const mobileMd = readFileSync(join(REPO_ROOT, "skills/nous/references/mobile.md"), "utf-8");
    const browserMd = readFileSync(join(REPO_ROOT, "skills/nous/references/browser.md"), "utf-8");

    expect(skillMd.split(/\r?\n/).length).toBeLessThanOrEqual(45);
    expect(skillMd).toContain("--permission-mode full_access|auto_edit|ask|read_only");
    expect(skillMd).toContain("allow_once|allow_session|reject");

    for (const doc of [CLI_SKILLS_MANUAL, opsMd]) {
      expect(doc).toContain("SessionPermissionMode");
      expect(doc).toContain("--permission-mode");
      expect(doc).toContain("--allow-lifecycle");
      expect(doc).toContain("--allow-public-insecure-cua-transport");
      expect(doc).toContain("allow_once|allow_session|reject");
      expect(doc).toContain("nous bots simulate-policy");
      expect(doc).toContain("nous bots approval-rules");
      expect(doc).toContain("nous approval-grants list");
      expect(doc).toContain("allowedRoots: []");
    }

    expect(computerMd).toContain("Default-Allow");
    expect(computerMd).toContain("--allow-public-insecure-cua-transport");
    expect(mobileMd).toContain("Default-Allow");
    expect(mobileMd).toContain("--allow-public-insecure-cua-transport");
    expect(browserMd).toContain("full_access");
  });
});
