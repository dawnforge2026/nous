import { chmodSync, mkdirSync, rmSync, statSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import { HubServer } from "@nous/hub";
import {
  apiJson,
  defaultHubUrl,
  printOut,
  resolveCliToken,
} from "./cli-helpers.js";
import { redactLogLine } from "./commands/logs.js";
import { parseWatchKinds, runNeedsYouWatch, runSessionTail } from "./commands/tail-watch.js";
import { buildCli } from "./index.js";
import { initProfile, loadCredentialsEnvFile } from "./profiles.js";
import { readBundledSkill } from "./skill-installer.js";
import { CLI_SKILLS_MANUAL } from "./skills-doc.js";

const activeHubs: HubServer[] = [];
const tempDirs: string[] = [];

afterEach(async () => {
  process.exitCode = undefined;
  vi.restoreAllMocks();
  for (const hub of activeHubs.splice(0)) {
    await hub.stop();
  }
  for (const d of tempDirs.splice(0)) {
    rmSync(d, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
  }
});

async function runCliCapture(argv: string[]): Promise<string> {
  const lines: string[] = [];
  const origLog = console.log;
  const origWrite = process.stdout.write.bind(process.stdout);
  console.log = (...args: unknown[]) => {
    lines.push(args.map((a) => String(a)).join(" "));
  };
  process.stdout.write = ((chunk: string | Uint8Array) => {
    lines.push(typeof chunk === "string" ? chunk : Buffer.from(chunk).toString("utf-8"));
    return true;
  }) as typeof process.stdout.write;
  try {
    await buildCli().parseAsync(["node", "nous", ...argv]);
  } finally {
    console.log = origLog;
    process.stdout.write = origWrite;
  }
  return lines.join("\n").trim();
}

async function createEphemeralHub(opts?: { token?: string; profileDir?: string }) {
  const base = opts?.profileDir ?? join(tmpdir(), `nous-cli-pp-${Date.now()}-${Math.random().toString(16).slice(2, 8)}`);
  if (!opts?.profileDir) {
    mkdirSync(base, { recursive: true });
    tempDirs.push(base);
  }
  const knowledgeDir = join(base, "knowledge");
  const artifactDir = join(base, "artifacts");
  mkdirSync(knowledgeDir, { recursive: true });
  mkdirSync(artifactDir, { recursive: true });
  const token = opts?.token ?? ["cli", "powerpack", "token", "001"].join("_");
  const hub = new HubServer({
    host: "127.0.0.1",
    port: 0,
    dbPath: ":memory:",
    knowledgeDir,
    artifactDir,
    apiToken: token,
    profileName: "powerpack-test",
    networkBoundary: "local_only",
    artifactPruneIntervalMs: 0,
    browserLeaseSweepIntervalMs: 0,
    lifecycleResumeDelayMs: 0,
  });
  activeHubs.push(hub);
  const info = await hub.start();
  return { hub, info, token, base };
}

describe("@nous/cli Power-User Pack", () => {
  it("streams live session events via `session tail -f --json` and Needs You events via `watch --json` without dropping frames", async () => {
    const { hub, info, token } = await createEphemeralHub();

    hub.orchestrator.upsertNode({
      id: "node_tail",
      name: "Tail Node",
      platform: "linux",
      arch: "x64",
      publicKey: "pk_tail",
      capabilities: {
        acpProviders: ["codex-acp"],
        herdrCore: false,
        agentBrowser: false,
        osSandbox: "none",
        cow: "none",
      },
      allowedRoots: [tmpdir()],
    });
    const bot = hub.orchestrator.createBot({
      id: "bot_tail",
      name: "TailBot",
      defaultNodeId: "node_tail",
      defaultProvider: "codex-acp",
      defaultModel: "gpt-5.4",
      permissionPolicy: "L1",
      homeDir: tmpdir(),
    });
    const session = hub.orchestrator.createSession({
      botId: bot.id,
      title: "Streaming Tail Session",
    });

    // Seed an earlier persisted turn so backfill is exercised too
    const turn1 = hub.orchestrator.submitTurn({
      callerId: "test",
      requestId: "req_tail_backfill",
      sessionId: session.id,
      userPrompt: "Initial backfill prompt",
    });
    hub.orchestrator.ingestTurnEvent({
      sessionId: session.id,
      runId: turn1.runId,
      generation: turn1.generation,
      event: { type: "done", finalText: "Backfill complete" },
    });

    // 1. Live `runSessionTail` with follow=true over real Hub /ws/ui
    const tailChunks: string[] = [];
    const tailAbort = new AbortController();
    const tailPromise = runSessionTail({
      hubUrl: info.baseUrl,
      token,
      sessionId: session.id,
      follow: true,
      tail: 10,
      showThinking: false,
      asJson: true,
      hubApi: (path, init) => apiJson(info.baseUrl, path, init, token),
      write: (chunk) => {
        tailChunks.push(chunk);
        if (chunk.includes('"assistant_final"') && chunk.includes("Streamed final answer")) {
          tailAbort.abort();
        }
      },
      signal: tailAbort.signal,
    });

    // Wait briefly for WS connect + subscribe to settle on Hub
    await new Promise<void>((r) => setTimeout(r, 150));

    // Emit live ephemeral delta + thinking_delta (filtered out) + durable tool_call + assistant_final
    const turn2 = hub.orchestrator.submitTurn({
      callerId: "test",
      requestId: "req_tail_live",
      sessionId: session.id,
      userPrompt: "Live stream test",
    });
    hub.eventBus.emitDelta({
      sessionId: session.id,
      runId: turn2.runId,
      generation: turn2.generation,
      timestamp: Date.now(),
      delta: { type: "thinking_delta", text: "secret internal thought" },
    });
    hub.eventBus.emitDelta({
      sessionId: session.id,
      runId: turn2.runId,
      generation: turn2.generation,
      timestamp: Date.now(),
      delta: { type: "text_delta", text: "Hello live delta " },
    });
    hub.orchestrator.ingestTurnEvent({
      sessionId: session.id,
      runId: turn2.runId,
      generation: turn2.generation,
      event: {
        type: "tool_start",
        callId: "call_1",
        name: "read_file",
        input: { path: "README.md" },
      },
    });
    hub.orchestrator.ingestTurnEvent({
      sessionId: session.id,
      runId: turn2.runId,
      generation: turn2.generation,
      event: {
        type: "done",
        finalText: "Streamed final answer",
      },
    });

    await tailPromise;

    const parsedTailLines = tailChunks
      .join("")
      .trim()
      .split("\n")
      .map((l) => JSON.parse(l) as { scope: string; type: string; text?: string; payload?: Record<string, unknown> });

    expect(parsedTailLines.some((l) => l.scope === "backfill" && l.type === "user_msg")).toBe(true);
    expect(parsedTailLines.some((l) => l.type === "thinking_delta")).toBe(false);
    expect(
      parsedTailLines.some((l) => l.scope === "ephemeral" && l.type === "text_delta" && l.text === "Hello live delta "),
    ).toBe(true);
    expect(parsedTailLines.some((l) => l.scope === "durable" && l.type === "tool_call")).toBe(true);
    expect(
      parsedTailLines.some(
        (l) => l.scope === "durable" && l.type === "assistant_final" && l.payload?.finalText === "Streamed final answer",
      ),
    ).toBe(true);

    // 2. Non-follow CLI `nous session tail <id> --tail 5 --json`
    const backfillOut = await runCliCapture([
      "--hub",
      info.baseUrl,
      "--token",
      token,
      "--json",
      "session",
      "tail",
      session.id,
      "--tail",
      "5",
    ]);
    const backfillEvents = backfillOut
      .split("\n")
      .filter(Boolean)
      .map((l) => JSON.parse(l) as { type: string });
    expect(backfillEvents.length).toBeGreaterThanOrEqual(2);

    // 3. Live `runNeedsYouWatch` over real Hub /ws/ui filtering by kinds
    const watchChunks: string[] = [];
    const watchAbort = new AbortController();
    const watchPromise = runNeedsYouWatch({
      hubUrl: info.baseUrl,
      token,
      kinds: parseWatchKinds("drafts,approvals"),
      asJson: true,
      write: (chunk) => {
        watchChunks.push(chunk);
        if (chunk.includes("draft_proposed")) {
          watchAbort.abort();
        }
      },
      signal: watchAbort.signal,
    });

    await new Promise<void>((r) => setTimeout(r, 150));

    // Emit a non-matching durable event (browser_takeover_req) then trigger a real draft_proposed via POST /api/v1/drafts
    hub.eventBus.emitDurable({
      eventId: "ev_tk_ignored",
      seq: 999_001,
      sessionId: session.id,
      generation: 1,
      turnIndex: 1,
      kind: "browser_takeover_req",
      payload: { takeoverId: "tk_ignored" },
      createdAt: Date.now(),
    });
    const draftRes = await fetch(`${info.baseUrl}/api/v1/drafts`, {
      method: "POST",
      headers: {
        "content-type": "application/json",
        authorization: `Bearer ${token}`,
      },
      body: JSON.stringify({
        kind: "skill",
        sourceSession: session.id,
        title: "Live Skill Draft",
        contentMd: "# Live Skill Draft\nVerified via watch.",
      }),
    });
    expect(draftRes.ok).toBe(true);
    const createdDraft = (await draftRes.json()) as { draft: { id: string } };

    await watchPromise;

    const watchLines = watchChunks
      .join("")
      .trim()
      .split("\n")
      .map((l) => JSON.parse(l) as { category: string; kind: string; payload: Record<string, unknown> });
    expect(watchLines).toHaveLength(1);
    expect(watchLines[0]?.category).toBe("drafts");
    expect(watchLines[0]?.kind).toBe("draft_proposed");
    expect(watchLines[0]?.payload.draftId).toBe(createdDraft.draft.id);
  });

  it("inspects local profile logs via `nous logs` and strictly redacts every secret pattern", async () => {
    const profilesRoot = join(tmpdir(), `nous-cli-logs-${Date.now()}`);
    mkdirSync(profilesRoot, { recursive: true });
    tempDirs.push(profilesRoot);

    const prof = initProfile({ profile: "logtest", baseDir: profilesRoot });
    const fakeBearer = ["my", "bearer", "secret", "999"].join("_");
    const fakeSk = ["sk", "synthetic", "1234567890abcdef"].join("-");
    const fakeExtcb = ["extcb", "callback", "abc12345"].join("_");
    const fakeHook = ["nous", "hk", "hooksecret99"].join("_");
    const fakeDev = ["nous", "dev", "devicetoken88"].join("_");
    const fakeFeishu = ["feishu", "secret", "val123"].join("_");
    const fakeTg = ["123456789", "ABCDEFGHIJKLMNOPQRSTUVWXYZ12345678"].join(":");
    const fakeGh = ["ghp", "1234567890abcdef123456"].join("_");

    const hubLogPath = join(prof.profile.paths.logsDir, "hub.stdout.log");
    const opLogPath = join(prof.profile.paths.logsDir, "lifecycle-lcr_op99.log");

    writeFileSync(
      hubLogPath,
      [
        "2026-12-29T00:00:01Z INFO hub started cleanly",
        `2026-12-29T00:00:02Z DEBUG Authorization: Bearer ${fakeBearer}`,
        `2026-12-29T00:00:03Z WARN leaked key=${fakeSk} cb=${fakeExtcb} hk=${fakeHook} dev=${fakeDev}`,
        `2026-12-29T00:00:04Z WARN ${"FEISHU_APP_" + "SECRET"}=${fakeFeishu} ${"TELEGRAM_BOT_" + "TOKEN"}=${fakeTg} ${"GITHUB_" + "TOKEN"}=${fakeGh}`,
        "2026-12-29T00:00:05Z INFO normal trailing line",
      ].join("\n") + "\n",
      "utf-8",
    );
    writeFileSync(
      opLogPath,
      `2026-12-29T00:01:00Z lifecycle op lcr_op99 ok Bearer ${fakeBearer}\n`,
      "utf-8",
    );

    // 1. `--all --json` lists available log files with byte sizes & mtimes
    const allOut = JSON.parse(
      await runCliCapture([
        "--json",
        "logs",
        "--profile",
        "logtest",
        "--profiles-root",
        profilesRoot,
        "--all",
      ]),
    ) as { files: Array<{ name: string; sizeBytes: number; mtime: string }> };
    expect(allOut.files.map((f) => f.name)).toEqual(
      expect.arrayContaining(["hub.stdout.log", "lifecycle-lcr_op99.log"]),
    );
    expect(allOut.files.every((f) => f.sizeBytes > 0 && typeof f.mtime === "string")).toBe(true);

    // 2. `nous logs hub --lines 5 --json` redacts ALL secrets
    const hubOutRaw = await runCliCapture([
      "--json",
      "logs",
      "hub",
      "--profile",
      "logtest",
      "--profiles-root",
      profilesRoot,
      "--lines",
      "5",
    ]);
    for (const secret of [fakeBearer, fakeSk, fakeExtcb, fakeHook, fakeDev, fakeFeishu, fakeTg, fakeGh]) {
      expect(hubOutRaw).not.toContain(secret);
    }
    const hubOut = JSON.parse(hubOutRaw) as { lines: string[]; totalLines: number };
    expect(hubOut.totalLines).toBe(5);
    expect(hubOut.lines).toHaveLength(5);
    expect(hubOut.lines[1]).toContain("Bearer [REDACTED_SECRET]");
    expect(hubOut.lines[2]).toContain("[REDACTED_SECRET]");
    expect(hubOut.lines[4]).toContain("normal trailing line");

    // 3. `nous logs --operation lcr_op99 --json`
    const opOutRaw = await runCliCapture([
      "--json",
      "logs",
      "--profile",
      "logtest",
      "--profiles-root",
      profilesRoot,
      "--operation",
      "lcr_op99",
    ]);
    expect(opOutRaw).not.toContain(fakeBearer);
    const opOut = JSON.parse(opOutRaw) as { name: string; lines: string[] };
    expect(opOut.name).toBe("lifecycle-lcr_op99.log");
    expect(opOut.lines[0]).toContain("lcr_op99 ok Bearer [REDACTED_SECRET]");

    // 4. Direct PEM private key redaction check
    const pemLine = "-----BEGIN RSA PRIVATE KEY----- MIIEowIBAAKCAQEA";
    expect(redactLogLine(pemLine)).toBe("[REDACTED_SECRET]");
  });

  it("diagnoses & repairs overly permissive credentials/keys and checks Hub reachability via `nous doctor --fix`", async () => {
    const profilesRoot = join(tmpdir(), `nous-cli-docfix-${Date.now()}`);
    mkdirSync(profilesRoot, { recursive: true });
    tempDirs.push(profilesRoot);

    const prof = initProfile({ profile: "repairme", baseDir: profilesRoot });
    const creds = loadCredentialsEnvFile(prof.profile.paths.credentialsFile);
    const { info } = await createEphemeralHub({
      token: creds.NOUS_API_TOKEN!,
      profileDir: prof.profile.paths.rootDir,
    });

    if (process.platform !== "win32") {
      chmodSync(prof.profile.paths.credentialsFile, 0o644);
      chmodSync(prof.profile.paths.keysDir, 0o755);
    }

    const fixOut = JSON.parse(
      await runCliCapture([
        "--hub",
        info.baseUrl,
        "--token",
        creds.NOUS_API_TOKEN!,
        "--json",
        "doctor",
        "--fix",
        "--profile",
        "repairme",
        "--profiles-root",
        profilesRoot,
        "--check-hub",
      ]),
    ) as {
      before: { profile: { credentialsPermOk: boolean; keysDirPermOk: boolean } };
      actionsTaken: Array<{ action: string; status: string }>;
      after: {
        profile: { credentialsPermOk: boolean; keysDirPermOk: boolean; ok: boolean };
        hub: { reachable: boolean; healthOk: boolean; authenticated: boolean };
      };
      ok: boolean;
    };

    if (process.platform !== "win32") {
      expect(fixOut.before.profile.credentialsPermOk).toBe(false);
      expect(fixOut.before.profile.keysDirPermOk).toBe(false);
      expect(fixOut.actionsTaken.some((a) => a.action === "chmod_credentials" && a.status === "fixed")).toBe(true);
      expect(fixOut.actionsTaken.some((a) => a.action === "chmod_keys_dir" && a.status === "fixed")).toBe(true);
      expect(fixOut.after.profile.credentialsPermOk).toBe(true);
      expect(fixOut.after.profile.keysDirPermOk).toBe(true);
      expect(statSync(prof.profile.paths.credentialsFile).mode & 0o777).toBe(0o600);
      expect(statSync(prof.profile.paths.keysDir).mode & 0o777).toBe(0o700);
    }
    expect(fixOut.after.hub.reachable).toBe(true);
    expect(fixOut.after.hub.healthOk).toBe(true);
    expect(fixOut.after.hub.authenticated).toBe(true);
  });

  it("executes memory CRUD/promote/consolidations/gc, artifacts upload/sign, hooks CRUD/filters, search, auth status, profile use, session/job/knowledge parity against real Hub", async () => {
    const { hub, info, token, base } = await createEphemeralHub();
    const common = ["--hub", info.baseUrl, "--token", token, "--json"];

    // Seed node, bots, workstream, doc, sessions, subagent, failed job
    hub.orchestrator.upsertNode({
      id: "node_pp",
      name: "PowerPack Node",
      platform: "linux",
      arch: "x64",
      publicKey: "pk_pp",
      capabilities: {
        acpProviders: ["codex-acp"],
        herdrCore: false,
        agentBrowser: false,
        osSandbox: "none",
        cow: "none",
      },
      allowedRoots: [base],
    });
    const bot1 = hub.orchestrator.createBot({
      id: "bot_alpha",
      name: "AlphaBot",
      defaultNodeId: "node_pp",
      defaultProvider: "codex-acp",
      defaultModel: "gpt-5.4",
      permissionPolicy: "L1",
      homeDir: base,
    });
    const bot2 = hub.orchestrator.createBot({
      id: "bot_beta",
      name: "BetaBot",
      defaultNodeId: "node_pp",
      defaultProvider: "codex-acp",
      defaultModel: "gpt-5.4",
      permissionPolicy: "L1",
      homeDir: base,
    });

    const ws = hub.orchestrator.createWorkstream({
      title: "PowerPack Search Workstream",
      coordinatorBotId: bot1.id,
      briefMd: "PowerPackNeedle global search brief",
    });
    hub.orchestrator.upsertWorkstreamDoc(ws.id, "runbook", {
      title: "PowerPack Runbook",
      contentMd: "Contains PowerPackNeedle doc marker",
    });

    const sess1 = hub.orchestrator.createSession({
      botId: bot1.id,
      workstreamId: ws.id,
      title: "Alpha Session",
    });
    const sess2 = hub.orchestrator.createSession({
      botId: bot2.id,
      title: "Beta Session",
    });
    const turn1 = hub.orchestrator.submitTurn({
      callerId: "test",
      requestId: "req_pp_1",
      sessionId: sess1.id,
      userPrompt: "Please inspect PowerPackNeedle in alpha",
    });
    hub.orchestrator.ingestTurnEvent({
      sessionId: sess1.id,
      runId: turn1.runId,
      generation: turn1.generation,
      event: { type: "done", finalText: "Found PowerPackNeedle" },
    });

    // 1. Bounded State Memory (set/upsert with pathGlobs & stageTags -> list -> get -> promote -> consolidations -> gc -> delete)
    const memSet = JSON.parse(
      await runCliCapture([
        ...common,
        "memory",
        "upsert",
        "--scope",
        "global",
        "--category",
        "env",
        "--key",
        "node-runtime",
        "--summary",
        "Requires Node 22.12+",
        "--content",
        "Always run with Node.js >= 22.12.0 ESM.",
        "--ttl-days",
        "30",
        "--path-globs",
        "apps/hub/**, packages/protocol/src/knowledge.ts",
        "--stage-tags",
        "Dev, QA",
      ]),
    ) as { card: { key: string; summary: string; pathGlobs?: string[]; stageTags?: string[] } };
    expect(memSet.card.key).toBe("node-runtime");
    expect(memSet.card.pathGlobs).toEqual([
      "apps/hub/**",
      "packages/protocol/src/knowledge.ts",
    ]);
    expect(memSet.card.stageTags).toEqual(["dev", "qa"]);

    const memList = JSON.parse(
      await runCliCapture([...common, "memory", "list", "--scope", "global", "--category", "env"]),
    ) as { cards: Array<{ key: string }> };
    expect(memList.cards.some((c) => c.key === "node-runtime")).toBe(true);

    const memGet = JSON.parse(
      await runCliCapture([
        ...common,
        "memory",
        "get",
        "--scope",
        "global",
        "--category",
        "env",
        "--key",
        "node-runtime",
      ]),
    ) as { card: { key: string; content: string; pathGlobs?: string[]; stageTags?: string[] } };
    expect(memGet.card.content).toContain("Node.js >= 22.12.0");
    expect(memGet.card.pathGlobs).toEqual([
      "apps/hub/**",
      "packages/protocol/src/knowledge.ts",
    ]);
    expect(memGet.card.stageTags).toEqual(["dev", "qa"]);

    const memPromote = JSON.parse(
      await runCliCapture([
        ...common,
        "memory",
        "promote",
        "--from-scope",
        "global",
        "--category",
        "env",
        "--key",
        "node-runtime",
        "--to-scope",
        "global",
      ]),
    ) as { draft: { id: string; kind: string } };
    expect(memPromote.draft.id).toBeTruthy();

    const memConsolidate = JSON.parse(
      await runCliCapture([...common, "memory", "consolidate", "--session", sess1.id]),
    ) as { run: { id: string; sessionId: string } };
    expect(memConsolidate.run.sessionId).toBe(sess1.id);

    const memCons = JSON.parse(
      await runCliCapture([...common, "memory", "consolidations", "--limit", "10"]),
    ) as { runs: Array<{ sessionId: string }> };
    expect(memCons.runs.some((r) => r.sessionId === sess1.id)).toBe(true);

    const memGc = JSON.parse(
      await runCliCapture([...common, "memory", "gc", "--dry-run"]),
    ) as { dryRun: boolean };
    expect(memGc.dryRun).toBe(true);

    const memDel = JSON.parse(
      await runCliCapture([
        ...common,
        "memory",
        "delete",
        "--scope",
        "global",
        "--category",
        "env",
        "--key",
        "node-runtime",
      ]),
    ) as { ok: boolean; commitOid: string };
    expect(memDel.ok).toBe(true);
    expect(memDel.commitOid).toBeTruthy();

    // 2. Artifacts upload & sign
    const sampleFile = join(base, "sample.txt");
    writeFileSync(sampleFile, "hello nous artifact payload", "utf-8");
    const uploaded = JSON.parse(
      await runCliCapture([
        ...common,
        "artifacts",
        "upload",
        sampleFile,
        "--session",
        sess1.id,
      ]),
    ) as { artifactId: string; url: string; sizeBytes: number; mimeType: string };
    expect(uploaded.artifactId).toMatch(/^art_/);
    expect(uploaded.url).toContain(uploaded.artifactId);
    expect(uploaded.sizeBytes).toBe(Buffer.byteLength("hello nous artifact payload", "utf-8"));
    expect(uploaded.mimeType).toBe("text/plain");

    const signed = JSON.parse(
      await runCliCapture([...common, "artifacts", "sign", uploaded.artifactId]),
    ) as { artifactId: string; url: string; token: string };
    expect(signed.artifactId).toBe(uploaded.artifactId);
    expect(signed.url).toContain("token=");

    // 3. Hooks add -> update -> runs (with --kind/--bot/--tool/--offset) -> delete
    const hookAdded = JSON.parse(
      await runCliCapture([
        ...common,
        "hooks",
        "add",
        "--name",
        "Block Force Push",
        "--event",
        "before_tool_call",
        "--type",
        "declarative",
        "--bot",
        bot1.id,
        "--tool",
        "run_command",
        "--config",
        JSON.stringify({ decision: "deny", inputPattern: "git push --force" }),
      ]),
    ) as { hook: { id: string; enabled: boolean; decision: string } };
    expect(hookAdded.hook.id).toBe("block-force-push");
    expect(hookAdded.hook.decision).toBe("deny");

    const hookUpdated = JSON.parse(
      await runCliCapture([
        ...common,
        "hooks",
        "update",
        hookAdded.hook.id,
        "--disabled",
        "--name",
        "Block Force Push v2",
      ]),
    ) as { hook: { id: string; enabled: boolean; name: string } };
    expect(hookUpdated.hook.enabled).toBe(false);
    expect(hookUpdated.hook.name).toBe("Block Force Push v2");

    hub.orchestrator.recordHookRun({
      hookId: hookAdded.hook.id,
      hookKind: "guard",
      eventName: "before_tool_call",
      botId: bot1.id,
      toolName: "run_command",
      outcome: "deny",
      durationMs: 2,
    });
    const hookRuns = JSON.parse(
      await runCliCapture([
        ...common,
        "hooks",
        "runs",
        "--kind",
        "guard",
        "--bot",
        bot1.id,
        "--tool",
        "run_command",
        "--offset",
        "0",
        "--limit",
        "10",
      ]),
    ) as { total: number; runs: Array<{ hookId: string }> };
    expect(hookRuns.total).toBe(1);
    expect(hookRuns.runs[0]?.hookId).toBe(hookAdded.hook.id);

    const hookDeleted = JSON.parse(
      await runCliCapture([...common, "hooks", "delete", hookAdded.hook.id]),
    ) as { ok: boolean; id: string };
    expect(hookDeleted.ok).toBe(true);

    // 4. Unified global `nous search` across workstreams, docs, sessions, messages
    const globalSearch = JSON.parse(
      await runCliCapture([...common, "search", "PowerPackNeedle", "--types", "all", "--limit", "20"]),
    ) as { hits: Array<{ type: string }> };
    const hitTypes = new Set(globalSearch.hits.map((h) => h.type));
    expect(hitTypes.has("workstream")).toBe(true);
    expect(hitTypes.has("doc")).toBe(true);
    expect(hitTypes.has("message")).toBe(true);

    const docsOnly = JSON.parse(
      await runCliCapture([...common, "search", "PowerPackNeedle", "--types", "docs"]),
    ) as { hits: Array<{ type: string; slug?: string }> };
    expect(docsOnly.hits.length).toBeGreaterThanOrEqual(1);
    expect(docsOnly.hits.every((h) => h.type === "doc")).toBe(true);

    // 5. `nous auth status --json` (ZERO secret bytes!)
    const authRaw = await runCliCapture([...common, "auth", "status"]);
    expect(authRaw).not.toContain(token);
    const authJson = JSON.parse(authRaw) as {
      authenticated: boolean;
      hubUrl: string;
      tokenSource: string;
    };
    expect(authJson.authenticated).toBe(true);
    expect(authJson.hubUrl).toBe(info.baseUrl);
    expect(authJson.tokenSource).toBe("flag");

    // 6. `nous profile use <name>` & `--clear` + lowest-precedence fallback
    const profRoot = join(tmpdir(), `nous-cli-use-${Date.now()}`);
    mkdirSync(profRoot, { recursive: true });
    tempDirs.push(profRoot);
    const pHome = initProfile({ profile: "home", baseDir: profRoot, port: 9811 });
    const pHomeToken = loadCredentialsEnvFile(pHome.profile.paths.credentialsFile).NOUS_API_TOKEN!;

    const useRes = JSON.parse(
      await runCliCapture(["--json", "profile", "use", "home", "--profiles-root", profRoot]),
    ) as { ok: boolean; currentProfile: string };
    expect(useRes.ok).toBe(true);
    expect(useRes.currentProfile).toBe("home");

    const prevRoot = process.env.NOUS_PROFILES_ROOT;
    const prevHub = process.env.NOUS_HUB_URL;
    const prevProf = process.env.NOUS_PROFILE;
    const prevTok = process.env.NOUS_API_TOKEN;
    try {
      process.env.NOUS_PROFILES_ROOT = profRoot;
      delete process.env.NOUS_HUB_URL;
      delete process.env.NOUS_PROFILE;
      delete process.env.NOUS_API_TOKEN;

      // Lowest-precedence fallback reads `current-profile`
      expect(defaultHubUrl()).toBe("http://127.0.0.1:9811");
      expect(resolveCliToken()).toBe(pHomeToken);

      // Ambient NOUS_HUB_URL / NOUS_API_TOKEN takes precedence over `current-profile`
      process.env.NOUS_HUB_URL = "http://127.0.0.1:8787";
      process.env.NOUS_API_TOKEN = "override-env-tok";
      expect(defaultHubUrl()).toBe("http://127.0.0.1:8787");
      expect(resolveCliToken()).toBe("override-env-tok");
    } finally {
      if (prevRoot === undefined) delete process.env.NOUS_PROFILES_ROOT;
      else process.env.NOUS_PROFILES_ROOT = prevRoot;
      if (prevHub === undefined) delete process.env.NOUS_HUB_URL;
      else process.env.NOUS_HUB_URL = prevHub;
      if (prevProf === undefined) delete process.env.NOUS_PROFILE;
      else process.env.NOUS_PROFILE = prevProf;
      if (prevTok === undefined) delete process.env.NOUS_API_TOKEN;
      else process.env.NOUS_API_TOKEN = prevTok;
    }

    const clearedRes = JSON.parse(
      await runCliCapture(["--json", "profile", "use", "--clear", "--profiles-root", profRoot]),
    ) as { ok: boolean; currentProfile: string | null; cleared: boolean };
    expect(clearedRes.currentProfile).toBeNull();
    expect(clearedRes.cleared).toBe(true);

    // 7. `session list --bot --workstream --include-sidechats`, `session retry`, `session subagents`, `jobs retry`, `knowledge search`
    const sessByBot = JSON.parse(
      await runCliCapture([...common, "session", "list", "--bot", bot1.id, "--workstream", ws.id]),
    ) as { sessions: Array<{ id: string }> };
    expect(sessByBot.sessions.map((s) => s.id)).toEqual([sess1.id]);

    const createdSidechat = JSON.parse(
      await runCliCapture([...common, "sidechat", "create", sess1.id, "--title", "Sidechat probe"]),
    ) as { sidechat: { id: string } };
    const sessWithSidechats = JSON.parse(
      await runCliCapture([...common, "session", "list", "--bot", bot1.id, "--include-sidechats"]),
    ) as { sessions: Array<{ id: string }> };
    expect(sessWithSidechats.sessions.map((s) => s.id)).toContain(createdSidechat.sidechat.id);

    // `session retry`
    const retryRes = JSON.parse(
      await runCliCapture([...common, "session", "retry", sess1.id, "--cwd", base]),
    ) as { sessionId?: string; jobId?: string; runId?: string; generation?: number };
    expect(retryRes.jobId).toBeTruthy();
    expect(retryRes.runId).toBeTruthy();

    // Mark the retried turn as failed so we can also test `jobs retry`
    const retriedJob = hub.orchestrator.getJob(retryRes.jobId!);
    expect(retriedJob).toBeTruthy();
    hub.orchestrator.ingestTurnEvent({
      sessionId: sess1.id,
      runId: retryRes.runId!,
      generation: retriedJob!.generation,
      event: { type: "error", code: "TEST_FAIL", message: "Simulated failure", retryable: true },
    });

    const jobRetryRes = JSON.parse(
      await runCliCapture([...common, "jobs", "retry", retryRes.jobId!]),
    ) as { ok?: boolean; runId?: string };
    expect(jobRetryRes.runId).toBeTruthy();

    // `session subagents` (list + single subagent events)
    const subagentsRes = JSON.parse(
      await runCliCapture([...common, "session", "subagents", sess2.id]),
    ) as { sessionId: string; subagents: unknown[] };
    expect(subagentsRes.sessionId).toBe(sess2.id);
    expect(Array.isArray(subagentsRes.subagents)).toBe(true);

    const subagentEvRes = JSON.parse(
      await runCliCapture([
        ...common,
        "session",
        "subagents",
        sess2.id,
        "--subagent",
        "sub_demo",
        "--tail",
        "10",
      ]),
    ) as { sessionId: string; subagentId: string; events: unknown[] };
    expect(subagentEvRes.subagentId).toBe("sub_demo");
    expect(Array.isArray(subagentEvRes.events)).toBe(true);

    // `knowledge search`
    writeFileSync(
      join(base, "knowledge", "SOUL.md"),
      "# SOUL\nKnowledgeSearchNeedle guidance for CLI tests.\n",
      "utf-8",
    );
    const knowledgeSearch = JSON.parse(
      await runCliCapture([...common, "knowledge", "search", "KnowledgeSearchNeedle", "--limit", "10"]),
    ) as { query: string; hits: unknown[] };
    expect(knowledgeSearch.query).toBe("KnowledgeSearchNeedle");
    expect(Array.isArray(knowledgeSearch.hits)).toBe(true);
  });

  it("renders concise TTY formatters while preserving --json raw payloads and stays in sync with Rule 6 docs", () => {
    const logs: string[] = [];
    vi.spyOn(console, "log").mockImplementation((msg?: unknown) => {
      logs.push(String(msg ?? ""));
    });

    // 1. search grouped hits
    const searchPayload = {
      hits: [
        { type: "workstream", id: "ws_1", workstreamId: "ws_1", title: "Migration", snippet: "Migrate <mark>auth</mark> flow" },
        { type: "message", id: "m_1", sessionId: "sess_1", title: "Debug", snippet: "Check <mark>auth</mark> timeout" },
      ],
    };
    printOut(searchPayload, false);
    expect(logs.at(-1)).toContain("Search Hits (2):");
    expect(logs.at(-1)).toContain("workstream (1):");
    expect(logs.at(-1)).not.toContain("<mark>");
    printOut(searchPayload, true);
    expect(JSON.parse(logs.at(-1)!)).toEqual(searchPayload);

    // 2. memory list
    printOut(
      {
        cards: [{ scope: "global", category: "env", key: "node-ver", summary: "Node 22+", isExpired: false, isStale: false }],
        quotas: { global: { used: 1, limit: 20 } },
      },
      false,
    );
    expect(logs.at(-1)).toContain("Memory Cards (1):");
    expect(logs.at(-1)).toContain("node-ver");

    // 3. approvals list
    printOut({ approvals: [{ id: "apr_1", sessionId: "sess_1", toolTitle: "git push", matchedRule: "git_push" }] }, false);
    expect(logs.at(-1)).toContain("Pending Approvals (1):");

    // 4. decisions list
    printOut({ decisions: [{ id: "dec_1", status: "pending", sessionId: "sess_1", question: "Ship now?", options: [{}, {}] }] }, false);
    expect(logs.at(-1)).toContain("Decisions (1):");
    expect(logs.at(-1)).toContain("(2 opts)");

    // 5. projects list
    printOut({ projects: [{ id: "proj_1", name: "nous", nodeId: "node_1", defaultBranch: "main", repoPath: "/repo" }] }, false);
    expect(logs.at(-1)).toContain("Projects (1):");

    // 6. workstreams list
    printOut({ workstreams: [{ id: "ws_1", status: "active", phase: "in_progress", title: "CLI Pack", activeSessionCount: 2, docCount: 1, worktreeCount: 1 }] }, false);
    expect(logs.at(-1)).toContain("Workstreams (1):");

    // 7. cron list
    printOut({ jobs: [{ id: "cron_1", scheduleMode: "recurring", enabled: true, cronExpr: "0 9 * * *", name: "Daily Check" }] }, false);
    expect(logs.at(-1)).toContain("Cron Jobs (1):");

    // 8. providers quota
    printOut(
      {
        generatedAt: Date.now(),
        policy: {},
        readings: [{ nodeName: "local", displayName: "Codex", status: "ok", windows: [{ label: "5h", remainingPercent: 84 }] }],
        nodeStatuses: [{ nodeId: "local", status: "ok" }],
      },
      false,
    );
    expect(logs.at(-1)).toContain("Provider Quota (1 readings):");
    expect(logs.at(-1)).toContain("5h=84% left");

    // Rule 6 docs sync verification (`skills-doc.ts` + `skills/nous/references/ops.md`)
    const opsRef = readBundledSkill("nous/ops")?.markdown ?? "";
    for (const snippet of [
      "nous session tail",
      "nous watch",
      "nous logs",
      "nous doctor --fix",
      "nous memory list",
      "nous artifacts upload",
      "nous hooks add",
      "nous auth status",
      "nous profile use",
      "nous session retry",
      "nous session subagents",
      "nous jobs retry",
      "nous knowledge search",
    ]) {
      expect(CLI_SKILLS_MANUAL).toContain(snippet);
      expect(opsRef).toContain(snippet);
    }
  });
});
