import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  rmSync,
  symlinkSync,
  utimesSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { buildNousHubMcpServerName } from "@nous/protocol";
import {
  DEFAULT_MCP_SCHEMA_GC_TTL_MS,
  deriveProviderMcpSchemaDirs,
  pruneStaleMcpSchemaDirs,
  STALE_MCP_SCHEMA_DIR_RE,
} from "./mcp-schema-gc.js";
import { NodeAgent } from "./node-agent.js";

const tempDirs: string[] = [];

function makeTempDir(prefix: string): string {
  const dir = mkdtempSync(join(tmpdir(), prefix));
  tempDirs.push(dir);
  return dir;
}

function setAge(targetPath: string, nowMs: number, ageMs: number): void {
  const ts = new Date(nowMs - ageMs);
  utimesSync(targetPath, ts, ts);
}

afterEach(() => {
  while (tempDirs.length > 0) {
    rmSync(tempDirs.pop()!, { recursive: true, force: true });
  }
});

describe("MCP schema directory GC (nous-hub_<hex>)", () => {
  it("enforces strict regex matching for session-scoped nous-hub_<hex> names only", () => {
    expect(STALE_MCP_SCHEMA_DIR_RE.test("nous-hub_91edb612")).toBe(true);
    expect(STALE_MCP_SCHEMA_DIR_RE.test("nous-hub_0123456789abcdef")).toBe(true);

    // Must NEVER match legacy nous-hub, short hex, uppercase, non-hex, dash, or third-party names
    expect(STALE_MCP_SCHEMA_DIR_RE.test("nous-hub")).toBe(false);
    expect(STALE_MCP_SCHEMA_DIR_RE.test("nous-hub_")).toBe(false);
    expect(STALE_MCP_SCHEMA_DIR_RE.test("nous-hub_1234567")).toBe(false);
    expect(STALE_MCP_SCHEMA_DIR_RE.test("nous-hub_ABCDEF12")).toBe(false);
    expect(STALE_MCP_SCHEMA_DIR_RE.test("nous-hub_1234567g")).toBe(false);
    expect(STALE_MCP_SCHEMA_DIR_RE.test("nous-hub-91edb612")).toBe(false);
    expect(STALE_MCP_SCHEMA_DIR_RE.test("context7")).toBe(false);
    expect(STALE_MCP_SCHEMA_DIR_RE.test("other-nous-hub_91edb612")).toBe(false);
  });

  it("derives deduplicated <geminiDir>/<appDataDir>/mcp directories from provider args", () => {
    const base = makeTempDir("nous-mcp-gc-derive-");
    const geminiA = join(base, "gemini-a");
    const geminiB = join(base, "gemini-b");
    const absAppData = join(base, "abs-app-data");

    const dirs = deriveProviderMcpSchemaDirs([
      { args: ["acp", "--gemini-dir", geminiA, "--app-data-dir", "nous-work-agy"] },
      // Duplicate using = syntax
      { args: ["acp", `--gemini-dir=${geminiA}`, "--app-data-dir=nous-work-agy"] },
      // Absolute --app-data-dir
      { args: ["acp", `--gemini-dir=${geminiB}`, `--app-data-dir=${absAppData}`] },
      // Missing --app-data-dir -> ignored (never scans default ~/.gemini)
      { args: ["acp", "--gemini-dir", geminiB] },
      // Missing --gemini-dir -> ignored
      { args: ["acp", "--app-data-dir", "nous-home-agy"] },
      // Unrelated provider
      { args: ["--agent-dir", join(base, "pi")] },
    ]);

    expect(dirs).toEqual([
      resolve(geminiA, "nous-work-agy", "mcp"),
      resolve(absAppData, "mcp"),
    ]);
  });

  it("prunes only stale inactive nous-hub_<hex> dirs while protecting fresh, active, non-matching, and symlink entries", () => {
    const base = makeTempDir("nous-mcp-gc-prune-");
    const mcpDir = join(base, "gemini", "nous-oss-agy", "mcp");
    const outsideDir = join(base, "outside-precious-dir");
    mkdirSync(mcpDir, { recursive: true });
    mkdirSync(outsideDir, { recursive: true });
    writeFileSync(join(outsideDir, "keep.txt"), "do not delete", "utf8");

    const nowMs = Math.floor(Date.now() / 1000) * 1000;
    const staleAgeMs = DEFAULT_MCP_SCHEMA_GC_TTL_MS + 60 * 60 * 1000; // 25h
    const freshAgeMs = DEFAULT_MCP_SCHEMA_GC_TTL_MS - 60 * 60 * 1000; // 23h

    // 1. Stale inactive session dirs -> MUST be pruned
    const stale1 = join(mcpDir, "nous-hub_deadbeef");
    const stale2 = join(mcpDir, "nous-hub_0123456789abcdef");
    mkdirSync(stale1);
    writeFileSync(join(stale1, "nous_session_status.json"), "{}", "utf8");
    mkdirSync(stale2);
    setAge(stale1, nowMs, staleAgeMs);
    setAge(stale2, nowMs, staleAgeMs);

    // 2. Stale ACTIVE session dir -> MUST be protected
    const activeName = buildNousHubMcpServerName("sess_active_123");
    const activeDir = join(mcpDir, activeName);
    mkdirSync(activeDir);
    setAge(activeDir, nowMs, staleAgeMs);

    // 3. Fresh (< TTL) and exact-boundary (= TTL) dirs -> MUST be protected
    const freshDir = join(mcpDir, "nous-hub_1111aaaa");
    const boundaryDir = join(mcpDir, "nous-hub_2222bbbb");
    mkdirSync(freshDir);
    mkdirSync(boundaryDir);
    setAge(freshDir, nowMs, freshAgeMs);
    setAge(boundaryDir, nowMs, DEFAULT_MCP_SCHEMA_GC_TTL_MS);

    // 4. Non-matching dirs (legacy nous-hub, third-party, invalid patterns) -> MUST NEVER be touched even if stale
    const keepNames = [
      "nous-hub",
      "context7",
      "nous-hub_1234567",
      "nous-hub_ABCDEF12",
      "nous-hub-deadbeef",
    ];
    for (const name of keepNames) {
      const p = join(mcpDir, name);
      mkdirSync(p);
      setAge(p, nowMs, staleAgeMs);
    }

    // 5. Regular file matching regex -> MUST NOT be deleted
    const regularFile = join(mcpDir, "nous-hub_3333cccc");
    writeFileSync(regularFile, "not a dir", "utf8");
    setAge(regularFile, nowMs, staleAgeMs);

    // 6. Symlink matching regex pointing outside -> MUST be skipped and target untouched
    const symlinkEntry = join(mcpDir, "nous-hub_4444dddd");
    symlinkSync(outsideDir, symlinkEntry, process.platform === "win32" ? "junction" : "dir");

    const logs: string[] = [];
    const res = pruneStaleMcpSchemaDirs({
      mcpDirs: [mcpDir, join(base, "nonexistent", "mcp")],
      activeServerNames: new Set([activeName]),
      nowMs,
      logger: (msg) => logs.push(msg),
    });

    expect(res.scannedMcpDirs).toBe(1);
    expect(res.errors).toEqual([]);
    expect(res.pruned).toHaveLength(2);
    expect(existsSync(stale1)).toBe(false);
    expect(existsSync(stale2)).toBe(false);

    // Active, fresh, boundary, non-matching, regular file, and symlink target all preserved
    expect(existsSync(activeDir)).toBe(true);
    expect(res.skippedActive).toHaveLength(1);
    expect(existsSync(freshDir)).toBe(true);
    expect(existsSync(boundaryDir)).toBe(true);
    expect(res.skippedFresh).toHaveLength(2);
    for (const name of keepNames) {
      expect(existsSync(join(mcpDir, name))).toBe(true);
    }
    expect(existsSync(regularFile)).toBe(true);
    expect(existsSync(outsideDir)).toBe(true);
    expect(existsSync(join(outsideDir, "keep.txt"))).toBe(true);
    expect(res.skippedUnsafe).toHaveLength(1);

    // Logged compact summary once
    expect(logs).toHaveLength(1);
    expect(logs[0]).toContain("pruned 2 stale dir(s)");
  });

  it("skips a symlinked mcp root directory without deleting its target contents", () => {
    const base = makeTempDir("nous-mcp-gc-symlink-root-");
    const realTarget = join(base, "real-target");
    const symlinkMcp = join(base, "symlink-mcp");
    mkdirSync(realTarget, { recursive: true });
    const staleInside = join(realTarget, "nous-hub_deadbeef");
    mkdirSync(staleInside);
    const nowMs = Date.now();
    setAge(staleInside, nowMs, DEFAULT_MCP_SCHEMA_GC_TTL_MS + 3_600_000);
    symlinkSync(realTarget, symlinkMcp, process.platform === "win32" ? "junction" : "dir");

    const logs: string[] = [];
    const res = pruneStaleMcpSchemaDirs({
      mcpDirs: [symlinkMcp],
      nowMs,
      logger: (msg) => logs.push(msg),
    });

    expect(res.scannedMcpDirs).toBe(0);
    expect(res.pruned).toEqual([]);
    expect(res.skippedUnsafe).toEqual([symlinkMcp]);
    expect(existsSync(staleInside)).toBe(true);
    expect(logs).toEqual([]);
  });

  it("integrates with NodeAgent.pruneStaleMcpSchemaDirs and protects active runs' session MCP dirs", async () => {
    const base = makeTempDir("nous-mcp-gc-agent-");
    const geminiDir = join(base, "gemini");
    const appDataName = "nous-test-agy";
    const mcpDir = join(geminiDir, appDataName, "mcp");
    mkdirSync(mcpDir, { recursive: true });

    const nowMs = Date.now();
    const staleAgeMs = DEFAULT_MCP_SCHEMA_GC_TTL_MS + 2 * 60 * 60 * 1000;
    const orphanDir = join(mcpDir, "nous-hub_abcdef01");
    const activeSessionId = "sess_live_turn_42";
    const activeSessionServerName = buildNousHubMcpServerName(activeSessionId);
    const activeSessionDir = join(mcpDir, activeSessionServerName);
    const customActiveDir = join(mcpDir, "nous-hub_fedcba98");
    mkdirSync(orphanDir);
    mkdirSync(activeSessionDir);
    mkdirSync(customActiveDir);
    setAge(orphanDir, nowMs, staleAgeMs);
    setAge(activeSessionDir, nowMs, staleAgeMs);
    setAge(customActiveDir, nowMs, staleAgeMs);

    const agent = new NodeAgent({
      nodeId: "node-gc-test",
      hubWsUrl: "ws://127.0.0.1:1/ws/node",
      keyDir: join(base, "keys"),
      providers: [
        {
          id: "agy-acp",
          command: process.execPath,
          args: ["mock-agy.mjs", "--gemini-dir", geminiDir, "--app-data-dir", appDataName],
        },
      ],
      mcpSchemaGcIntervalMs: 0,
      herdrStatusWatcherOptions: { enabled: false },
    });

    // Simulate an active run on the node whose session & MCP server names must be protected even if dir mtime > TTL
    const activeRunsMap = (
      agent as unknown as {
        activeRuns: Map<
          string,
          {
            runId: string;
            sessionId: string;
            provider: string;
            generation: number;
            abort: AbortController;
            lastEventSeq: number;
            mcpServerNames: string[];
          }
        >;
      }
    ).activeRuns;
    activeRunsMap.set("run_active_1", {
      runId: "run_active_1",
      sessionId: activeSessionId,
      provider: "agy-acp",
      generation: 1,
      abort: new AbortController(),
      lastEventSeq: 0,
      mcpServerNames: [activeSessionServerName, "nous-hub_fedcba98"],
    });

    const gcResult = agent.pruneStaleMcpSchemaDirs({ nowMs, logger: () => undefined });
    expect(gcResult.scannedMcpDirs).toBe(1);
    expect(gcResult.pruned).toHaveLength(1);
    expect(gcResult.skippedActive).toHaveLength(2);
    expect(existsSync(orphanDir)).toBe(false);
    expect(existsSync(activeSessionDir)).toBe(true);
    expect(existsSync(customActiveDir)).toBe(true);

    activeRunsMap.clear();
    await agent.stop();
  });
});
