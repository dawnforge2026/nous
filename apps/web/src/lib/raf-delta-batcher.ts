/**
 * 60fps requestAnimationFrame coalescer for high-frequency WebSocket text/thinking deltas.
 */
export function createRafDeltaBatcher<T>(
  onFlush: (items: T[]) => void,
): { push: (item: T) => void; flushNow: () => void; cancel: () => void } {
  let queue: T[] = [];
  let frameId: number | null = null;

  const flush = () => {
    frameId = null;
    if (queue.length === 0) return;
    const batch = queue;
    queue = [];
    onFlush(batch);
  };

  return {
    push(item: T) {
      queue.push(item);
      if (frameId === null) {
        if (typeof window !== "undefined" && typeof window.requestAnimationFrame === "function") {
          frameId = window.requestAnimationFrame(flush);
        } else {
          frameId = setTimeout(flush, 16) as unknown as number;
        }
      }
    },
    flushNow() {
      if (frameId !== null) {
        if (typeof window !== "undefined" && typeof window.cancelAnimationFrame === "function") {
          window.cancelAnimationFrame(frameId);
        } else {
          clearTimeout(frameId as unknown as ReturnType<typeof setTimeout>);
        }
        frameId = null;
      }
      flush();
    },
    cancel() {
      if (frameId !== null) {
        if (typeof window !== "undefined" && typeof window.cancelAnimationFrame === "function") {
          window.cancelAnimationFrame(frameId);
        } else {
          clearTimeout(frameId as unknown as ReturnType<typeof setTimeout>);
        }
        frameId = null;
      }
      queue = [];
    },
  };
}
