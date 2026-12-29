import type { CronJob, CronSchedulePreview } from "@nous/protocol";

function parseFieldValue(part: string, min: number, max: number): number[] {
  const values: number[] = [];
  const [rangePart, stepStr] = part.split("/");
  const step = stepStr ? Number(stepStr) : 1;
  if (!Number.isInteger(step) || step <= 0) {
    throw new Error(`Invalid cron step in "${part}"`);
  }

  let start = min;
  let end = max;
  if (rangePart && rangePart !== "*") {
    if (rangePart.includes("-")) {
      const [a, b] = rangePart.split("-").map(Number);
      if (a === undefined || b === undefined || !Number.isInteger(a) || !Number.isInteger(b)) {
        throw new Error(`Invalid cron range in "${part}"`);
      }
      start = a;
      end = b;
    } else {
      const single = Number(rangePart);
      if (!Number.isInteger(single)) {
        throw new Error(`Invalid cron value in "${part}"`);
      }
      start = single;
      end = stepStr ? max : single;
    }
  }

  if (start < min || end > max || start > end) {
    throw new Error(`Cron field "${part}" out of bounds [${min}, ${max}]`);
  }
  for (let v = start; v <= end; v += step) {
    values.push(v);
  }
  return values;
}

function matchesField(field: string, value: number, min: number, max: number): boolean {
  for (const part of field.split(",")) {
    if (parseFieldValue(part.trim(), min, max).includes(value)) {
      return true;
    }
  }
  return false;
}

const DOW_MAP: Record<string, number> = {
  Sun: 0,
  Mon: 1,
  Tue: 2,
  Wed: 3,
  Thu: 4,
  Fri: 5,
  Sat: 6,
};

/**
 * Validates an IANA timezone string (e.g. `"Asia/Shanghai"`, `"America/New_York"`, `"UTC"`)
 * using standard `Intl.DateTimeFormat` with zero external dependencies.
 */
export function validateCronTimezone(timezone: string): string {
  const tz = timezone.trim();
  if (!tz) {
    throw new Error("Cron timezone must be a non-empty IANA timezone name");
  }
  try {
    new Intl.DateTimeFormat("en-US", { timeZone: tz }).format(new Date(0));
    return tz;
  } catch {
    throw new Error(`Invalid IANA timezone: "${timezone}"`);
  }
}

/**
 * Validates a 5-field crontab expression (`min hour dom month dow`) upfront.
 */
export function validateCronExpression(expr: string): void {
  const fields = expr.trim().split(/\s+/);
  if (fields.length !== 5) {
    throw new Error(`Cron expression must have exactly 5 fields: got "${expr}"`);
  }
  const [minF, hourF, domF, monF, dowF] = fields as [string, string, string, string, string];
  const bounds: Array<[string, number, number]> = [
    [minF, 0, 59],
    [hourF, 0, 23],
    [domF, 1, 31],
    [monF, 1, 12],
    [dowF.replaceAll("7", "0"), 0, 6],
  ];
  for (const [field, min, max] of bounds) {
    for (const part of field.split(",")) {
      parseFieldValue(part.trim(), min, max);
    }
  }
}

function getZonedDateParts(
  date: Date,
  timezone?: string,
): { minute: number; hour: number; day: number; month: number; dow: number } {
  const tz = timezone?.trim();
  if (!tz || tz.toUpperCase() === "UTC" || tz === "Etc/UTC") {
    return {
      minute: date.getUTCMinutes(),
      hour: date.getUTCHours(),
      day: date.getUTCDate(),
      month: date.getUTCMonth() + 1,
      dow: date.getUTCDay(),
    };
  }
  const fmt = new Intl.DateTimeFormat("en-US", {
    timeZone: tz,
    hourCycle: "h23",
    month: "numeric",
    day: "numeric",
    hour: "numeric",
    minute: "numeric",
    weekday: "short",
  });
  const parts = fmt.formatToParts(date);
  const readPart = (type: Intl.DateTimeFormatPartTypes) =>
    parts.find((p) => p.type === type)?.value ?? "";
  const rawHour = Number(readPart("hour"));
  return {
    minute: Number(readPart("minute")),
    hour: rawHour === 24 ? 0 : rawHour,
    day: Number(readPart("day")),
    month: Number(readPart("month")),
    dow: DOW_MAP[readPart("weekday")] ?? date.getUTCDay(),
  };
}

/**
 * Evaluates a standard 5-field crontab expression (`min hour dom month dow`) in UTC or an optional
 * IANA timezone (e.g. `"Asia/Shanghai"`) using standard `Intl.DateTimeFormat`.
 */
export function matchesCronExpression(expr: string, date: Date, timezone?: string): boolean {
  const fields = expr.trim().split(/\s+/);
  if (fields.length !== 5) {
    throw new Error(`Cron expression must have exactly 5 fields: got "${expr}"`);
  }
  const [minF, hourF, domF, monF, dowF] = fields as [string, string, string, string, string];
  const zoned = getZonedDateParts(date, timezone);
  const dowMatch = matchesField(dowF.replaceAll("7", "0"), zoned.dow, 0, 6);

  return (
    matchesField(minF, zoned.minute, 0, 59) &&
    matchesField(hourF, zoned.hour, 0, 23) &&
    matchesField(domF, zoned.day, 1, 31) &&
    matchesField(monF, zoned.month, 1, 12) &&
    dowMatch
  );
}

function parseFieldToSet(field: string, min: number, max: number): Set<number> {
  const out = new Set<number>();
  for (const part of field.split(",")) {
    for (const value of parseFieldValue(part.trim(), min, max)) {
      out.add(value);
    }
  }
  return out;
}

/**
 * Computes the next `count` upcoming fire times for a 5-field cron expression in the requested
 * IANA timezone (default `"UTC"`), returning validation errors cleanly without throwing.
 */
export function previewCronSchedule(
  expr: string,
  timezone?: string,
  count = 5,
  nowMs = Date.now(),
): CronSchedulePreview {
  const clampedCount = Number.isFinite(count)
    ? Math.max(1, Math.min(20, Math.trunc(count)))
    : 5;
  const rawTz = timezone?.trim();
  let resolvedTz = "UTC";
  if (rawTz) {
    try {
      resolvedTz = validateCronTimezone(rawTz);
    } catch (err) {
      return {
        valid: false,
        error: err instanceof Error ? err.message : String(err),
        timezone: rawTz,
        nextRunAtMs: [],
        nextRunIso: [],
      };
    }
  }

  try {
    validateCronExpression(expr);
  } catch (err) {
    return {
      valid: false,
      error: err instanceof Error ? err.message : String(err),
      timezone: resolvedTz,
      nextRunAtMs: [],
      nextRunIso: [],
    };
  }

  const [minF, hourF, domF, monF, dowF] = expr.trim().split(/\s+/) as [
    string,
    string,
    string,
    string,
    string,
  ];
  const minSet = parseFieldToSet(minF, 0, 59);
  const hourSet = parseFieldToSet(hourF, 0, 23);
  const domSet = parseFieldToSet(domF, 1, 31);
  const monSet = parseFieldToSet(monF, 1, 12);
  const dowSet = parseFieldToSet(dowF.replaceAll("7", "0"), 0, 6);

  const isUtc = resolvedTz.toUpperCase() === "UTC" || resolvedTz === "Etc/UTC";
  const formatter = isUtc
    ? null
    : new Intl.DateTimeFormat("en-US", {
        timeZone: resolvedTz,
        hourCycle: "h23",
        month: "numeric",
        day: "numeric",
        hour: "numeric",
        minute: "numeric",
        weekday: "short",
      });

  const readParts = (ms: number) => {
    const date = new Date(ms);
    if (!formatter) {
      return {
        minute: date.getUTCMinutes(),
        hour: date.getUTCHours(),
        day: date.getUTCDate(),
        month: date.getUTCMonth() + 1,
        dow: date.getUTCDay(),
      };
    }
    const parts = formatter.formatToParts(date);
    let minute = 0;
    let hour = 0;
    let day = 1;
    let month = 1;
    let dow = date.getUTCDay();
    for (const p of parts) {
      if (p.type === "minute") minute = Number(p.value);
      else if (p.type === "hour") {
        const h = Number(p.value);
        hour = h === 24 ? 0 : h;
      } else if (p.type === "day") day = Number(p.value);
      else if (p.type === "month") month = Number(p.value);
      else if (p.type === "weekday") dow = DOW_MAP[p.value] ?? dow;
    }
    return { minute, hour, day, month, dow };
  };

  const nextRunAtMs: number[] = [];
  const nextRunIso: string[] = [];
  const safeNow = Number.isFinite(nowMs) ? nowMs : Date.now();
  // Start strictly at the next full minute boundary after `nowMs`
  let curMs = (Math.floor(safeNow / 60_000) + 1) * 60_000;
  // Search up to 5 years ahead (covers leap day Feb 29 schedules)
  const maxMs = curMs + 5 * 366 * 24 * 60 * 60_000;
  const MAX_ITERATIONS = 200_000;

  for (let i = 0; i < MAX_ITERATIONS && curMs <= maxMs && nextRunAtMs.length < clampedCount; i += 1) {
    const z = readParts(curMs);

    if (!monSet.has(z.month)) {
      if (z.day <= 26) {
        curMs += 24 * 60 * 60_000;
      } else if (z.hour <= 20) {
        curMs += 2 * 60 * 60_000;
      } else {
        curMs += 60_000;
      }
      continue;
    }

    if (!domSet.has(z.day) || !dowSet.has(z.dow)) {
      if (z.hour <= 20) {
        curMs += 2 * 60 * 60_000;
      } else {
        curMs += 60_000;
      }
      continue;
    }

    if (!hourSet.has(z.hour)) {
      if (z.minute < 15) {
        curMs += 15 * 60_000;
      } else {
        curMs += 60_000;
      }
      continue;
    }

    if (minSet.has(z.minute)) {
      nextRunAtMs.push(curMs);
      nextRunIso.push(new Date(curMs).toISOString());
    }
    curMs += 60_000;
  }

  if (nextRunAtMs.length === 0) {
    return {
      valid: false,
      error: `Cron expression "${expr}" has no matching fire times within the next 5 years`,
      timezone: resolvedTz,
      nextRunAtMs: [],
      nextRunIso: [],
    };
  }

  return {
    valid: true,
    timezone: resolvedTz,
    nextRunAtMs,
    nextRunIso,
  };
}

const PERMANENT_CRON_ERROR_CODES = new Set([
  "BUDGET_LIMIT_EXCEEDED",
  "ROOT_TOKEN_BUDGET_EXCEEDED",
  "FORBIDDEN_BY_L0_POLICY",
  "SESSION_NOT_FOUND",
  "SESSION_CLOSED",
  "BOT_NOT_FOUND",
  "PAYLOAD_CONFLICT",
  "CRON_TARGET_DELETED",
]);

export const DEFAULT_ONE_SHOT_MAX_RETRIES = 5;
const ONE_SHOT_RETRY_BASE_BACKOFF_MS = 15_000;
const ONE_SHOT_RETRY_MAX_BACKOFF_MS = 5 * 60_000;

export function isPermanentCronTriggerError(err: unknown): boolean {
  if (!err || typeof err !== "object") return false;
  const rec = err as { code?: unknown; permanent?: unknown };
  if (rec.permanent === true) return true;
  if (typeof rec.code === "string" && PERMANENT_CRON_ERROR_CODES.has(rec.code)) {
    return true;
  }
  return false;
}

export interface CronSchedulerDeps {
  listJobs: () => CronJob[];
  markJobRan: (jobId: string, now: number) => void;
  /** Optional check invoked before claiming a due one-shot wakeup; returns true when deferred. */
  shouldDeferOneShotJob?: (job: CronJob, now: number) => boolean;
  /** Atomic claim callback for `scheduleMode === "once"` jobs; returns true iff this caller won exact-once fire. */
  claimOneShotJob?: (jobId: string, now: number) => boolean;
  /** Optional preservation/retry callback invoked if a claimed one-shot job fails transiently during dispatch. */
  deferOneShotJob?: (job: CronJob, nextRunAt: number) => void;
  /** Optional cap on consecutive transient retries for one-shot wakeups (default 5). */
  maxOneShotRetries?: number;
  /** Optional hook invoked when a one-shot wakeup is dead-lettered (permanent error or retries exhausted). */
  onOneShotDeadLettered?: (job: CronJob, err: unknown, attempts: number) => void;
  /** Optional error hook invoked when an individual job fails inside `tick()`. */
  onJobError?: (job: CronJob, err: unknown) => void;
  onTrigger: (job: CronJob, now: Date) => Promise<{ deferred?: boolean } | void>;
}

/**
 * Lightweight Hub-side Cron Scheduler (zero external dependencies, evaluates 5-field cron in UTC or IANA timezone,
 * plus exact-once delayed wakeups when `scheduleMode === "once"`).
 * Prevents duplicate firing within the same minute via persisted `lastRunAt`, and prevents duplicate
 * one-shot firing via atomic `claimOneShotJob`.
 */
export class HubCronScheduler {
  private timer: NodeJS.Timeout | null = null;
  private running = false;
  private readonly fallbackClaimedOnce = new Set<string>();
  private readonly oneShotRetryCounts = new Map<string, number>();

  constructor(
    private readonly deps: CronSchedulerDeps,
    private readonly tickIntervalMs = 30_000,
  ) {}

  public start(): void {
    if (this.timer) return;
    this.timer = setInterval(() => {
      void this.tick(new Date());
    }, this.tickIntervalMs);
    this.timer.unref?.();
  }

  public stop(): void {
    if (this.timer) {
      clearInterval(this.timer);
      this.timer = null;
    }
  }

  public async tick(now = new Date()): Promise<string[]> {
    if (this.running) return [];
    this.running = true;
    const triggered: string[] = [];
    const nowMs = now.getTime();
    const minuteBucket = Math.floor(nowMs / 60_000);

    try {
      for (const job of this.deps.listJobs()) {
        if (!job.enabled) continue;

        try {
          if (job.scheduleMode === "once") {
            if (job.firedAt !== null && job.firedAt !== undefined) continue;
            if (typeof job.runAt !== "number" || !Number.isFinite(job.runAt) || job.runAt > nowMs) {
              continue;
            }
            if (this.deps.shouldDeferOneShotJob?.(job, nowMs)) {
              continue;
            }
            let claimedViaCallback = false;
            if (this.deps.claimOneShotJob) {
              if (!this.deps.claimOneShotJob(job.id, nowMs)) {
                continue;
              }
              claimedViaCallback = true;
            } else {
              if (this.fallbackClaimedOnce.has(job.id)) continue;
              this.fallbackClaimedOnce.add(job.id);
              this.deps.markJobRan(job.id, nowMs);
            }
            try {
              const outcome = await this.deps.onTrigger(job, now);
              this.oneShotRetryCounts.delete(job.id);
              if (!outcome || !outcome.deferred) {
                triggered.push(job.id);
              }
            } catch (triggerErr) {
              const maxRetries = Math.max(
                0,
                Math.trunc(this.deps.maxOneShotRetries ?? DEFAULT_ONE_SHOT_MAX_RETRIES),
              );
              const attempts = (this.oneShotRetryCounts.get(job.id) ?? 0) + 1;
              if (isPermanentCronTriggerError(triggerErr) || attempts > maxRetries) {
                // Dead-letter permanently failed or retry-exhausted one-shot wakeups instead of looping every 15s
                this.oneShotRetryCounts.delete(job.id);
                this.deps.onOneShotDeadLettered?.(job, triggerErr, attempts);
              } else {
                this.oneShotRetryCounts.set(job.id, attempts);
                const backoffMs = Math.min(
                  ONE_SHOT_RETRY_MAX_BACKOFF_MS,
                  ONE_SHOT_RETRY_BASE_BACKOFF_MS * 2 ** (attempts - 1),
                );
                if (claimedViaCallback) {
                  this.deps.deferOneShotJob?.(job, nowMs + backoffMs);
                } else {
                  this.fallbackClaimedOnce.delete(job.id);
                }
              }
              this.deps.onJobError?.(job, triggerErr);
            }
            continue;
          }

          if (job.lastRunAt && Math.floor(job.lastRunAt / 60_000) === minuteBucket) {
            continue;
          }
          if (matchesCronExpression(job.cronExpr, now, job.timezone)) {
            this.deps.markJobRan(job.id, nowMs);
            await this.deps.onTrigger(job, now);
            triggered.push(job.id);
          }
        } catch (err) {
          // Per-job fault isolation: one failing job must NEVER block subsequent jobs in the tick
          this.deps.onJobError?.(job, err);
        }
      }
    } finally {
      this.running = false;
    }
    return triggered;
  }
}
