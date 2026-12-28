import { describe, expect, it } from "vitest";
import {
  CancelWakeupInputSchema,
  CronJobSchema,
  WAKEUP_CANCELLED_EVENT_KIND,
  WakeupCancelledEventPayloadSchema,
} from "./index.js";

describe("Wakeup cancellation audit & cross-session notice protocol schemas", () => {
  it("accepts CronJobSchema with optional nullable cancellation audit fields", () => {
    const base = {
      id: "wkp_abc1234567",
      name: "Check CI status",
      scheduleMode: "once" as const,
      cronExpr: "",
      runAt: 1_766_900_000_000,
      autoDelete: false,
      firedAt: null,
      kind: "turn" as const,
      botId: "bot_1",
      sessionId: "sess_target",
      prompt: "Check CI",
      enabled: false,
      lastRunAt: null,
      createdAt: 1_766_899_000_000,
    };

    // Omitted audit fields remain valid for backward compatibility
    expect(CronJobSchema.parse(base)).toMatchObject({ id: "wkp_abc1234567", enabled: false });

    // Null audit fields remain valid
    expect(
      CronJobSchema.parse({
        ...base,
        cancelledAt: null,
        cancelledBySessionId: null,
        cancelReason: null,
      }),
    ).toMatchObject({
      cancelledAt: null,
      cancelledBySessionId: null,
      cancelReason: null,
    });

    // Populated audit fields parse cleanly
    const parsed = CronJobSchema.parse({
      ...base,
      cancelledAt: 1_766_899_500_000,
      cancelledBySessionId: "sess_sibling",
      cancelReason: "Merged duplicate CI check into sibling session",
    });
    expect(parsed.cancelledAt).toBe(1_766_899_500_000);
    expect(parsed.cancelledBySessionId).toBe("sess_sibling");
    expect(parsed.cancelReason).toBe("Merged duplicate CI check into sibling session");

    // Rejects invalid audit values
    expect(CronJobSchema.safeParse({ ...base, cancelledAt: 0 }).success).toBe(false);
    expect(CronJobSchema.safeParse({ ...base, cancelledBySessionId: "" }).success).toBe(false);
    expect(CronJobSchema.safeParse({ ...base, cancelReason: "x".repeat(1001) }).success).toBe(false);
  });

  it("validates CancelWakeupInputSchema trimming and 500-char reason limit", () => {
    const parsed = CancelWakeupInputSchema.parse({
      wakeupId: "  wkp_123  ",
      reason: "  Consolidated into release verification turn  ",
    });
    expect(parsed).toEqual({
      wakeupId: "wkp_123",
      reason: "Consolidated into release verification turn",
    });

    expect(CancelWakeupInputSchema.parse({ wakeupId: "wkp_123" })).toEqual({
      wakeupId: "wkp_123",
    });

    expect(CancelWakeupInputSchema.safeParse({ wakeupId: "   " }).success).toBe(false);
    expect(
      CancelWakeupInputSchema.safeParse({
        wakeupId: "wkp_123",
        reason: "a".repeat(501),
      }).success,
    ).toBe(false);
  });

  it("validates WakeupCancelledEventPayloadSchema for read-only session timeline notices", () => {
    expect(WAKEUP_CANCELLED_EVENT_KIND).toBe("wakeup_cancelled");

    const full = WakeupCancelledEventPayloadSchema.parse({
      wakeupId: "wkp_abc1234567",
      wakeupName: "Check CI status",
      cancelledAt: 1_766_899_500_000,
      cancelledBySessionId: "sess_sibling",
      cancelledBySessionTitle: "Release Coordinator",
      reason: "Superseded by consolidated check",
    });
    expect(full.wakeupId).toBe("wkp_abc1234567");
    expect(full.cancelledBySessionTitle).toBe("Release Coordinator");

    // External operator cancellation (nullable session fields, no reason)
    const external = WakeupCancelledEventPayloadSchema.parse({
      wakeupId: "wkp_ext123",
      wakeupName: "Nightly check",
      cancelledAt: 1_766_899_600_000,
      cancelledBySessionId: null,
      cancelledBySessionTitle: null,
      reason: null,
    });
    expect(external.cancelledBySessionId).toBeNull();
    expect(external.reason).toBeNull();

    expect(
      WakeupCancelledEventPayloadSchema.safeParse({
        wakeupId: "",
        wakeupName: "Check",
        cancelledAt: 1_766_899_500_000,
      }).success,
    ).toBe(false);
  });
});
