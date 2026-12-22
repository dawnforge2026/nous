import { describe, expect, it } from "vitest";
import { CoreDatabase, CoreEventBus, CoreOrchestrator, HubCronScheduler, matchesCronExpression } from "./index.js";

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
});
