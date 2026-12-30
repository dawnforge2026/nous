import type { ChildProcess } from "node:child_process";
import { existsSync } from "node:fs";
import { createServer } from "node:net";
import { isLoopbackMobileHost } from "@nous/protocol";
import { MobileCuaError } from "../mobile-cua-error.js";
import { killProcessTree, sanitizeSubprocessEnv } from "../platform/process-tree.js";

/**
 * Validates that a host string is strictly loopback (`127.0.0.0/8`, `localhost`, or `::1`).
 * Fails closed with `INSECURE_DRIVER_URL_BLOCKED` on any non-loopback address.
 */
export function assertLoopbackDriverHost(host: string): string {
  const trimmed = host.trim();
  if (!isLoopbackMobileHost(trimmed)) {
    throw new MobileCuaError(
      "INSECURE_DRIVER_URL_BLOCKED",
      `Refusing non-loopback mobile driver host "${trimmed}"; only 127.0.0.1, localhost, or ::1 are allowed`,
    );
  }
  return trimmed.replace(/^\[|\]$/g, "");
}

/**
 * Validates that a driver HTTP/HTTPS URL is strictly loopback with no embedded credentials.
 * Fails closed with `INSECURE_DRIVER_URL_BLOCKED`.
 */
export function assertLoopbackDriverUrl(rawUrl: string): URL {
  const trimmed = rawUrl.trim();
  if (!trimmed) {
    throw new MobileCuaError(
      "INSECURE_DRIVER_URL_BLOCKED",
      "Mobile CUA hot driver URL must not be empty",
    );
  }
  let parsed: URL;
  try {
    parsed = new URL(trimmed);
  } catch {
    throw new MobileCuaError(
      "INSECURE_DRIVER_URL_BLOCKED",
      `Invalid mobile CUA hot driver URL: "${trimmed}"`,
    );
  }
  if (parsed.protocol !== "http:" && parsed.protocol !== "https:") {
    throw new MobileCuaError(
      "INSECURE_DRIVER_URL_BLOCKED",
      `Unsupported mobile CUA driver protocol "${parsed.protocol}"; only http:// or https:// on loopback is allowed`,
    );
  }
  if (parsed.username || parsed.password) {
    throw new MobileCuaError(
      "INSECURE_DRIVER_URL_BLOCKED",
      "Mobile CUA hot driver URL must not contain embedded credentials",
    );
  }
  if (!isLoopbackMobileHost(parsed.hostname)) {
    throw new MobileCuaError(
      "INSECURE_DRIVER_URL_BLOCKED",
      `Refusing non-loopback mobile CUA driver URL host "${parsed.hostname}"; only 127.0.0.1, [::1], or localhost are allowed`,
    );
  }
  return parsed;
}

/**
 * Builds a sanitized environment for mobile driver subprocesses (strips secrets and stale macOS SDKROOT).
 */
export function buildSanitizedMobileDriverEnv(
  baseEnv: NodeJS.ProcessEnv = process.env,
  opts: {
    platform?: NodeJS.Platform;
    exists?: (targetPath: string) => boolean;
  } = {},
): NodeJS.ProcessEnv {
  const env = sanitizeSubprocessEnv(baseEnv);
  const platform = opts.platform ?? process.platform;
  if (platform === "darwin" && typeof env.SDKROOT === "string") {
    const sdkRoot = env.SDKROOT.trim();
    const checkExists = opts.exists ?? existsSync;
    if (!sdkRoot || !checkExists(sdkRoot)) {
      delete env.SDKROOT;
    }
  }
  return env;
}

/**
 * Windows `EBUSY`-safe subprocess termination helper:
 * Registers a `"close"` listener BEFORE terminating the process tree via `killProcessTree`,
 * destroys open stdio handles, and awaits `"close"` (bounded by timeout) so Windows releases
 * directory/file handles cleanly before any teardown or temp cleanup runs.
 */
export async function terminateChildProcessSafely(
  child: ChildProcess,
  opts: {
    graceMs?: number;
    closeWaitMs?: number;
    killTree?: (pid: number, graceMs?: number) => Promise<void>;
  } = {},
): Promise<void> {
  const graceMs = Math.max(100, opts.graceMs ?? 2_000);
  const closeWaitMs = Math.max(250, opts.closeWaitMs ?? graceMs + 2_000);
  const killTree = opts.killTree ?? killProcessTree;

  const alreadyClosed = child.exitCode !== null || child.signalCode !== null;

  const closePromise = alreadyClosed
    ? Promise.resolve()
    : new Promise<void>((resolve) => {
        let settled = false;
        const finish = () => {
          if (settled) return;
          settled = true;
          clearTimeout(timer);
          child.removeListener("close", finish);
          child.removeListener("exit", onExit);
          resolve();
        };
        const onExit = () => {
          // Give stdio a brief beat to emit "close", then resolve anyway so we never hang
          const postExitTimer = setTimeout(finish, 150);
          postExitTimer.unref?.();
        };
        const timer = setTimeout(finish, closeWaitMs);
        timer.unref?.();
        child.once("close", finish);
        child.once("exit", onExit);
      });

  try {
    child.stdin?.destroy();
    child.stdout?.destroy();
    child.stderr?.destroy();
  } catch {
    // ignore stream destroy errors
  }

  if (!alreadyClosed) {
    if (typeof child.pid === "number" && child.pid > 0) {
      await killTree(child.pid, graceMs).catch(() => undefined);
    } else {
      try {
        child.kill();
      } catch {
        // ignore
      }
    }
  }

  await closePromise;
}

/**
 * Allocates an ephemeral free TCP port strictly on loopback (`127.0.0.1` or `::1`).
 */
export async function allocateLoopbackEphemeralPort(host = "127.0.0.1"): Promise<number> {
  const safeHost = assertLoopbackDriverHost(host);
  return new Promise<number>((resolvePort, rejectPort) => {
    const srv = createServer();
    srv.unref();
    srv.once("error", (err) => {
      rejectPort(
        new MobileCuaError(
          "DRIVER_UNAVAILABLE",
          `Failed to allocate loopback port on ${safeHost}: ${err.message}`,
        ),
      );
    });
    srv.listen(0, safeHost, () => {
      const addr = srv.address();
      const port = addr && typeof addr !== "string" ? addr.port : 0;
      srv.close(() => {
        if (port > 0) {
          resolvePort(port);
        } else {
          rejectPort(
            new MobileCuaError("DRIVER_UNAVAILABLE", "Allocated invalid loopback ephemeral port"),
          );
        }
      });
    });
  });
}

/**
 * Abortable delay helper for mobile drivers.
 */
export function delayAbortable(ms: number, signal?: AbortSignal): Promise<void> {
  if (ms <= 0) return Promise.resolve();
  if (signal?.aborted) {
    return Promise.reject(new MobileCuaError("DRIVER_UNAVAILABLE", "Mobile driver operation aborted"));
  }
  return new Promise<void>((resolveDelay, rejectDelay) => {
    const onAbort = () => {
      clearTimeout(timer);
      rejectDelay(new MobileCuaError("DRIVER_UNAVAILABLE", "Mobile driver operation aborted"));
    };
    const timer = setTimeout(() => {
      signal?.removeEventListener("abort", onAbort);
      resolveDelay();
    }, ms);
    timer.unref?.();
    signal?.addEventListener("abort", onAbort, { once: true });
  });
}
