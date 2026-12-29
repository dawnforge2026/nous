import { describe, expect, it } from "vitest";
import {
  JobStateEventPayloadSchema,
  MAX_ERROR_PARTIAL_TEXT_CHARS,
} from "./index.js";

describe("JobStateEventPayloadSchema", () => {
  it("accepts reconcile interrupted_unknown payloads with bounded partialText", () => {
    const parsed = JobStateEventPayloadSchema.parse({
      runId: "run_reconcile_1",
      state: "interrupted_unknown",
      reason: "node_reconcile_missing",
      message: "Node reconnected without active run; retired without blind replay",
      partialText: "## Analysis in progress\n\nChecked 3 files before disconnect.",
    });
    expect(parsed.runId).toBe("run_reconcile_1");
    expect(parsed.state).toBe("interrupted_unknown");
    expect(parsed.reason).toBe("node_reconcile_missing");
    expect(parsed.partialText).toContain("Checked 3 files");
  });

  it("stays backward-compatible with historical job_state payloads without partialText, message, or runId", () => {
    const legacyReconcile = JobStateEventPayloadSchema.parse({
      runId: "run_legacy_1",
      state: "interrupted_unknown",
      reason: "node_reconcile_missing",
    });
    expect(legacyReconcile.partialText).toBeUndefined();
    expect(legacyReconcile.message).toBeUndefined();

    const legacyCancel = JobStateEventPayloadSchema.parse({
      state: "cancelled",
      reason: "user_cancelled",
    });
    expect(legacyCancel.runId).toBeUndefined();
    expect(legacyCancel.state).toBe("cancelled");
  });

  it("accepts partialText at exact MAX_ERROR_PARTIAL_TEXT_CHARS and rejects oversized partialText", () => {
    const atLimit = "x".repeat(MAX_ERROR_PARTIAL_TEXT_CHARS);
    expect(
      JobStateEventPayloadSchema.parse({
        runId: "run_limit_ok",
        state: "interrupted_unknown",
        partialText: atLimit,
      }).partialText?.length,
    ).toBe(MAX_ERROR_PARTIAL_TEXT_CHARS);

    const overLimit = "x".repeat(MAX_ERROR_PARTIAL_TEXT_CHARS + 1);
    expect(() =>
      JobStateEventPayloadSchema.parse({
        runId: "run_limit_bad",
        state: "interrupted_unknown",
        partialText: overLimit,
      }),
    ).toThrow();
  });
});
