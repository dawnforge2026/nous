#!/usr/bin/env node
/**
 * First-Class Black-Box CLI E2E Suite
 *
 * Verifies the real compiled `apps/cli/dist/index.js` directly AND via a symlink in an isolated
 * temp directory against a live ephemeral Hub process on a random free port (`0`).
 */
import { spawn } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, symlinkSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  assert,
  assertEqual,
  assertNoLeakedNousTempEntries,
  buildIsolatedEnv,
  CLI_DIST_ENTRY,
  rmDirWithRetry,
  runSubprocess,
  snapshotNousTempEntries,
  stopChildProcess,
} from "./helpers.mjs";

const SUITE = "e2e:cli";

function log(msg) {
  console.log(`[${SUITE}] ${msg}`);
}

function parseJsonStdout(res, label) {
  assertEqual(
    res.code,
    0,
    `${label} exited with code ${res.code}.\nSTDOUT:\n${res.stdout}\nSTDERR:\n${res.stderr}`,
  );
  const trimmed = res.stdout.trim();
  assert(trimmed.length > 0, `${label} produced empty stdout`);
  try {
    return JSON.parse(trimmed);
  } catch (err) {
    throw new Error(
      `${label} stdout is not valid JSON (${err instanceof Error ? err.message : String(err)}):\n${trimmed}`,
    );
  }
}

async function waitForHubStartup(child, timeoutMs = 15_000) {
  return new Promise((resolvePromise, rejectPromise) => {
    let buffer = "";
    let stderrBuf = "";
    let settled = false;

    const timer = setTimeout(() => {
      if (settled) return;
      settled = true;
      rejectPromise(
        new Error(
          `Ephemeral Hub failed to emit startup JSON within ${timeoutMs}ms.\nSTDOUT:\n${buffer}\nSTDERR:\n${stderrBuf}`,
        ),
      );
    }, timeoutMs);

    const onStdout = (chunk) => {
      buffer += chunk.toString("utf8");
      const lines = buffer.split(/\r?\n/);
      buffer = lines.pop() ?? "";
      for (const line of lines) {
        const trimmed = line.trim();
        if (!trimmed.startsWith("{")) continue;
        try {
          const parsed = JSON.parse(trimmed);
          if (parsed.status === "hub_started" && typeof parsed.port === "number" && parsed.port > 0) {
            if (!settled) {
              settled = true;
              clearTimeout(timer);
              cleanup();
              resolvePromise(parsed);
            }
            return;
          }
        } catch {
          // ignore non-JSON log lines
        }
      }
    };

    const onStderr = (chunk) => {
      stderrBuf += chunk.toString("utf8");
    };

    const onExit = (code, signal) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      cleanup();
      rejectPromise(
        new Error(
          `Ephemeral Hub exited prematurely (code=${code}, signal=${signal}).\nSTDOUT:\n${buffer}\nSTDERR:\n${stderrBuf}`,
        ),
      );
    };

    const cleanup = () => {
      child.stdout?.off("data", onStdout);
      child.stderr?.off("data", onStderr);
      child.off("exit", onExit);
      child.off("error", onExit);
    };

    child.stdout?.on("data", onStdout);
    child.stderr?.on("data", onStderr);
    child.once("exit", onExit);
    child.once("error", (err) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      cleanup();
      rejectPromise(err);
    });
  });
}

async function run() {
  if (!existsSync(CLI_DIST_ENTRY)) {
    throw new Error(
      `Compiled CLI entrypoint not found at ${CLI_DIST_ENTRY}. Run \`pnpm --filter @nous/cli... build\` first.`,
    );
  }

  const tempPrefix = "nous-e2e-cli-";
  const beforeTempEntries = snapshotNousTempEntries(tempPrefix);
  const workDir = mkdtempSync(join(tmpdir(), tempPrefix));
  const childTmpDir = join(workDir, "tmp");
  mkdirSync(childTmpDir, { recursive: true });
  const profilesDir = join(workDir, "profiles");
  const symlinkDir = join(workDir, "bin");
  const symlinkPath = join(symlinkDir, "nous-link.mjs");
  const testApiToken = "nous-e2e-cli-ephemeral-token-0123456789";

  let hubChild = null;

  try {
    const childEnv = buildIsolatedEnv({
      NOUS_PROFILES_DIR: profilesDir,
      TMPDIR: childTmpDir,
      TMP: childTmpDir,
      TEMP: childTmpDir,
    });

    // 1. Direct execution: --help & schema
    log("Testing direct CLI execution (--help, schema)...");
    const directHelp = await runSubprocess(process.execPath, [CLI_DIST_ENTRY, "--help"], {
      env: childEnv,
    });
    assertEqual(directHelp.code, 0, "Direct `nous --help` must exit 0");
    assert(
      directHelp.stdout.includes("Nous Multi-Machine Agent OS Control Plane CLI"),
      "Direct --help output must include CLI description",
    );

    const directSchemaRes = await runSubprocess(
      process.execPath,
      [CLI_DIST_ENTRY, "schema", "--json"],
      { env: childEnv },
    );
    const directSchema = parseJsonStdout(directSchemaRes, "direct schema --json");
    assert(typeof directSchema.version === "string" && directSchema.version.length > 0, "schema.version must be non-empty");
    assert(Array.isArray(directSchema.commands) && directSchema.commands.includes("nodes"), "schema.commands must include 'nodes'");
    assert(Array.isArray(directSchema.rpcMethods) && directSchema.rpcMethods.length > 0, "schema.rpcMethods must be non-empty");

    // 2. Symlink execution: verifies isDirectCliExecution / realpathSync cross-platform
    let activeCliEntry = CLI_DIST_ENTRY;
    let symlinkVerified = false;
    try {
      const { mkdirSync } = await import("node:fs");
      mkdirSync(symlinkDir, { recursive: true });
      symlinkSync(CLI_DIST_ENTRY, symlinkPath, "file");
      symlinkVerified = true;
    } catch (err) {
      const code = err && typeof err === "object" ? err.code : undefined;
      if (process.platform === "win32" && (code === "EPERM" || code === "EACCES")) {
        log("Windows symlink privilege unavailable (EPERM); gracefully falling back to direct entrypoint.");
      } else {
        throw err;
      }
    }

    if (symlinkVerified) {
      log(`Testing symlink CLI execution (${symlinkPath})...`);
      const symlinkHelp = await runSubprocess(process.execPath, [symlinkPath, "--help"], {
        env: childEnv,
      });
      assertEqual(symlinkHelp.code, 0, "Symlink `nous --help` must exit 0");
      assert(
        symlinkHelp.stdout.includes("Nous Multi-Machine Agent OS Control Plane CLI"),
        "Symlink --help output must match CLI description (realpathSync check)",
      );

      const symlinkSchemaRes = await runSubprocess(
        process.execPath,
        [symlinkPath, "schema", "--json"],
        { env: childEnv },
      );
      const symlinkSchema = parseJsonStdout(symlinkSchemaRes, "symlink schema --json");
      assertEqual(symlinkSchema.version, directSchema.version, "Symlink schema version must match direct version");
      activeCliEntry = symlinkPath;
    }

    // 3. Initialize isolated work & home profiles and run `profile validate --json`
    log("Testing `profile init` and `profile validate --json` in isolated NOUS_PROFILES_DIR...");
    const initWork = parseJsonStdout(
      await runSubprocess(
        process.execPath,
        [
          activeCliEntry,
          "profile",
          "init",
          "--profile",
          "work",
          "--profiles-root",
          profilesDir,
          "--host",
          "127.0.0.1",
          "--port",
          "18787",
          "--json",
        ],
        { env: childEnv },
      ),
      "profile init work",
    );
    assertEqual(initWork.profile?.profile, "work", "Initialized work profile name");

    const initHome = parseJsonStdout(
      await runSubprocess(
        process.execPath,
        [
          activeCliEntry,
          "profile",
          "init",
          "--profile",
          "home",
          "--profiles-root",
          profilesDir,
          "--host",
          "127.0.0.1",
          "--port",
          "18788",
          "--json",
        ],
        { env: childEnv },
      ),
      "profile init home",
    );
    assertEqual(initHome.profile?.profile, "home", "Initialized home profile name");

    const validateRes = parseJsonStdout(
      await runSubprocess(
        process.execPath,
        [
          activeCliEntry,
          "profile",
          "validate",
          "--profiles",
          "work,home",
          "--profiles-root",
          profilesDir,
          "--json",
        ],
        { env: childEnv },
      ),
      "profile validate --json",
    );
    assertEqual(validateRes.isolated, true, "work and home profiles must validate as physically isolated");
    assert(Array.isArray(validateRes.profiles) && validateRes.profiles.length === 2, "validate report must list 2 profiles");

    // 4. Boot live ephemeral Hub on random free port (0) as a real child process
    log("Spawning live ephemeral Hub on port 0...");
    hubChild = spawn(
      process.execPath,
      [
        CLI_DIST_ENTRY,
        "--token",
        testApiToken,
        "hub",
        "start",
        "--profile",
        "work",
        "--profiles-root",
        profilesDir,
        "--host",
        "127.0.0.1",
        "--port",
        "0",
      ],
      {
        env: childEnv,
        stdio: ["ignore", "pipe", "pipe"],
        windowsHide: true,
      },
    );

    const startupInfo = await waitForHubStartup(hubChild);
    const hubUrl = `http://127.0.0.1:${startupInfo.port}`;
    log(`Ephemeral Hub ready at ${hubUrl} (pid=${hubChild.pid})`);

    // 5. Run real CLI --json subcommands against the live ephemeral Hub
    log("Verifying `nodes list --json`...");
    const nodesRes = parseJsonStdout(
      await runSubprocess(
        process.execPath,
        [
          activeCliEntry,
          "--hub",
          hubUrl,
          "--token",
          testApiToken,
          "--json",
          "nodes",
          "list",
        ],
        { env: childEnv },
      ),
      "nodes list --json",
    );
    assert(Array.isArray(nodesRes.nodes), "`nodes list --json` must return { nodes: [] }");

    log("Verifying `bots list --json`...");
    const botsRes = parseJsonStdout(
      await runSubprocess(
        process.execPath,
        [
          activeCliEntry,
          "--hub",
          hubUrl,
          "--token",
          testApiToken,
          "--json",
          "bots",
          "list",
        ],
        { env: childEnv },
      ),
      "bots list --json",
    );
    assert(Array.isArray(botsRes.bots), "`bots list --json` must return { bots: [] }");

    log("Verifying `lifecycle status --json`...");
    const lifecycleRes = parseJsonStdout(
      await runSubprocess(
        process.execPath,
        [
          activeCliEntry,
          "--hub",
          hubUrl,
          "--token",
          testApiToken,
          "--json",
          "lifecycle",
          "status",
          "--profile",
          "work",
          "--profiles-root",
          profilesDir,
        ],
        { env: childEnv },
      ),
      "lifecycle status --json",
    );
    assertEqual(lifecycleRes.ok, true, "`lifecycle status --json` must return { ok: true }");
    assert(
      Array.isArray(lifecycleRes.operations),
      "`lifecycle status --json` must include operations array",
    );

    log(
      `PASS: All CLI E2E checks succeeded (symlinkVerified=${symlinkVerified}, hubPort=${startupInfo.port}).`,
    );
  } finally {
    if (hubChild) {
      await stopChildProcess(hubChild);
    }
    rmDirWithRetry(workDir);
    assertNoLeakedNousTempEntries(beforeTempEntries, SUITE, tempPrefix);
  }
}

run().catch((err) => {
  console.error(`[${SUITE}] FAIL:`, err instanceof Error ? err.stack || err.message : String(err));
  process.exit(1);
});
