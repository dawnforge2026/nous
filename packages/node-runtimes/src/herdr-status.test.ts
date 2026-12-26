import { afterEach, describe, expect, it, vi } from "vitest";
import type { PtyStatusSnapshotParams } from "@nous/protocol";
import type { HerdrTerminalInfo } from "./herdr-pty.js";
import {
  computeTerminalAttentionFingerprint,
  DEFAULT_HERDR_ACTIVE_POLL_MS,
  DEFAULT_HERDR_IDLE_POLL_MS,
  HerdrStatusWatcher,
  normalizeHerdrTerminalState,
  redactTerminalSnippet,
} from "./herdr-status.js";

describe("@nous/node-runtimes Wave 3A: HerdrStatusWatcher & status normalizer", () => {
  afterEach(() => {
    vi.useRealTimers();
    vi.restoreAllMocks();
  });

  it("normalizes raw herdr-core / OSC 7501 states into canonical TerminalAgentState values", () => {
    expect(normalizeHerdrTerminalState("waiting_input")).toBe("waiting_input");
    expect(normalizeHerdrTerminalState("blocked")).toBe("waiting_input");
    expect(normalizeHerdrTerminalState("waiting-for-input")).toBe("waiting_input");
    expect(normalizeHerdrTerminalState("needs_approval")).toBe("needs_approval");
    expect(normalizeHerdrTerminalState("permission")).toBe("needs_approval");
    expect(normalizeHerdrTerminalState("errored")).toBe("errored");
    expect(normalizeHerdrTerminalState("failed")).toBe("errored");
    expect(normalizeHerdrTerminalState("running")).toBe("running");
    expect(normalizeHerdrTerminalState("working")).toBe("running");
    expect(normalizeHerdrTerminalState("idle")).toBe("idle");
    expect(normalizeHerdrTerminalState("done")).toBe("idle");
    expect(normalizeHerdrTerminalState("exited")).toBe("exited");
    expect(normalizeHerdrTerminalState("stopped")).toBe("exited");
    expect(normalizeHerdrTerminalState(undefined, "blocked")).toBe("waiting_input");
    expect(normalizeHerdrTerminalState("mystery_state", undefined)).toBe("unknown");
  });

  it("strips ANSI escape codes, redacts secrets, and clamps terminal snippets to <= 1024 chars", () => {
    const syntheticGhToken = ["ghp", "1234567890abcdef1234"].join("_");
    const syntheticAntKey = ["sk", "ant", "secretkey1234567890"].join("-");
    const dirty = [
      "\x1b[32mclaude\x1b[0m \x1b]7501;state=blocked\x07",
      `Using token ${syntheticGhToken} and ${syntheticAntKey}`,
      "Authorization: Bearer eyJhbGciOiJIUzI1NiJ9.eyJzdWIiOiJ1MSJ9.abcdef1234567890",
      "OPENAI_API_KEY=sk-proj1234567890abcdef123456",
      "Connect https://alice:supersecretpass@db.example.com/app?api_key=mysecret12345",
      "Should I proceed with deployment? [y/N]",
    ].join("\n");

    const redacted = redactTerminalSnippet(dirty);
    expect(redacted).not.toContain("\x1b[");
    expect(redacted).not.toContain(syntheticGhToken);
    expect(redacted).not.toContain(syntheticAntKey);
    expect(redacted).not.toContain("eyJhbGciOiJIUzI1NiJ9");
    expect(redacted).not.toContain("sk-proj1234567890abcdef123456");
    expect(redacted).not.toContain("supersecretpass");
    expect(redacted).not.toContain("mysecret12345");
    expect(redacted).toContain("[REDACTED_SECRET]");
    expect(redacted).toContain("Should I proceed with deployment? [y/N]");

    const longText = `${"A".repeat(1500)}TAIL_MARKER`;
    const clamped = redactTerminalSnippet(longText, 1024);
    expect(clamped.length).toBeLessThanOrEqual(1024);
    expect(clamped.endsWith("TAIL_MARKER")).toBe(true);
  });

  it("generates stable fingerprints resilient to spinner/clock jitter but sensitive to turn or prompt changes", () => {
    const fp1 = computeTerminalAttentionFingerprint({
      state: "waiting_input",
      turn: 3,
      snippet: "⠋ 12:01:05 (4s) Continue with migration? [y/n]",
    });
    const fp2 = computeTerminalAttentionFingerprint({
      state: "waiting_input",
      turn: 3,
      snippet: "⠙ 12:01:09 (8s) Continue with migration? [y/n]",
    });
    const fpNewTurn = computeTerminalAttentionFingerprint({
      state: "waiting_input",
      turn: 4,
      snippet: "Continue with migration? [y/n]",
    });
    const fpNewPrompt = computeTerminalAttentionFingerprint({
      state: "waiting_input",
      turn: 3,
      snippet: "Run database seed now? [y/n]",
    });
    const fpDifferentState = computeTerminalAttentionFingerprint({
      state: "needs_approval",
      turn: 3,
      snippet: "Continue with migration? [y/n]",
    });

    expect(fp1).toBe(fp2);
    expect(fp1).not.toBe(fpNewTurn);
    expect(fp1).not.toBe(fpNewPrompt);
    expect(fp1).not.toBe(fpDifferentState);
  });

  it("adapts polling interval (4s active vs 15s idle), reads snippets only on attention transitions/turn changes, and emits deltas only on change", async () => {
    vi.useFakeTimers();
    let nowMs = 1_700_000_000_000;
    let currentTerminals: HerdrTerminalInfo[] = [];
    let currentTail = "Waiting for user confirmation? [y/N]";

    const listMock = vi.fn(async () => currentTerminals);
    const readMock = vi.fn(async () => currentTail);
    const snapshots: PtyStatusSnapshotParams[] = [];

    const watcher = new HerdrStatusWatcher({
      nodeId: "node-watch-1",
      runtime: { list: listMock, read: readMock },
      onSnapshot: (snap) => snapshots.push(snap),
      heartbeatSyncMs: 60_000,
      now: () => nowMs,
      unrefTimers: false,
    });

    // 1. Start with 0 terminals -> idle backoff (15_000 ms), 0 snapshots emitted, 0 reads
    watcher.start();
    await Promise.resolve();
    await Promise.resolve();
    expect(listMock).toHaveBeenCalledTimes(1);
    expect(readMock).toHaveBeenCalledTimes(0);
    expect(snapshots).toHaveLength(0);
    expect(watcher.getCurrentPollIntervalMs()).toBe(DEFAULT_HERDR_IDLE_POLL_MS);

    // Advancing 4s does NOT trigger poll while idle (needs 15s)
    nowMs += DEFAULT_HERDR_ACTIVE_POLL_MS;
    await vi.advanceTimersByTimeAsync(DEFAULT_HERDR_ACTIVE_POLL_MS);
    expect(listMock).toHaveBeenCalledTimes(1);

    // 2. Introduce a running terminal before 15s timer fires -> switches to active poll (4_000 ms), 0 reads!
    currentTerminals = [
      {
        address: "main/0",
        name: "claude-dev",
        agent: "claude",
        state: "running",
        turn: 1,
        cwd: "/workspace/repo",
      },
    ];
    nowMs += DEFAULT_HERDR_IDLE_POLL_MS - DEFAULT_HERDR_ACTIVE_POLL_MS;
    await vi.advanceTimersByTimeAsync(DEFAULT_HERDR_IDLE_POLL_MS - DEFAULT_HERDR_ACTIVE_POLL_MS);
    expect(listMock).toHaveBeenCalledTimes(2);
    expect(readMock).toHaveBeenCalledTimes(0);
    expect(watcher.getCurrentPollIntervalMs()).toBe(DEFAULT_HERDR_ACTIVE_POLL_MS);
    expect(snapshots).toHaveLength(1);
    expect(snapshots[0]?.delta).toBe(false);
    expect(snapshots[0]?.terminals[0]?.state).toBe("running");

    // 3. Next poll at +4s with NO changes -> emits 0 snapshots, 0 reads
    nowMs += DEFAULT_HERDR_ACTIVE_POLL_MS;
    await vi.advanceTimersByTimeAsync(DEFAULT_HERDR_ACTIVE_POLL_MS);
    expect(listMock).toHaveBeenCalledTimes(3);
    expect(readMock).toHaveBeenCalledTimes(0);
    expect(snapshots).toHaveLength(1);

    // 4. Transition to waiting_input (with secret in output) -> calls read() ONCE, emits delta=true with redacted snippet
    currentTerminals = [
      {
        address: "main/0",
        name: "claude-dev",
        agent: "claude",
        state: "blocked",
        turn: 1,
        cwd: "/workspace/repo",
      },
    ];
    currentTail = "API_KEY=sk-secretvalue1234567890\nApply patch? [y/N]";
    nowMs += DEFAULT_HERDR_ACTIVE_POLL_MS;
    await vi.advanceTimersByTimeAsync(DEFAULT_HERDR_ACTIVE_POLL_MS);
    expect(readMock).toHaveBeenCalledTimes(1);
    expect(snapshots).toHaveLength(2);
    expect(snapshots[1]?.delta).toBe(true);
    expect(snapshots[1]?.terminals[0]?.state).toBe("waiting_input");
    expect(snapshots[1]?.terminals[0]?.snippet).not.toContain("sk-secretvalue1234567890");
    expect(snapshots[1]?.terminals[0]?.snippet).toContain("[REDACTED_SECRET]");
    expect(snapshots[1]?.terminals[0]?.fingerprint).toBeTruthy();

    // 5. Same attention state & same turn on next poll -> ZERO additional read() calls and ZERO snapshots!
    nowMs += DEFAULT_HERDR_ACTIVE_POLL_MS;
    await vi.advanceTimersByTimeAsync(DEFAULT_HERDR_ACTIVE_POLL_MS);
    expect(readMock).toHaveBeenCalledTimes(1);
    expect(snapshots).toHaveLength(2);

    // 6. Turn advances while in waiting_input -> calls read() again and emits delta with new fingerprint!
    currentTerminals = [
      {
        address: "main/0",
        name: "claude-dev",
        agent: "claude",
        state: "waiting_input",
        turn: 2,
        cwd: "/workspace/repo",
      },
    ];
    currentTail = "Commit changes to git? [y/N]";
    nowMs += DEFAULT_HERDR_ACTIVE_POLL_MS;
    await vi.advanceTimersByTimeAsync(DEFAULT_HERDR_ACTIVE_POLL_MS);
    expect(readMock).toHaveBeenCalledTimes(2);
    expect(snapshots).toHaveLength(3);
    expect(snapshots[2]?.delta).toBe(true);
    expect(snapshots[2]?.terminals[0]?.turn).toBe(2);
    expect(snapshots[2]?.terminals[0]?.fingerprint).not.toBe(
      snapshots[1]?.terminals[0]?.fingerprint,
    );

    // 7. Terminal exits / disappears -> emits full empty snapshot (delta=false) and backs off to idle (15_000 ms)
    currentTerminals = [];
    nowMs += DEFAULT_HERDR_ACTIVE_POLL_MS;
    await vi.advanceTimersByTimeAsync(DEFAULT_HERDR_ACTIVE_POLL_MS);
    expect(snapshots).toHaveLength(4);
    expect(snapshots[3]?.delta).toBe(false);
    expect(snapshots[3]?.terminals).toEqual([]);
    expect(watcher.getCurrentPollIntervalMs()).toBe(DEFAULT_HERDR_IDLE_POLL_MS);

    watcher.stop();
  });

  it("handles missing hc binary silently without crashing or emitting noise", async () => {
    const snapshots: PtyStatusSnapshotParams[] = [];

    // Case A: null runtime
    const nullWatcher = new HerdrStatusWatcher({
      nodeId: "node-no-hc",
      runtime: null,
      onSnapshot: (s) => snapshots.push(s),
    });
    const r1 = await nullWatcher.pollOnce();
    expect(r1.polled).toBe(false);
    expect(r1.emitted).toBe(false);
    expect(r1.nextIntervalMs).toBe(DEFAULT_HERDR_IDLE_POLL_MS);

    // Case B: ENOENT from execFile
    const enoentErr = Object.assign(new Error("spawn hc ENOENT"), { code: "ENOENT" });
    const missingBinWatcher = new HerdrStatusWatcher({
      nodeId: "node-enoent",
      runtime: {
        list: async () => {
          throw enoentErr;
        },
        read: async () => "",
      },
      onSnapshot: (s) => snapshots.push(s),
    });
    const r2 = await missingBinWatcher.pollOnce();
    expect(r2.polled).toBe(false);
    expect(r2.emitted).toBe(false);
    expect(r2.nextIntervalMs).toBe(DEFAULT_HERDR_IDLE_POLL_MS);
    expect(snapshots).toHaveLength(0);
  });
});
