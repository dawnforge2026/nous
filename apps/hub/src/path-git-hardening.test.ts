import { describe, expect, it } from "vitest";
import { assertSafeGitRef, slugifyBranchSegment } from "./utils/path-git.js";

describe("path-git hardening (slugifyBranchSegment & assertSafeGitRef)", () => {
  it("never produces trailing dots, hyphens, underscores, or .lock after maxLen truncation for qualified Pi model IDs", () => {
    const seg28 = slugifyBranchSegment("pi-acp-custom-chat/model-v4.1-flash-1214", 28);
    expect(seg28.length).toBeLessThanOrEqual(28);
    expect(seg28).not.toMatch(/[._-]$/);
    expect(seg28).not.toMatch(/^[._-]/);
    expect(seg28.endsWith(".lock")).toBe(false);
    expect(assertSafeGitRef(`race/9e4f8db8/lane-4-${seg28}`, "branch")).toBe(
      `race/9e4f8db8/lane-4-${seg28}`,
    );

    const seg24 = slugifyBranchSegment("pi-acp-custom-chat/model-v4.1-flash-1214", 24);
    expect(seg24.length).toBeLessThanOrEqual(24);
    expect(seg24).not.toMatch(/[._-]$/);
    expect(seg24.endsWith(".lock")).toBe(false);
    expect(assertSafeGitRef(`race/9e4f8db8/fork-l1-${seg24}`, "branch")).toBe(
      `race/9e4f8db8/fork-l1-${seg24}`,
    );
  });

  it("collapses consecutive dots, strips trailing .lock suffixes, and falls back safely when empty", () => {
    const lockSeg = slugifyBranchSegment("provider/foo.lock.lock", 48);
    expect(lockSeg).toBe("provider-foo");
    expect(assertSafeGitRef(`race/12345678/${lockSeg}`, "branch")).toBe(
      `race/12345678/${lockSeg}`,
    );

    const doubleDot = slugifyBranchSegment("foo..bar...baz", 48);
    expect(doubleDot).not.toContain("..");
    expect(assertSafeGitRef(`race/12345678/${doubleDot}`, "branch")).toBe(
      `race/12345678/${doubleDot}`,
    );

    const onlyDots = slugifyBranchSegment(".....---___", 24);
    expect(onlyDots.length).toBeGreaterThan(0);
    expect(onlyDots.length).toBeLessThanOrEqual(24);
    expect(assertSafeGitRef(`race/12345678/${onlyDots}`, "branch")).toBe(
      `race/12345678/${onlyDots}`,
    );
  });

  it("assertSafeGitRef rejects trailing dots, .lock segments, leading-dot segments, and '..' traversal", () => {
    expect(() =>
      assertSafeGitRef("race/9e4f8db8/lane-4-pi-acp-custom-chat-model-v4.", "branch"),
    ).toThrow(/INVALID_GIT_REF|disallowed ref syntax/i);
    expect(() => assertSafeGitRef("race/9e4f8db8/.hidden", "branch")).toThrow();
    expect(() => assertSafeGitRef("race/9e4f8db8/foo.lock/bar", "branch")).toThrow();
    expect(() => assertSafeGitRef("race/9e4f8db8/foo..bar", "branch")).toThrow();
    expect(() => assertSafeGitRef("race/9e4f8db8/foo.lock", "branch")).toThrow();

    // Valid standard git refs still pass
    expect(assertSafeGitRef("refs/heads/main", "branch")).toBe("refs/heads/main");
    expect(assertSafeGitRef("v1.12.0", "tag")).toBe("v1.12.0");
    expect(assertSafeGitRef("race/9e4f8db8/lane-1-pi-acp-model-v4.1", "branch")).toBe(
      "race/9e4f8db8/lane-1-pi-acp-model-v4.1",
    );
  });
});
