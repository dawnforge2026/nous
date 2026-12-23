import { describe, expect, it } from "vitest";
import {
  CoreDatabase,
  CoreEventBus,
  CoreOrchestrator,
  GuardrailError,
  HubCronScheduler,
  matchesCronExpression,
} from "./index.js";

describe("@nous/core-engine Phase 2 cron & bindings", () => {
  it("evaluates 5-field UTC cron expressions and prevents duplicate minute execution", async () => {
    const dt = new Date("2026-12-22T09:30:00.000Z");
    expect(matchesCronExpression("30 9 * * *", dt)).toBe(true);
    expect(matchesCronExpression("*/15 9 * * 2", dt)).toBe(true); // Tuesday
    expect(matchesCronExpression("0 9 * * *", dt)).toBe(false);
    expect(matchesCronExpression("30 10-12 * * *", dt)).toBe(false);

    const coreDb = new CoreDatabase(":memory:");
    const orch = new CoreOrchestrator(coreDb, new CoreEventBus());
    const job = orch.createCronJob({
      name: "nightly-compact",
      cronExpr: "30 9 * * *",
      kind: "compaction",
    });

    const fired: string[] = [];
    const scheduler = new HubCronScheduler({
      listJobs: () => orch.listCronJobs(),
      markJobRan: (id, now) => orch.markCronJobRan(id, now),
      onTrigger: async (j) => {
        fired.push(j.id);
      },
    });

    // First tick in 09:30 UTC fires
    expect(await scheduler.tick(dt)).toEqual([job.id]);
    // Second tick in the SAME minute does NOT double-fire
    expect(await scheduler.tick(new Date("2026-12-22T09:30:45.000Z"))).toEqual([]);
    // Non-matching minute does not fire
    expect(await scheduler.tick(new Date("2026-12-22T09:31:00.000Z"))).toEqual([]);
    expect(fired).toEqual([job.id]);

    coreDb.close();
  });

  it("PR #15 P1-3: evaluates IANA timezones (Asia/Shanghai, midnight 00:00, weekday shifts), validates upfront, and supports updateCronJob", async () => {
    // 2026-12-22T01:30:00Z === 2026-12-22 09:30 Asia/Shanghai (Tuesday = dow 2)
    const shanghaiMorning = new Date("2026-12-22T01:30:00.000Z");
    expect(matchesCronExpression("30 9 * * 1-5", shanghaiMorning, "Asia/Shanghai")).toBe(true);
    expect(matchesCronExpression("30 9 * * 1-5", shanghaiMorning, "UTC")).toBe(false);

    // Midnight boundary guard (hour === 0, never 24 in ICU hourCycle quirks)
    // 2026-12-21T16:00:00Z === 2026-12-22 00:00 Asia/Shanghai (Tuesday = dow 2, day 22)
    const shanghaiMidnight = new Date("2026-12-21T16:00:00.000Z");
    expect(matchesCronExpression("0 0 22 12 2", shanghaiMidnight, "Asia/Shanghai")).toBe(true);
    expect(matchesCronExpression("0 0 22 12 2", shanghaiMidnight, "UTC")).toBe(false);

    const coreDb = new CoreDatabase(":memory:");
    const orch = new CoreOrchestrator(coreDb, new CoreEventBus());

    // Invalid timezone rejected upfront with INVALID_TIMEZONE
    expect(() =>
      orch.createCronJob({
        name: "bad-tz",
        cronExpr: "30 9 * * *",
        timezone: "Mars/Olympus",
        kind: "compaction",
      }),
    ).toThrow(GuardrailError);

    // Invalid cron expression rejected upfront
    expect(() =>
      orch.createCronJob({
        name: "bad-expr",
        cronExpr: "30 9 *",
        kind: "compaction",
      }),
    ).toThrow(GuardrailError);

    const job = orch.createCronJob({
      name: "shanghai-standup",
      cronExpr: "30 9 * * 1-5",
      timezone: "Asia/Shanghai",
      kind: "compaction",
    });
    expect(job.timezone).toBe("Asia/Shanghai");

    const fired: string[] = [];
    const scheduler = new HubCronScheduler({
      listJobs: () => orch.listCronJobs(),
      markJobRan: (id, now) => orch.markCronJobRan(id, now),
      onTrigger: async (j) => {
        fired.push(j.id);
      },
    });

    expect(await scheduler.tick(shanghaiMorning)).toEqual([job.id]);
    expect(fired).toEqual([job.id]);

    // Update cron schedule, timezone, and enabled state via updateCronJob
    const updated = orch.updateCronJob(job.id, {
      cronExpr: "0 0 * * *",
      timezone: "America/New_York",
      enabled: false,
    });
    expect(updated?.cronExpr).toBe("0 0 * * *");
    expect(updated?.timezone).toBe("America/New_York");
    expect(updated?.enabled).toBe(false);

    // Disabled job never fires
    expect(await scheduler.tick(new Date("2026-12-23T05:00:00.000Z"))).toEqual([]);

    // Clearing timezone resets to UTC (undefined)
    const resetTz = orch.updateCronJob(job.id, { timezone: null, enabled: true });
    expect(resetTz?.timezone).toBeUndefined();
    expect(resetTz?.enabled).toBe(true);

    coreDb.close();
  });
});
