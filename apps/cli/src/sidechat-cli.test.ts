import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import { HubServer } from "@nous/hub";
import { buildCli } from "./index.js";

const cleanups: Array<() => Promise<void> | void> = [];

afterEach(async () => {
  vi.restoreAllMocks();
  while (cleanups.length > 0) {
    const fn = cleanups.pop()!;
    await fn();
  }
});

async function runCli(args: string[]): Promise<string> {
  const chunks: string[] = [];
  vi.spyOn(console, "log").mockImplementation((msg?: unknown) => {
    chunks.push(typeof msg === "string" ? msg : JSON.stringify(msg));
  });
  const cli = buildCli();
  await cli.parseAsync(["node", "nous", ...args]);
  return chunks.join("\n");
}

describe("CLI sidechat commands", () => {
  it("lists, creates, updates, and asks sidechats via --json", async () => {
    const dir = mkdtempSync(join(tmpdir(), "nous-cli-sidechat-"));
    const token = "nous_cli_sidechat_token";
    const hub = new HubServer({
      host: "127.0.0.1",
      port: 0,
      dbPath: join(dir, "hub.db"),
      knowledgeDir: join(dir, "knowledge"),
      artifactDir: join(dir, "artifacts"),
      apiToken: token,
    });
    const addr = await hub.start();
    const baseUrl = `http://127.0.0.1:${addr.port}`;
    cleanups.push(async () => {
      await hub.stop();
      rmSync(dir, { recursive: true, force: true });
    });

    hub.orchestrator.upsertNode({
      id: "node_cli",
      name: "CLI Node",
      platform: "linux",
      arch: "x64",
      publicKey: "pk_cli",
      capabilities: {
        acpProviders: ["codex-acp"],
        herdrCore: false,
        agentBrowser: false,
        osSandbox: "none",
        cow: "none",
      },
      allowedRoots: [dir],
    });
    const bot = hub.orchestrator.createBot({
      id: "bot_cli",
      name: "CliBot",
      defaultNodeId: "node_cli",
      defaultProvider: "codex-acp",
      defaultModel: "gpt-5.4",
      permissionPolicy: "L1",
      homeDir: dir,
    });
    const parent = hub.orchestrator.createSession({ botId: bot.id, title: "CLI Parent" });

    const common = ["--hub", baseUrl, "--token", token, "--json"];

    const createdOut = JSON.parse(
      await runCli([...common, "sidechat", "create", parent.id, "--title", "CLI Audit", "--model", "gpt-5.4"]),
    ) as {
      sidechat: {
        id: string;
        title: string;
        canRun: boolean;
        permissionMode: string | null;
        effectivePermissionMode: string;
        closed: boolean;
      };
    };
    expect(createdOut.sidechat.title).toBe("CLI Audit");
    expect(createdOut.sidechat.permissionMode).toBeNull();
    expect(createdOut.sidechat.effectivePermissionMode).toBe("full_access");
    expect(createdOut.sidechat.canRun).toBe(true);

    const downgradedOut = JSON.parse(
      await runCli([...common, "sidechat", "update", createdOut.sidechat.id, "--no-can-run"]),
    ) as { sidechat: { canRun: boolean; permissionMode: string | null; effectivePermissionMode: string } };
    expect(downgradedOut.sidechat.canRun).toBe(false);
    expect(downgradedOut.sidechat.permissionMode).toBe("read_only");
    expect(downgradedOut.sidechat.effectivePermissionMode).toBe("read_only");

    const updatedOut = JSON.parse(
      await runCli([...common, "sidechat", "update", createdOut.sidechat.id, "--can-run", "--close"]),
    ) as { sidechat: { canRun: boolean; closed: boolean; permissionMode: string | null } };
    expect(updatedOut.sidechat.canRun).toBe(true);
    expect(updatedOut.sidechat.permissionMode).toBeNull();
    expect(updatedOut.sidechat.closed).toBe(true);

    const listOut = JSON.parse(await runCli([...common, "sidechat", "list", parent.id])) as {
      sidechats: Array<{ id: string }>;
    };
    expect(listOut.sidechats.map((s) => s.id)).toEqual([createdOut.sidechat.id]);

    const askOut = JSON.parse(
      await runCli([...common, "sidechat", "ask", parent.id, "Summarize current state"]),
    ) as { sidechatId: string; turn: { runId: string; turnIndex: number } };
    expect(askOut.sidechatId).toMatch(/^side_/);
    expect(askOut.turn.turnIndex).toBe(1);
  });
});
