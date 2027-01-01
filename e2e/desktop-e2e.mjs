#!/usr/bin/env node
/**
 * First-Class Desktop Shell E2E Script
 *
 * 1. Runs `cargo test --manifest-path apps/desktop-tauri/src-tauri/Cargo.toml`
 *    (attempting `--offline` first, falling back cleanly if offline crate cache is unavailable).
 * 2. Validates CSP security invariants across BOTH `tauri.conf.json` and `web_bundle.rs`
 *    (must match and contain `object-src 'self' blob:` and `nous-visual`).
 * 3. When `NOUS_E2E_DESKTOP_BIN` is provided, launches the real desktop binary in strict
 *    isolated test-instance mode (`NOUS_TEST_INSTANCE=1`, isolated `NOUS_TEST_DATA_DIR`,
 *    `NOUS_START_HIDDEN=1`, `NOUS_QUIT_ON_CLOSE=1`) against an ephemeral Hub, verifying
 *    clean startup, isolated storage usage, and clean shutdown with zero temp leaks.
 */
import { spawn } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, readFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { pathToFileURL } from "node:url";
import {
  assert,
  assertEqual,
  assertNoLeakedNousTempEntries,
  buildIsolatedEnv,
  HUB_DIST_ENTRY,
  rmDirWithRetry,
  runSubprocess,
  snapshotNousTempEntries,
  stopChildProcess,
  TAURI_CONF_PATH,
  TAURI_MANIFEST_PATH,
  TAURI_WEB_BUNDLE_RS_PATH,
} from "./helpers.mjs";

const SUITE = "e2e:desktop";

function log(msg) {
  console.log(`[${SUITE}] ${msg}`);
}

async function runCargoTests() {
  log("Running Rust unit test suite (`cargo test`)...");
  const offlineRes = await runSubprocess(
    "cargo",
    ["test", "--offline", "--manifest-path", TAURI_MANIFEST_PATH],
    {
      env: process.env,
      timeoutMs: 300_000,
    },
  );

  if (offlineRes.code === 0) {
    log("Rust `cargo test --offline` passed.");
    return;
  }

  const combined = `${offlineRes.stdout}\n${offlineRes.stderr}`;
  const isOfflineCacheMiss =
    /offline|no matching package|cannot access the network|can't find crate|failed to select a version/i.test(
      combined,
    );

  if (!isOfflineCacheMiss) {
    throw new Error(
      `cargo test --offline failed (code=${offlineRes.code}).\nSTDOUT:\n${offlineRes.stdout}\nSTDERR:\n${offlineRes.stderr}`,
    );
  }

  log("Offline Cargo cache incomplete; falling back cleanly to `cargo test`...");
  const onlineRes = await runSubprocess(
    "cargo",
    ["test", "--manifest-path", TAURI_MANIFEST_PATH],
    {
      env: process.env,
      timeoutMs: 300_000,
    },
  );
  if (onlineRes.code !== 0) {
    throw new Error(
      `cargo test failed (code=${onlineRes.code}).\nSTDOUT:\n${onlineRes.stdout}\nSTDERR:\n${onlineRes.stderr}`,
    );
  }
  log("Rust `cargo test` passed.");
}

function verifyDesktopCspInvariants() {
  log("Validating CSP invariants in tauri.conf.json and web_bundle.rs...");
  assert(existsSync(TAURI_CONF_PATH), `Missing ${TAURI_CONF_PATH}`);
  assert(existsSync(TAURI_WEB_BUNDLE_RS_PATH), `Missing ${TAURI_WEB_BUNDLE_RS_PATH}`);

  const conf = JSON.parse(readFileSync(TAURI_CONF_PATH, "utf8"));
  const confCsp = conf?.app?.security?.csp;
  assert(typeof confCsp === "string" && confCsp.length > 0, "tauri.conf.json must define app.security.csp");

  const webBundleRs = readFileSync(TAURI_WEB_BUNDLE_RS_PATH, "utf8");
  const match = webBundleRs.match(
    /pub\s+const\s+NOUS_APP_DEFAULT_CSP\s*:\s*&str\s*=\s*"([^"]+)"/,
  );
  assert(match && match[1], "web_bundle.rs must define `pub const NOUS_APP_DEFAULT_CSP: &str`");
  const rustCsp = match[1];

  assertEqual(
    confCsp,
    rustCsp,
    "tauri.conf.json app.security.csp must exactly match web_bundle.rs NOUS_APP_DEFAULT_CSP",
  );

  for (const [label, csp] of [
    ["tauri.conf.json", confCsp],
    ["web_bundle.rs", rustCsp],
  ]) {
    assert(
      csp.includes("object-src 'self' blob:"),
      `${label} CSP must include "object-src 'self' blob:" (got: ${csp})`,
    );
    assert(
      csp.includes("nous-visual"),
      `${label} CSP must include "nous-visual" (got: ${csp})`,
    );
  }

  log("CSP invariants verified across tauri.conf.json and web_bundle.rs.");
}

async function hasCommand(name) {
  const probe = process.platform === "win32" ? "where" : "which";
  const res = await runSubprocess(probe, [name], { env: process.env, timeoutMs: 5_000 }).catch(
    () => ({ code: 1 }),
  );
  return res.code === 0;
}

async function verifyDesktopBinaryTestInstance(desktopBin) {
  assert(existsSync(desktopBin), `NOUS_E2E_DESKTOP_BIN does not exist: ${desktopBin}`);
  assert(
    existsSync(HUB_DIST_ENTRY),
    `Compiled HubServer not found at ${HUB_DIST_ENTRY}. Build @nous/hub first.`,
  );

  const { HubServer } = await import(pathToFileURL(HUB_DIST_ENTRY).href);
  const workDir = mkdtempSync(join(tmpdir(), "nous-e2e-desktop-"));
  const testDataDir = join(workDir, "desktop-test-data");
  const isolatedProfilesDir = join(workDir, "profiles");
  mkdirSync(testDataDir, { recursive: true });
  mkdirSync(isolatedProfilesDir, { recursive: true });

  const apiToken = "nous-e2e-desktop-ephemeral-token-0123456789";
  const hub = new HubServer({
    host: "127.0.0.1",
    port: 0,
    dbPath: join(workDir, "hub.sqlite"),
    artifactDir: join(workDir, "artifacts"),
    knowledgeDir: join(workDir, "knowledge"),
    apiToken,
    allowAutoEnroll: true,
    requireNodeEnrollToken: false,
    outboxPollMs: 50,
    cronTickMs: 60_000,
    nodePingIntervalMs: 0,
    uiPingIntervalMs: 0,
    artifactPruneIntervalMs: 0,
    browserLeaseSweepIntervalMs: 0,
    lifecycleResumeDelayMs: 0,
  });

  let desktopChild = null;
  try {
    const info = await hub.start();
    const hubUrl = `http://127.0.0.1:${info.port}`;
    log(`Launching desktop binary in isolated test-instance mode against ${hubUrl}...`);

    const childEnv = buildIsolatedEnv({
      NOUS_TEST_INSTANCE: "1",
      NOUS_TEST_DATA_DIR: testDataDir,
      NOUS_START_HIDDEN: "1",
      NOUS_QUIT_ON_CLOSE: "1",
      NOUS_HUB_URL: hubUrl,
      NOUS_PROFILES_DIR: isolatedProfilesDir,
    });

    let launchCmd = desktopBin;
    let launchArgs = [];
    if (process.platform === "linux" && !process.env.DISPLAY && !process.env.WAYLAND_DISPLAY) {
      if (await hasCommand("xvfb-run")) {
        launchCmd = "xvfb-run";
        launchArgs = ["-a", desktopBin];
        log("No DISPLAY detected on Linux; wrapping desktop launch with `xvfb-run -a`.");
      }
    }

    const stdoutChunks = [];
    const stderrChunks = [];
    desktopChild = spawn(launchCmd, launchArgs, {
      env: childEnv,
      stdio: ["ignore", "pipe", "pipe"],
      windowsHide: true,
    });
    desktopChild.stdout?.on("data", (c) => stdoutChunks.push(c));
    desktopChild.stderr?.on("data", (c) => stderrChunks.push(c));

    // Wait up to 6s for isolated `<testDataDir>/web-bundles` to initialize while ensuring zero early crash
    const bootDeadline = Date.now() + 6_000;
    let earlyExit = null;
    desktopChild.once("exit", (code, signal) => {
      earlyExit = { code, signal };
    });

    while (Date.now() < bootDeadline) {
      if (earlyExit) {
        const out = Buffer.concat(stdoutChunks).toString("utf8");
        const err = Buffer.concat(stderrChunks).toString("utf8");
        throw new Error(
          `Desktop test instance exited prematurely during boot (code=${earlyExit.code}, signal=${earlyExit.signal}).\nSTDOUT:\n${out}\nSTDERR:\n${err}`,
        );
      }
      if (existsSync(join(testDataDir, "web-bundles"))) {
        break;
      }
      await new Promise((r) => setTimeout(r, 150));
    }

    // Allow a brief settle period to ensure steady running without panic
    await new Promise((r) => setTimeout(r, 1_000));
    if (earlyExit) {
      const out = Buffer.concat(stdoutChunks).toString("utf8");
      const err = Buffer.concat(stderrChunks).toString("utf8");
      throw new Error(
        `Desktop test instance crashed after startup (code=${earlyExit.code}, signal=${earlyExit.signal}).\nSTDOUT:\n${out}\nSTDERR:\n${err}`,
      );
    }

    assert(
      existsSync(join(testDataDir, "web-bundles")),
      `Isolated web-bundles directory was not initialized under NOUS_TEST_DATA_DIR (${testDataDir})`,
    );

    log("Desktop binary booted cleanly with isolated NOUS_TEST_DATA_DIR; terminating cleanly...");
    await stopChildProcess(desktopChild, 6_000);
    desktopChild = null;
    log("Desktop binary test-instance smoke check passed.");
  } finally {
    if (desktopChild) {
      await stopChildProcess(desktopChild, 5_000);
    }
    await hub.stop().catch(() => undefined);
    rmDirWithRetry(workDir);
  }
}

async function run() {
  const tempPrefix = "nous-e2e-desktop-";
  const beforeTempEntries = snapshotNousTempEntries(tempPrefix);
  try {
    await runCargoTests();
    verifyDesktopCspInvariants();

    const desktopBin = process.env.NOUS_E2E_DESKTOP_BIN?.trim();
    if (desktopBin) {
      await verifyDesktopBinaryTestInstance(desktopBin);
    } else {
      log("NOUS_E2E_DESKTOP_BIN not set; skipping live desktop binary launch smoke check.");
    }

    log("PASS: Desktop shell E2E suite succeeded.");
  } finally {
    assertNoLeakedNousTempEntries(beforeTempEntries, SUITE, tempPrefix);
  }
}

run().catch((err) => {
  console.error(`[${SUITE}] FAIL:`, err instanceof Error ? err.stack || err.message : String(err));
  process.exit(1);
});
