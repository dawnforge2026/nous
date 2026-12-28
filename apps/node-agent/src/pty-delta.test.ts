import { describe, expect, it } from "vitest";
import { computeTerminalSnapshotDelta } from "./node-agent.js";

describe("computeTerminalSnapshotDelta", () => {
  it("returns empty string for identical snapshots", () => {
    expect(computeTerminalSnapshotDelta("line1\nline2", "line1\nline2")).toBe("");
  });

  it("emits pure incremental append when next starts with prev", () => {
    const delta = computeTerminalSnapshotDelta("line1\nline2\n", "line1\nline2\nline3\nline4\n");
    expect(delta).toBe("line3\r\nline4\r\n");
    expect(delta).not.toContain("\x1b[2J");
  });

  it("emits incremental line-overlap delta when rolling 200-line buffer scrolls forward without full-screen clear", () => {
    const prev = "line1\nline2\nline3\nline4";
    const next = "line2\nline3\nline4\nline5\nline6";
    const delta = computeTerminalSnapshotDelta(prev, next);
    expect(delta).toBe("\r\nline5\r\nline6");
    expect(delta).not.toContain("\x1b[2J");
    expect(delta).not.toContain("\x1b[H");
  });

  it("falls back to full screen redraw only when line overlap is 0", () => {
    const prev = "old screen A\nold screen B";
    const next = "fresh TUI screen X\nfresh TUI screen Y";
    const delta = computeTerminalSnapshotDelta(prev, next);
    expect(delta).toBe("\x1b[2J\x1b[Hfresh TUI screen X\r\nfresh TUI screen Y");
  });
});
