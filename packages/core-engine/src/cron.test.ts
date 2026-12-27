import { describe, expect, it } from "vitest";
import {
  CoreDatabase,
  CoreEventBus,
  CoreOrchestrator,
  GuardrailError,
  HubCronScheduler,
  matchesCronExpression,
  previewCronSchedule,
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

  it("previewCronSchedule computes next N fire times across UTC and IANA timezones and reports errors cleanly", () => {
    // 2026-12-25T01:00:00.000Z === 2026-12-25 09:00 Asia/Shanghai (Friday)
    const baseMs = Date.parse("2026-12-25T01:00:00.000Z");

    // Workdays 09:30 Asia/Shanghai -> Fri Dec 25, Mon Dec 28, Tue Dec 29, Wed Dec 30, Thu Dec 31
    const shanghaiPreview = previewCronSchedule("30 9 * * 1-5", "Asia/Shanghai", 5, baseMs);
    expect(shanghaiPreview.valid).toBe(true);
    expect(shanghaiPreview.timezone).toBe("Asia/Shanghai");
    expect(shanghaiPreview.nextRunIso).toEqual([
      "2026-12-25T01:30:00.000Z",
      "2026-12-28T01:30:00.000Z",
      "2026-12-29T01:30:00.000Z",
      "2026-12-30T01:30:00.000Z",
      "2026-12-31T01:30:00.000Z",
    ]);
    expect(shanghaiPreview.nextRunAtMs).toEqual(shanghaiPreview.nextRunIso.map((s) => Date.parse(s)));

    // UTC every 15 minutes
    const utcPreview = previewCronSchedule("*/15 * * * *", "UTC", 3, baseMs);
    expect(utcPreview.valid).toBe(true);
    expect(utcPreview.timezone).toBe("UTC");
    expect(utcPreview.nextRunIso).toEqual([
      "2026-12-25T01:15:00.000Z",
      "2026-12-25T01:30:00.000Z",
      "2026-12-25T01:45:00.000Z",
    ]);

    // Default timezone falls back to UTC
    const defaultTzPreview = previewCronSchedule("0 12 * * *", undefined, 2, baseMs);
    expect(defaultTzPreview.valid).toBe(true);
    expect(defaultTzPreview.timezone).toBe("UTC");
    expect(defaultTzPreview.nextRunIso).toEqual([
      "2026-12-25T12:00:00.000Z",
      "2026-12-26T12:00:00.000Z",
    ]);

    // Invalid cron expression
    const badExpr = previewCronSchedule("99 9 * * *", "Asia/Shanghai", 5, baseMs);
    expect(badExpr.valid).toBe(false);
    expect(badExpr.error).toContain("out of bounds");
    expect(badExpr.nextRunAtMs).toEqual([]);

    // Invalid field count
    const shortExpr = previewCronSchedule("30 9 *", "UTC", 5, baseMs);
    expect(shortExpr.valid).toBe(false);
    expect(shortExpr.error).toContain("exactly 5 fields");

    // Invalid IANA timezone
    const badTz = previewCronSchedule("30 9 * * *", "Mars/Olympus", 5, baseMs);
    expect(badTz.valid).toBe(false);
    expect(badTz.error).toContain("Invalid IANA timezone");

    // Impossible date (Feb 31)
    const impossible = previewCronSchedule("0 0 31 2 *", "UTC", 5, baseMs);
    expect(impossible.valid).toBe(false);
    expect(impossible.error).toContain("no matching fire times");
  });

  it("listCronJobRuns returns jobs ordered by created_at DESC with computed durationMs", () => {
    const coreDb = new CoreDatabase(":memory:");
    const orch = new CoreOrchestrator(coreDb, new CoreEventBus());
    orch.upsertNode({
      id: "node-cron",
      name: "Cron Node",
      platform: "linux",
      arch: "x64",
      publicKey: "pub",
      capabilities: {
        acpProviders: ["codex-acp"],
        herdrCore: false,
        agentBrowser: false,
        osSandbox: "none",
        cow: "none",
      },
      allowedRoots: ["/tmp"],
    });
    const bot = orch.createBot({
      name: "Cron Bot",
      defaultNodeId: "node-cron",
      defaultProvider: "codex-acp",
      defaultModel: "gpt-5-codex",
      homeDir: "/tmp",
    });
    const sess = orch.createSession({ botId: bot.id, title: "Cron Run Session" });
    const cron = orch.createCronJob({
      name: "Hourly check",
      cronExpr: "0 * * * *",
      timezone: "Asia/Shanghai",
      kind: "turn",
      botId: bot.id,
      prompt: "Check health",
    });

    coreDb.db
      .prepare(
        `INSERT INTO jobs (id, run_id, session_id, cron_job_id, node_id, generation, permission_level, state, last_activity_at, error_text, created_at, finished_at)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      )
      .run(
        "job_old",
        "run_old",
        sess.id,
        cron.id,
        "node-cron",
        1,
        "L1",
        "failed",
        1_700_000_005_000,
        "Provider timed out",
        1_700_000_000_000,
        1_700_000_005_000,
      );
    coreDb.db
      .prepare(
        `INSERT INTO jobs (id, run_id, session_id, cron_job_id, node_id, generation, permission_level, state, last_activity_at, error_text, created_at, finished_at)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      )
      .run(
        "job_new",
        "run_new",
        sess.id,
        cron.id,
        "node-cron",
        2,
        "L1",
        "succeeded",
        1_700_003_602_500,
        null,
        1_700_003_600_000,
        1_700_003_602_500,
      );

    const runs = orch.listCronJobRuns(cron.id, 10);
    expect(runs).toHaveLength(2);
    expect(runs[0]).toEqual({
      jobId: "job_new",
      runId: "run_new",
      sessionId: sess.id,
      state: "succeeded",
      createdAt: 1_700_003_600_000,
      startedAt: 1_700_003_600_000,
      finishedAt: 1_700_003_602_500,
      durationMs: 2_500,
      errorText: null,
    });
    expect(runs[1]).toEqual({
      jobId: "job_old",
      runId: "run_old",
      sessionId: sess.id,
      state: "failed",
      createdAt: 1_700_000_000_000,
      startedAt: 1_700_000_000_000,
      finishedAt: 1_700_000_005_000,
      durationMs: 5_000,
      errorText: "Provider timed out",
    });

    coreDb.close();
  });
});
