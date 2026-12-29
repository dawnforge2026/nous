interface GateWaiter {
  mode: "shared" | "exclusive";
  subKey?: string;
  grant: () => void;
}

interface GateBucket {
  activeExclusive: boolean;
  activeSharedCount: number;
  activeSubKeys: Set<string>;
  queue: GateWaiter[];
}

/**
 * Fair FIFO per-profile concurrency gate supporting:
 * - **Shared mode** (`runShared(profileKey, leaseId, fn)`): multiple distinct tab leases on the
 *   same profile execute tab-scoped read-only CDP hot-channel ops concurrently, while ops
 *   targeting the *same* `leaseId` serialize strictly.
 * - **Exclusive mode** (`runExclusive(profileKey, fn)`): daemon lifecycle, tab switching/focusing,
 *   interactive mutations, and CLI fallback paths acquire the profile exclusively in strict FIFO
 *   arrival order (no writer starvation — later shared arrivals never leapfrog a queued writer).
 */
export class BrowserConcurrencyGate {
  private readonly buckets = new Map<string, GateBucket>();

  public async runShared<T>(
    profileKey: string,
    subKey: string,
    fn: () => Promise<T>,
  ): Promise<T> {
    const bucket = this.getOrCreateBucket(profileKey);
    const canAcquireNow =
      !bucket.activeExclusive &&
      !bucket.activeSubKeys.has(subKey) &&
      !this.hasExclusiveWaiter(bucket);

    if (canAcquireNow) {
      bucket.activeSharedCount += 1;
      bucket.activeSubKeys.add(subKey);
    } else {
      await new Promise<void>((resolve) => {
        bucket.queue.push({ mode: "shared", subKey, grant: resolve });
      });
    }

    try {
      return await fn();
    } finally {
      bucket.activeSharedCount = Math.max(0, bucket.activeSharedCount - 1);
      bucket.activeSubKeys.delete(subKey);
      this.drain(profileKey, bucket);
    }
  }

  public async runExclusive<T>(profileKey: string, fn: () => Promise<T>): Promise<T> {
    const bucket = this.getOrCreateBucket(profileKey);
    const canAcquireNow =
      !bucket.activeExclusive && bucket.activeSharedCount === 0 && bucket.queue.length === 0;

    if (canAcquireNow) {
      bucket.activeExclusive = true;
    } else {
      await new Promise<void>((resolve) => {
        bucket.queue.push({ mode: "exclusive", grant: resolve });
      });
    }

    try {
      return await fn();
    } finally {
      bucket.activeExclusive = false;
      this.drain(profileKey, bucket);
    }
  }

  /** Diagnostic snapshot for testing and observability. */
  public getState(profileKey: string): {
    activeExclusive: boolean;
    activeSharedCount: number;
    activeSubKeys: string[];
    queuedCount: number;
  } {
    const bucket = this.buckets.get(profileKey);
    if (!bucket) {
      return {
        activeExclusive: false,
        activeSharedCount: 0,
        activeSubKeys: [],
        queuedCount: 0,
      };
    }
    return {
      activeExclusive: bucket.activeExclusive,
      activeSharedCount: bucket.activeSharedCount,
      activeSubKeys: [...bucket.activeSubKeys],
      queuedCount: bucket.queue.length,
    };
  }

  private getOrCreateBucket(profileKey: string): GateBucket {
    let bucket = this.buckets.get(profileKey);
    if (!bucket) {
      bucket = {
        activeExclusive: false,
        activeSharedCount: 0,
        activeSubKeys: new Set<string>(),
        queue: [],
      };
      this.buckets.set(profileKey, bucket);
    }
    return bucket;
  }

  private hasExclusiveWaiter(bucket: GateBucket): boolean {
    for (const waiter of bucket.queue) {
      if (waiter.mode === "exclusive") return true;
    }
    return false;
  }

  private drain(profileKey: string, bucket: GateBucket): void {
    while (bucket.queue.length > 0 && !bucket.activeExclusive) {
      const head = bucket.queue[0]!;
      if (head.mode === "exclusive") {
        if (bucket.activeSharedCount === 0) {
          bucket.queue.shift();
          bucket.activeExclusive = true;
          head.grant();
        }
        // Exclusive waiter at head blocks all subsequent entries until granted and finished.
        break;
      }

      // Scan shared waiters ahead of the first exclusive barrier so distinct leases can run
      // concurrently while same-lease waiters preserve strict FIFO order.
      let grantedAny = false;
      const blockedSubKeys = new Set<string>(bucket.activeSubKeys);
      for (let i = 0; i < bucket.queue.length; ) {
        const entry = bucket.queue[i]!;
        if (entry.mode === "exclusive") {
          // Strict FIFO barrier: never let shared entries behind a writer leapfrog it.
          break;
        }
        if (entry.subKey && blockedSubKeys.has(entry.subKey)) {
          // Preserve strict per-lease FIFO ordering; skip to check distinct leases ahead of writer.
          i += 1;
          continue;
        }
        bucket.queue.splice(i, 1);
        bucket.activeSharedCount += 1;
        if (entry.subKey) {
          bucket.activeSubKeys.add(entry.subKey);
          blockedSubKeys.add(entry.subKey);
        }
        grantedAny = true;
        entry.grant();
      }
      if (!grantedAny) break;
    }

    if (
      !bucket.activeExclusive &&
      bucket.activeSharedCount === 0 &&
      bucket.queue.length === 0 &&
      this.buckets.get(profileKey) === bucket
    ) {
      this.buckets.delete(profileKey);
    }
  }
}
