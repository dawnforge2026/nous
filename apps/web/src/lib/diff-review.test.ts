import { afterEach, beforeEach, describe, expect, it } from "vitest";
import {
  buildExtendDataForFile,
  clearDiffReviewComments,
  diffReviewStorageKey,
  extractDiffCodeSnippet,
  formatDiffLineRange,
  formatDiffReviewPrompt,
  loadDiffReviewComments,
  saveDiffReviewComments,
  type DiffReviewComment,
} from "./diff-review.js";

function makeComment(overrides: Partial<DiffReviewComment> = {}): DiffReviewComment {
  return {
    id: overrides.id ?? "c_1",
    sessionId: overrides.sessionId ?? "sess_abc",
    filePath: overrides.filePath ?? "src/app.ts",
    ...(overrides.oldFilePath ? { oldFilePath: overrides.oldFilePath } : {}),
    fileLang: overrides.fileLang ?? "typescript",
    side: overrides.side ?? "new",
    startLine: overrides.startLine ?? 10,
    endLine: overrides.endLine ?? 10,
    codeSnippet: overrides.codeSnippet ?? "+const x = 1;",
    body: overrides.body ?? "Please add a guard here.",
    createdAt: overrides.createdAt ?? 1000,
    updatedAt: overrides.updatedAt ?? 1000,
  };
}

describe("extractDiffCodeSnippet", () => {
  const samplePatch = [
    "diff --git a/src/example.ts b/src/example.ts",
    "index 1111111..2222222 100644",
    "--- a/src/example.ts",
    "+++ b/src/example.ts",
    "@@ -10,5 +10,6 @@ function demo() {",
    " const a = 1;",
    "-const b = 2;",
    "+const b = 20;",
    "+const c = 30;",
    " const d = 4;",
    " return a + b + d;",
    "@@ -40,3 +41,4 @@ function second() {",
    " const p = 1;",
    "+const q = 2;",
    " return p;",
    "\\ No newline at end of file",
  ].join("\n");

  it("extracts added and context lines for the new side across a range", () => {
    const snippet = extractDiffCodeSnippet([samplePatch], "new", 10, 13);
    expect(snippet).toBe(
      [
        " const a = 1;",
        "+const b = 20;",
        "+const c = 30;",
        " const d = 4;",
      ].join("\n"),
    );
  });

  it("extracts deleted and context lines for the old side", () => {
    const snippet = extractDiffCodeSnippet([samplePatch], "old", 10, 12);
    expect(snippet).toBe(
      [
        " const a = 1;",
        "-const b = 2;",
        " const d = 4;",
      ].join("\n"),
    );
  });

  it("handles multi-hunk extraction and ignores no-newline markers", () => {
    const snippet = extractDiffCodeSnippet([samplePatch], "new", 41, 43);
    expect(snippet).toBe([" const p = 1;", "+const q = 2;", " return p;"].join("\n"));
  });

  it("normalizes inverted start/end bounds and clamps below 1", () => {
    const snippet = extractDiffCodeSnippet([samplePatch], "new", 12, 11);
    expect(snippet).toBe(["+const b = 20;", "+const c = 30;"].join("\n"));
  });

  it("truncates snippets exceeding maxLines and maxChars", () => {
    const manyLines = [
      "@@ -1,1 +1,30 @@",
      ...Array.from({ length: 30 }, (_, i) => `+const line${i + 1} = "${"x".repeat(40)}";`),
    ].join("\n");

    const lineLimited = extractDiffCodeSnippet([manyLines], "new", 1, 30, {
      maxLines: 5,
      maxChars: 5000,
    });
    expect(lineLimited.split("\n")).toHaveLength(6);
    expect(lineLimited).toContain("… (+25 lines truncated)");

    const charLimited = extractDiffCodeSnippet([manyLines], "new", 1, 30, {
      maxLines: 30,
      maxChars: 140,
    });
    expect(charLimited.length).toBeLessThanOrEqual(140);
    expect(charLimited).toContain("… (truncated)");
  });
});

describe("buildExtendDataForFile", () => {
  it("always returns empty objects (never undefined) when there are no comments for a file", () => {
    const empty = buildExtendDataForFile([], "src/app.ts");
    expect(empty).toEqual({ oldFile: {}, newFile: {} });

    const otherFileOnly = buildExtendDataForFile(
      [makeComment({ filePath: "src/other.ts" })],
      "src/app.ts",
    );
    expect(otherFileOnly).toEqual({ oldFile: {}, newFile: {} });
  });

  it("groups multiple comments on the same side & endLine sorted by createdAt and separates old/new", () => {
    const comments = [
      makeComment({ id: "c_late", side: "new", startLine: 12, endLine: 15, createdAt: 3000 }),
      makeComment({ id: "c_early", side: "new", startLine: 15, endLine: 15, createdAt: 1000 }),
      makeComment({ id: "c_old", side: "old", startLine: 15, endLine: 15, createdAt: 2000 }),
      makeComment({ id: "c_other", filePath: "src/other.ts", side: "new", startLine: 15, endLine: 15 }),
    ];

    const extend = buildExtendDataForFile(comments, "src/app.ts");
    expect(Object.keys(extend.newFile)).toEqual(["15"]);
    expect(extend.newFile["15"]?.data.map((c) => c.id)).toEqual(["c_early", "c_late"]);
    expect(Object.keys(extend.oldFile)).toEqual(["15"]);
    expect(extend.oldFile["15"]?.data.map((c) => c.id)).toEqual(["c_old"]);
  });
});

describe("formatDiffReviewPrompt", () => {
  it("returns empty string when comment list is empty", () => {
    expect(formatDiffReviewPrompt({ comments: [] })).toBe("");
  });

  it("deterministically orders files and lines, labels old side, includes context header, and widens fences", () => {
    const comments = [
      makeComment({
        id: "c_z",
        filePath: "src/z.ts",
        side: "new",
        startLine: 42,
        endLine: 48,
        codeSnippet: "+const doc = '```ts\\nhello()\\n```';",
        body: "Escape embedded backticks properly.",
        createdAt: 2000,
      }),
      makeComment({
        id: "c_a2",
        filePath: "src/a.ts",
        side: "new",
        startLine: 20,
        endLine: 20,
        codeSnippet: "+return value;",
        body: "Check null before returning.",
        createdAt: 1500,
      }),
      makeComment({
        id: "c_a1",
        filePath: "src/a.ts",
        side: "old",
        startLine: 5,
        endLine: 8,
        codeSnippet: "-legacyCall();",
        body: "Why was this cleanup removed?",
        createdAt: 1000,
      }),
    ];

    const md = formatDiffReviewPrompt({
      comments,
      diffContextLabel: "工作区未提交改动 (Working Tree)",
      branchName: "feat/review-ux",
      mergeBaseOid: "abcdef1234567890",
    });

    expect(md).toContain("3 条代码 Review 批注");
    expect(md).toContain("对比范围：工作区未提交改动 (Working Tree)");
    expect(md).toContain("分支：`feat/review-ux`");
    expect(md).toContain("基准：`abcdef1`");

    // Deterministic file order: src/a.ts before src/z.ts
    const idxA = md.indexOf("### `src/a.ts`");
    const idxZ = md.indexOf("### `src/z.ts`");
    expect(idxA).toBeGreaterThan(-1);
    expect(idxZ).toBeGreaterThan(idxA);

    // Deterministic line order within src/a.ts + old marker
    const idxOld = md.indexOf("#### L5–L8 (old)");
    const idxNew = md.indexOf("#### L20");
    expect(idxOld).toBeGreaterThan(idxA);
    expect(idxNew).toBeGreaterThan(idxOld);

    // Backtick fence widening for triple backticks inside snippet
    expect(md).toContain("````diff");
    expect(md).toContain("````\n\nEscape embedded backticks properly.");
  });

  it("formats single-line and multi-line labels cleanly", () => {
    expect(formatDiffLineRange(42, 42, "new")).toBe("L42");
    expect(formatDiffLineRange(42, 48, "new")).toBe("L42–L48");
    expect(formatDiffLineRange(48, 42, "old")).toBe("L42–L48 (old)");
  });
});

describe("sessionStorage persistence", () => {
  const store = new Map<string, string>();
  const mockStorage: Storage = {
    get length() {
      return store.size;
    },
    clear: () => store.clear(),
    getItem: (k: string) => (store.has(k) ? store.get(k)! : null),
    key: (idx: number) => [...store.keys()][idx] ?? null,
    removeItem: (k: string) => {
      store.delete(k);
    },
    setItem: (k: string, v: string) => {
      store.set(k, v);
    },
  };

  const prevWindow = (globalThis as { window?: unknown }).window;

  beforeEach(() => {
    store.clear();
    (globalThis as { window?: unknown }).window = { sessionStorage: mockStorage };
  });

  afterEach(() => {
    (globalThis as { window?: unknown }).window = prevWindow;
  });

  it("roundtrips comments by normalized hubUrl and sessionId and clears cleanly", () => {
    const c1 = makeComment({ id: "c1", sessionId: "sess_1" });
    saveDiffReviewComments("http://127.0.0.1:18789/", "sess_1", [c1]);

    const loaded = loadDiffReviewComments("http://127.0.0.1:18789", "sess_1");
    expect(loaded).toEqual([c1]);
    expect(loadDiffReviewComments("http://127.0.0.1:18789", "sess_other")).toEqual([]);

    clearDiffReviewComments("http://127.0.0.1:18789/", "sess_1");
    expect(loadDiffReviewComments("http://127.0.0.1:18789", "sess_1")).toEqual([]);
  });

  it("recovers gracefully from malformed JSON and invalid entries", () => {
    const key = diffReviewStorageKey("http://127.0.0.1:18789", "sess_bad");
    store.set(key, "{not-valid-json");
    expect(loadDiffReviewComments("http://127.0.0.1:18789", "sess_bad")).toEqual([]);

    const valid = makeComment({ id: "ok", sessionId: "sess_bad" });
    store.set(
      key,
      JSON.stringify([
        valid,
        { id: "broken", sessionId: "sess_bad", side: "invalid", startLine: -1 },
        { id: "wrong_sess", sessionId: "sess_other", filePath: "a.ts", side: "new", startLine: 1, endLine: 1, body: "hi" },
      ]),
    );
    expect(loadDiffReviewComments("http://127.0.0.1:18789", "sess_bad")).toEqual([valid]);
  });
});
