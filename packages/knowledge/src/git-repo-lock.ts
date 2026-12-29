import { resolve } from "node:path";

const repoQueues = new Map<string, Promise<unknown>>();

/**
 * Shared per-repository async FIFO mutex serializing concurrent Git index/commit
 * operations and quota checks across `MemoryStore` and `KnowledgeRegistry` so
 * parallel writes never collide on `.git/index.lock` or suffer quota TOCTOU races.
 */
export async function withGitRepoLock<T>(repoPath: string, fn: () => Promise<T>): Promise<T> {
  const key = resolve(repoPath);
  const prev = repoQueues.get(key) ?? Promise.resolve();

  let release!: () => void;
  const current = new Promise<void>((r) => {
    release = r;
  });
  const chained = prev.then(() => current);
  repoQueues.set(key, chained);

  await prev;
  try {
    return await fn();
  } finally {
    release();
    if (repoQueues.get(key) === chained) {
      repoQueues.delete(key);
    }
  }
}
