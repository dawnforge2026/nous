import type { CronJob } from "@nous/protocol";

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

/**
 * Evaluates a standard 5-field UTC crontab expression (`min hour dom month dow`).
 */
export function matchesCronExpression(expr: string, date: Date): boolean {
  const fields = expr.trim().split(/\s+/);
  if (fields.length !== 5) {
    throw new Error(`Cron expression must have exactly 5 fields: got "${expr}"`);
  }
  const [minF, hourF, domF, monF, dowF] = fields as [string, string, string, string, string];
  const dow = date.getUTCDay();
  const dowMatch = matchesField(dowF.replaceAll("7", "0"), dow, 0, 6);

  return (
    matchesField(minF, date.getUTCMinutes(), 0, 59) &&
    matchesField(hourF, date.getUTCHours(), 0, 23) &&
    matchesField(domF, date.getUTCDate(), 1, 31) &&
    matchesField(monF, date.getUTCMonth() + 1, 1, 12) &&
    dowMatch
  );
}

export interface CronSchedulerDeps {
  listJobs: () => CronJob[];
  markJobRan: (jobId: string, now: number) => void;
  onTrigger: (job: CronJob, now: Date) => Promise<void>;
}

/**
 * Lightweight Hub-side Cron Scheduler (zero external dependencies, evaluates 5-field UTC cron).
 * Prevents duplicate firing within the same UTC minute via persisted `lastRunAt`.
 */
export class HubCronScheduler {
  private timer: NodeJS.Timeout | null = null;
  private running = false;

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
    const minuteBucket = Math.floor(now.getTime() / 60_000);

    try {
      for (const job of this.deps.listJobs()) {
        if (!job.enabled) continue;
        if (job.lastRunAt && Math.floor(job.lastRunAt / 60_000) === minuteBucket) {
          continue;
        }
        if (matchesCronExpression(job.cronExpr, now)) {
          this.deps.markJobRan(job.id, now.getTime());
          await this.deps.onTrigger(job, now);
          triggered.push(job.id);
        }
      }
    } finally {
      this.running = false;
    }
    return triggered;
  }
}
