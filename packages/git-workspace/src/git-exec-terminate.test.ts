import { spawn } from "node:child_process";
import { EventEmitter } from "node:events";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import {
  runGit,
  runGitBounded,
  terminateGitChild,
  type SpawnedKillerProcess,
  type TerminableGitChild,
} from "./git-exec.js";

class FakeGitChild extends EventEmitter implements TerminableGitChild {
  exitCode: number | null = null;
  signalCode: NodeJS.Signals | null = null;
  readonly killCalls: Array<NodeJS.Signals | number | undefined> = [];

  kill(signal?: NodeJS.Signals | number): boolean {
    this.killCalls.push(signal);
    return true;
  }
}

class FakeKillerProcess extends EventEmitter implements SpawnedKillerProcess {
  unrefCalled = false;

  unref(): this {
    this.unrefCalled = true;
    return this;
  }
}

describe("terminateGitChild", () => {
  afterEach(() => {
    vi.useRealTimers();
  });

  describe("win32 process-tree termination", () => {
    it("spawns taskkill /T /F /PID <pid> with stdio ignore and windowsHide", () => {
      const child = new FakeGitChild();
      const killer = new FakeKillerProcess();
      const spawnFn = vi.fn(() => killer);

      terminateGitChild(4242, child, {
        platform: "win32",
        spawnFn,
      });

      expect(spawnFn).toHaveBeenCalledTimes(1);
      expect(spawnFn).toHaveBeenCalledWith("taskkill", ["/T", "/F", "/PID", "4242"], {
        stdio: "ignore",
        windowsHide: true,
      });
      expect(killer.unrefCalled).toBe(true);

      killer.emit("exit", 0, null);
      expect(child.killCalls).toEqual([]);
    });

    it("falls back to child.kill() when pid is missing or invalid", () => {
      const childUndefined = new FakeGitChild();
      const childZero = new FakeGitChild();
      const spawnFn = vi.fn(() => new FakeKillerProcess());

      terminateGitChild(undefined, childUndefined, {
        platform: "win32",
        spawnFn,
      });
      terminateGitChild(0, childZero, {
        platform: "win32",
        spawnFn,
      });

      expect(spawnFn).not.toHaveBeenCalled();
      expect(childUndefined.killCalls).toEqual([undefined]);
      expect(childZero.killCalls).toEqual([undefined]);
    });

    it("falls back to child.kill() if taskkill throws synchronously on spawn", () => {
      const child = new FakeGitChild();
      const spawnFn = vi.fn(() => {
        throw new Error("spawn taskkill ENOENT");
      });

      terminateGitChild(5150, child, {
        platform: "win32",
        spawnFn,
      });

      expect(spawnFn).toHaveBeenCalledTimes(1);
      expect(child.killCalls).toEqual([undefined]);
    });

    it("falls back to child.kill() if taskkill emits an async error event", () => {
      const child = new FakeGitChild();
      const killer = new FakeKillerProcess();
      const spawnFn = vi.fn(() => killer);

      terminateGitChild(6060, child, {
        platform: "win32",
        spawnFn,
      });

      expect(child.killCalls).toEqual([]);
      expect(() => killer.emit("error", new Error("ENOENT"))).not.toThrow();
      expect(child.killCalls).toEqual([undefined]);
    });

    it("falls back to child.kill() if taskkill exits non-zero while child is still alive", () => {
      const child = new FakeGitChild();
      const killer = new FakeKillerProcess();
      const spawnFn = vi.fn(() => killer);

      terminateGitChild(7070, child, {
        platform: "win32",
        spawnFn,
      });

      killer.emit("exit", 1, null);
      expect(child.killCalls).toEqual([undefined]);
    });

    it("does not fall back when child already exited before taskkill fails", () => {
      const child = new FakeGitChild();
      const killer = new FakeKillerProcess();
      const spawnFn = vi.fn(() => killer);

      terminateGitChild(8080, child, {
        platform: "win32",
        spawnFn,
      });

      child.exitCode = 0;
      killer.emit("exit", 128, null);
      expect(child.killCalls).toEqual([]);
    });

    it("is a no-op if child has already exited", () => {
      const child = new FakeGitChild();
      child.exitCode = 0;
      const spawnFn = vi.fn(() => new FakeKillerProcess());

      terminateGitChild(9090, child, {
        platform: "win32",
        spawnFn,
      });

      expect(spawnFn).not.toHaveBeenCalled();
      expect(child.killCalls).toEqual([]);
    });
  });

  describe("POSIX process-group termination and SIGKILL escalation", () => {
    it("sends SIGTERM to -pid and escalates to SIGKILL after graceMs if child does not exit", () => {
      vi.useFakeTimers();
      const child = new FakeGitChild();
      const killFn = vi.fn(() => true);

      terminateGitChild(1234, child, {
        platform: "linux",
        graceMs: 2_000,
        killFn,
      });

      expect(killFn).toHaveBeenCalledTimes(1);
      expect(killFn).toHaveBeenNthCalledWith(1, -1234, "SIGTERM");
      expect(child.killCalls).toEqual([]);

      vi.advanceTimersByTime(1_999);
      expect(killFn).toHaveBeenCalledTimes(1);

      vi.advanceTimersByTime(1);
      expect(killFn).toHaveBeenCalledTimes(2);
      expect(killFn).toHaveBeenNthCalledWith(2, -1234, "SIGKILL");
      expect(child.listenerCount("exit")).toBe(0);
      expect(child.listenerCount("close")).toBe(0);
    });

    it("cancels SIGKILL escalation immediately when child emits exit before graceMs", () => {
      vi.useFakeTimers();
      const child = new FakeGitChild();
      const killFn = vi.fn(() => true);

      terminateGitChild(2345, child, {
        platform: "darwin",
        graceMs: 2_000,
        killFn,
      });

      expect(killFn).toHaveBeenCalledTimes(1);
      expect(killFn).toHaveBeenCalledWith(-2345, "SIGTERM");

      vi.advanceTimersByTime(500);
      child.signalCode = "SIGTERM";
      child.emit("exit", null, "SIGTERM");

      expect(child.listenerCount("exit")).toBe(0);
      expect(child.listenerCount("close")).toBe(0);

      vi.advanceTimersByTime(5_000);
      expect(killFn).toHaveBeenCalledTimes(1);
      expect(child.killCalls).toEqual([]);
    });

    it("cancels SIGKILL escalation immediately when child emits close before graceMs", () => {
      vi.useFakeTimers();
      const child = new FakeGitChild();
      const killFn = vi.fn(() => true);

      terminateGitChild(3456, child, {
        platform: "linux",
        graceMs: 1_000,
        killFn,
      });

      child.emit("close", 0, null);
      expect(child.listenerCount("exit")).toBe(0);
      expect(child.listenerCount("close")).toBe(0);

      vi.advanceTimersByTime(2_000);
      expect(killFn).toHaveBeenCalledTimes(1);
    });

    it("falls back to child.kill() for both SIGTERM and SIGKILL when process group kill fails", () => {
      vi.useFakeTimers();
      const child = new FakeGitChild();
      const killFn = vi.fn(() => {
        throw Object.assign(new Error("ESRCH"), { code: "ESRCH" });
      });

      terminateGitChild(4567, child, {
        platform: "linux",
        graceMs: 500,
        killFn,
      });

      expect(killFn).toHaveBeenCalledWith(-4567, "SIGTERM");
      expect(child.killCalls).toEqual(["SIGTERM"]);

      vi.advanceTimersByTime(500);
      expect(killFn).toHaveBeenCalledWith(-4567, "SIGKILL");
      expect(child.killCalls).toEqual(["SIGTERM", "SIGKILL"]);
    });

    it("is a no-op if child has already exited", () => {
      vi.useFakeTimers();
      const child = new FakeGitChild();
      child.signalCode = "SIGTERM";
      const killFn = vi.fn(() => true);

      terminateGitChild(5678, child, {
        platform: "linux",
        graceMs: 500,
        killFn,
      });

      vi.advanceTimersByTime(1_000);
      expect(killFn).not.toHaveBeenCalled();
      expect(child.killCalls).toEqual([]);
      expect(child.listenerCount("exit")).toBe(0);
      expect(child.listenerCount("close")).toBe(0);
    });

    it.skipIf(process.platform === "win32")(
      "escalates to SIGKILL on a real detached POSIX process that ignores SIGTERM",
      async () => {
        const child = spawn(
          process.execPath,
          [
            "-e",
            "process.on('SIGTERM', () => {}); process.stdout.write('READY\\n'); setInterval(() => {}, 1000);",
          ],
          {
            detached: true,
            stdio: ["ignore", "pipe", "ignore"],
          },
        );

        await new Promise<void>((resolve, reject) => {
          child.once("error", reject);
          child.stdout.once("data", () => resolve());
        });

        const startedAt = Date.now();
        terminateGitChild(child.pid, child, { graceMs: 120 });

        const { signal } = await new Promise<{ code: number | null; signal: NodeJS.Signals | null }>(
          (resolve, reject) => {
            child.once("error", reject);
            child.once("close", (code, sig) => resolve({ code, signal: sig }));
          },
        );

        expect(signal).toBe("SIGKILL");
        expect(Date.now() - startedAt).toBeLessThan(3_000);
      },
    );

    it.skipIf(process.platform === "win32")(
      "exits promptly on SIGTERM without waiting for SIGKILL escalation grace timeout",
      async () => {
        const child = spawn(
          process.execPath,
          ["-e", "process.stdout.write('READY\\n'); setInterval(() => {}, 1000);"],
          {
            detached: true,
            stdio: ["ignore", "pipe", "ignore"],
          },
        );

        await new Promise<void>((resolve, reject) => {
          child.once("error", reject);
          child.stdout.once("data", () => resolve());
        });

        const startedAt = Date.now();
        terminateGitChild(child.pid, child, { graceMs: 5_000 });

        const { signal } = await new Promise<{ code: number | null; signal: NodeJS.Signals | null }>(
          (resolve, reject) => {
            child.once("error", reject);
            child.once("close", (code, sig) => resolve({ code, signal: sig }));
          },
        );

        expect(signal).toBe("SIGTERM");
        expect(Date.now() - startedAt).toBeLessThan(2_000);
      },
    );
  });
});

describe("runGitBounded termination lifecycle", () => {
  const dirs: string[] = [];

  afterEach(() => {
    for (const d of dirs.splice(0)) {
      rmSync(d, { recursive: true, force: true });
    }
  });

  it("cleanly terminates a timed-out git subprocess without hanging and releases cwd", async () => {
    const repo = mkdtempSync(join(tmpdir(), "nous-git-bounded-timeout-"));
    dirs.push(repo);
    await runGit(repo, ["init", "-q"]);

    const nodeBin = process.execPath.replaceAll("\\", "/");
    const startedAt = Date.now();
    await expect(
      runGitBounded(
        repo,
        ["-c", `alias.slow=!"${nodeBin}" -e 'setTimeout(() => {}, 30000)'`, "slow"],
        {
          timeoutMs: 150,
          terminateGraceMs: 150,
        },
      ),
    ).rejects.toMatchObject({
      code: "ETIMEDOUT",
    });

    expect(Date.now() - startedAt).toBeLessThan(4_000);

    // Child has closed before rejection, so removing cwd succeeds cleanly (guards Windows EBUSY)
    rmSync(repo, { recursive: true, force: true });
    dirs.pop();
  });

  it("cleanly terminates a git subprocess when stdout hits maxOutputBytes without hanging", async () => {
    const repo = mkdtempSync(join(tmpdir(), "nous-git-bounded-cap-"));
    dirs.push(repo);
    await runGit(repo, ["init", "-q"]);

    const nodeBin = process.execPath.replaceAll("\\", "/");
    const startedAt = Date.now();
    const res = await runGitBounded(
      repo,
      [
        "-c",
        `alias.flood=!"${nodeBin}" -e 'const buf = Buffer.alloc(4096, 65); setInterval(() => { try { process.stdout.write(buf); } catch {} }, 10);'`,
        "flood",
      ],
      {
        maxOutputBytes: 1024,
        timeoutMs: 5_000,
        terminateGraceMs: 150,
      },
    );

    expect(res.truncated).toBe(true);
    expect(Buffer.byteLength(res.stdout, "utf-8")).toBeLessThanOrEqual(1024);
    expect(Date.now() - startedAt).toBeLessThan(4_000);
  });
});
