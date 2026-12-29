#!/usr/bin/env node
/**
 * Automated Verification Suite for:
 * 1. Reusable Black-Box E2E Test Harness (`e2e/lib/test-harness.mjs`) full lifecycle:
 *    startEphemeralHub -> apiFetch -> seedBot -> seedSession -> seedEvents
 *    -> launchE2eBrowser -> assertViewportLayout -> stop (0 orphan processes, 0 temp leaks)
 * 2. GitHub Actions YAML syntax & structural assertions for `.github/workflows/ci.yml`
 *    and `.github/workflows/release.yml`, plus `scripts/generate-updater-manifest.mjs` compatibility.
 */
import { existsSync, mkdirSync, mkdtempSync, readFileSync, statSync, writeFileSync } from "node:fs";
import { createRequire } from "node:module";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { pathToFileURL } from "node:url";
import {
  assert,
  assertEqual,
  assertNoLeakedNousTempEntries,
  REPO_ROOT,
  rmDirWithRetry,
  snapshotNousTempEntries,
} from "./helpers.mjs";
import {
  assertViewportLayout,
  launchE2eBrowser,
  startEphemeralHub,
} from "./lib/test-harness.mjs";

const SUITE = "e2e:harness";

function log(msg) {
  console.log(`[${SUITE}] ${msg}`);
}

function loadYamlParser() {
  const requireFromKnowledge = createRequire(join(REPO_ROOT, "packages", "knowledge", "package.json"));
  return requireFromKnowledge("yaml");
}

function sanitizeArtifactTagLikeWorkflow(rawTag) {
  const cleaned = String(rawTag ?? "")
    .replace(/[/\\]+/g, "-")
    .replace(/[^A-Za-z0-9._-]+/g, "-")
    .replace(/^-+/, "")
    .replace(/-+$/, "");
  return cleaned || "snapshot";
}

async function verifyWorkflowsYamlAndStructure() {
  log("Validating .github/workflows/ci.yml and release.yml syntax & structure...");
  const yaml = loadYamlParser();
  const ciPath = join(REPO_ROOT, ".github", "workflows", "ci.yml");
  const releasePath = join(REPO_ROOT, ".github", "workflows", "release.yml");
  const ciRaw = readFileSync(ciPath, "utf8");
  const releaseRaw = readFileSync(releasePath, "utf8");

  const ciDoc = yaml.parse(ciRaw);
  const releaseDoc = yaml.parse(releaseRaw);

  assert(ciDoc && typeof ciDoc === "object", "ci.yml must parse to a YAML object");
  assert(releaseDoc && typeof releaseDoc === "object", "release.yml must parse to a YAML object");

  // --- ci.yml structural checks ---
  const ciDispatchInputs = ciDoc.on?.workflow_dispatch?.inputs ?? {};
  for (const key of ["run_macos", "run_windows", "run_rust"]) {
    assert(ciDispatchInputs[key], `ci.yml workflow_dispatch must define input '${key}'`);
    assertEqual(ciDispatchInputs[key].default, false, `ci.yml input '${key}' must default to false`);
    assertEqual(ciDispatchInputs[key].type, "boolean", `ci.yml input '${key}' must be boolean`);
  }

  assert(ciRaw.includes("run-cross-os-ci"), "ci.yml must support PR label opt-in 'run-cross-os-ci'");
  assert(
    ciRaw.includes("Non-PR event (${EVENT_NAME}): running fast Linux-only CI gate by default."),
    "ci.yml push to main must default to fast Linux-only gate",
  );

  // Bounded concurrency across Ubuntu shards and cross-OS verify jobs, with pnpm typecheck once on Linux
  for (const jobId of ["verify-ubuntu-packages", "verify-ubuntu-apps"]) {
    const steps = ciDoc.jobs?.[jobId]?.steps ?? [];
    const testStep = steps.find(
      (s) =>
        typeof s.run === "string" &&
        s.run.includes("pnpm -r ") &&
        s.run.includes("--workspace-concurrency=2 --if-present test --maxWorkers=2"),
    );
    assert(testStep, `ci.yml job '${jobId}' must have a bounded 2-way shard test step`);
    const hasTypecheck = steps.some((s) => typeof s.run === "string" && s.run.includes("pnpm typecheck"));
    if (jobId === "verify-ubuntu-packages") {
      assert(hasTypecheck, "ci.yml verify-ubuntu-packages must run pnpm typecheck");
    } else {
      assert(!hasTypecheck, `ci.yml ${jobId} must not run redundant pnpm typecheck`);
    }
  }

  for (const jobId of ["verify-macos", "verify-windows"]) {
    const steps = ciDoc.jobs?.[jobId]?.steps ?? [];
    const testStep = steps.find((s) => typeof s.run === "string" && s.run.includes("test"));
    assert(testStep, `ci.yml job '${jobId}' must have a test step`);
    assert(
      testStep.run.includes("pnpm -r --workspace-concurrency=1 --if-present test --maxWorkers=2"),
      `ci.yml job '${jobId}' must bound workspace concurrency & vitest workers`,
    );
    const hasTypecheck = steps.some((s) => typeof s.run === "string" && s.run.includes("pnpm typecheck"));
    assert(!hasTypecheck, `ci.yml ${jobId} must not run redundant pnpm typecheck`);
  }

  // ci-gate validation
  const ciGateJob = ciDoc.jobs?.["ci-gate"];
  assert(ciGateJob, "ci.yml must define ci-gate job");
  assertEqual(ciGateJob.if, "always()", "ci-gate must run with if: always()");
  assert(
    Array.isArray(ciGateJob.needs) &&
      ciGateJob.needs.includes("verify-ubuntu-packages") &&
      ciGateJob.needs.includes("verify-ubuntu-apps"),
    "ci-gate must depend on both verify-ubuntu-packages and verify-ubuntu-apps",
  );
  const ciGateRun = ciGateJob.steps?.[0]?.run ?? "";
  assert(ciGateRun.includes('MACOS_RESULT}" != "skipped"'), "ci-gate must allow skipped verify-macos when not requested");
  assert(ciGateRun.includes('WINDOWS_RESULT}" != "skipped"'), "ci-gate must allow skipped verify-windows when not requested");
  assert(ciGateRun.includes('RUN_MACOS}" = "true"'), "ci-gate must require verify-macos success when requested");
  assert(ciGateRun.includes('RUN_WINDOWS}" = "true"'), "ci-gate must require verify-windows success when requested");

  // --- release.yml structural checks ---
  assert(!releaseRaw.includes("macos-15-intel"), "release.yml must NOT reference retired/slow macos-15-intel runner");

  const releaseTargetsInput = releaseDoc.on?.workflow_dispatch?.inputs?.targets;
  assert(releaseTargetsInput, "release.yml workflow_dispatch must define 'targets' input");
  assertEqual(releaseTargetsInput.default, "all", "release.yml targets input must default to 'all'");
  for (const opt of ["all", "desktop-macos", "desktop-windows", "desktop-linux", "runtime", "cua-helpers"]) {
    assert(
      Array.isArray(releaseTargetsInput.options) && releaseTargetsInput.options.includes(opt),
      `release.yml targets options must include '${opt}'`,
    );
  }

  // Plan job & single macOS arm64+x64 cross-compile entry
  const planJob = releaseDoc.jobs?.plan;
  assert(planJob, "release.yml must define a 'plan' job for target resolution");
  const planRun = planJob.steps?.[0]?.run ?? "";
  assert(
    planRun.includes('aarch64-apple-darwin x86_64-apple-darwin') && planRun.includes('"os":"macos-15"'),
    "release.yml must cross-compile both arm64 and x64 macOS targets on a single macos-15 runner",
  );
  assert(
    releaseRaw.includes('Nous_${MAC_LABEL}.app.tar.gz') &&
      releaseRaw.includes('MAC_LABEL="macos-arm64"') &&
      releaseRaw.includes('MAC_LABEL="macos-x64"'),
    "release.yml must emit Nous_macos-arm64.app.tar.gz and Nous_macos-x64.app.tar.gz",
  );

  // Deduplicated @nous/web build via RUNNER_TEMP JSON config & Windows CARGO_INCREMENTAL=0
  const desktopSteps = releaseDoc.jobs?.["build-desktop"]?.steps ?? [];
  const unixBuildStep = desktopSteps.find((s) => s.name === "Build Tauri v2 desktop installers (Unix)");
  const winBuildStep = desktopSteps.find((s) => s.name === "Build Tauri v2 desktop installers (Windows)");
  assert(unixBuildStep?.run?.includes("beforeBuildCommand"), "Unix Tauri build must disable duplicate beforeBuildCommand");
  assert(unixBuildStep?.run?.includes("RUNNER_TEMP"), "Unix Tauri build must write config to RUNNER_TEMP");
  assert(winBuildStep?.run?.includes("beforeBuildCommand"), "Windows Tauri build must disable duplicate beforeBuildCommand");
  assert(winBuildStep?.run?.includes("RUNNER_TEMP"), "Windows Tauri build must write config to RUNNER_TEMP");
  assertEqual(winBuildStep?.env?.CARGO_INCREMENTAL, "0", "Windows Tauri build must set CARGO_INCREMENTAL=0");

  // Publish gating
  const publishJob = releaseDoc.jobs?.["publish-release"];
  assert(publishJob, "release.yml must define publish-release job");
  assertEqual(
    publishJob.if,
    "needs.plan.outputs.run_publish == 'true'",
    "publish-release must only run when targets == 'all' or tag push",
  );

  // Slash-containing branch sanitization checks
  assert(releaseRaw.includes("artifact_tag"), "release.yml must propagate sanitized artifact_tag");
  assertEqual(sanitizeArtifactTagLikeWorkflow("feat/foo-bar"), "feat-foo-bar", "Slash branch sanitization");
  assertEqual(sanitizeArtifactTagLikeWorkflow("perf/a/b"), "perf-a-b", "Multi-slash branch sanitization");
  assertEqual(sanitizeArtifactTagLikeWorkflow("v0.9.1"), "v0.9.1", "Semver tag preserved intact");

  // Compatibility with scripts/generate-updater-manifest.mjs --require-all
  const { buildUpdaterManifest } = await import(
    pathToFileURL(join(REPO_ROOT, "scripts", "generate-updater-manifest.mjs")).href
  );
  const manifestTmp = mkdtempSync(join(tmpdir(), "nous-e2e-updater-"));
  try {
    const artifacts = [
      ["Nous_macos-arm64.app.tar.gz", "sig-arm64"],
      ["Nous_macos-x64.app.tar.gz", "sig-x64"],
      ["Nous_0.9.0_x64-setup.exe", "sig-win"],
      ["Nous_0.9.0_amd64.AppImage", "sig-linux"],
    ];
    for (const [name, sig] of artifacts) {
      writeFileSync(join(manifestTmp, name), "dummy", "utf8");
      writeFileSync(join(manifestTmp, `${name}.sig`), `${sig}\n`, "utf8");
    }
    const manifest = buildUpdaterManifest({
      dir: manifestTmp,
      tag: "v0.9.0",
      repo: "dawnforge2026/nous",
      requireAll: true,
    });
    assertEqual(
      Object.keys(manifest.platforms).sort().join(","),
      "darwin-aarch64,darwin-x86_64,linux-x86_64,windows-x86_64",
      "generate-updater-manifest.mjs must resolve all 4 platforms from macos-15 cross-compile outputs",
    );
  } finally {
    rmDirWithRetry(manifestTmp);
  }

  log("Workflow YAML syntax, structural invariants, and updater manifest compatibility OK.");
}

async function verifyHarnessFullLifecycle() {
  log("Running reusable E2E test harness full lifecycle...");
  const beforeTempEntries = snapshotNousTempEntries();
  const screenshotDir = mkdtempSync(join(tmpdir(), "nous-e2e-harness-shots-"));

  let hub = null;
  let browserHandle = null;

  try {
    // Inject a decoy ambient NOUS_API_TOKEN to confirm startEphemeralHub strips it cleanly
    const prevAmbientToken = process.env.NOUS_API_TOKEN;
    process.env.NOUS_API_TOKEN = "ambient-decoy-token-must-never-be-inherited";
    try {
      hub = await startEphemeralHub();
    } finally {
      if (prevAmbientToken === undefined) {
        delete process.env.NOUS_API_TOKEN;
      } else {
        process.env.NOUS_API_TOKEN = prevAmbientToken;
      }
    }

    assert(hub.hubUrl.startsWith("http://127.0.0.1:"), `Unexpected hubUrl: ${hub.hubUrl}`);
    assert(hub.altOriginUrl.startsWith("http://localhost:"), `Unexpected altOriginUrl: ${hub.altOriginUrl}`);
    assert(existsSync(hub.profileDir), "profileDir must exist while Hub is running");
    assert(hub.token !== "ambient-decoy-token-must-never-be-inherited", "Harness must not inherit ambient NOUS_API_TOKEN");

    // Verify /health returns 200 and auth enforcement rejects unauthenticated /api/v1/bootstrap
    const healthRes = await fetch(`${hub.hubUrl}/health`);
    assertEqual(healthRes.status, 200, "GET /health must return 200");
    const unauthRes = await hub.apiFetch("/api/v1/bootstrap", { auth: false });
    assertEqual(unauthRes.status, 401, "Unauthenticated /api/v1/bootstrap must return 401");

    const decoyRes = await fetch(`${hub.hubUrl}/api/v1/bootstrap`, {
      headers: { authorization: "Bearer ambient-decoy-token-must-never-be-inherited" },
    });
    assertEqual(decoyRes.status, 401, "Ambient decoy token must be rejected by isolated Hub");

    // Verify authenticated apiFetch
    const bootstrapRes = await hub.apiFetch("/api/v1/bootstrap");
    assertEqual(bootstrapRes.status, 200, "Authenticated apiFetch(/api/v1/bootstrap) must return 200");
    const bootstrapData = await bootstrapRes.json();
    assert(Array.isArray(bootstrapData.bots), "bootstrap payload must include bots array");

    // Verify seedBot, seedSession, and seedEvents
    const bot = await hub.seedBot({ name: "Harness Verification Bot" });
    assert(typeof bot.id === "string" && bot.id.length > 0, "seedBot must return bot.id");

    const session = await hub.seedSession({
      botId: bot.id,
      title: "Harness Lifecycle & Viewport Layout Verification Session",
      branchName: "perf/ci-release-speedup-and-e2e-harness",
    });
    assert(typeof session.id === "string" && session.id.length > 0, "seedSession must return session.id");

    const seeded = hub.seedEvents(session.id, [
      { turnIndex: 1, kind: "user_msg", payload: { text: "Verify reusable E2E test harness prompt" } },
      {
        turnIndex: 1,
        kind: "assistant_final",
        payload: { finalText: "Harness verification response rendered cleanly." },
      },
    ]);
    assertEqual(seeded.length, 2, "seedEvents must insert 2 events");

    const eventsRes = await hub.apiFetch(`/api/v1/sessions/${encodeURIComponent(session.id)}/events`);
    assertEqual(eventsRes.status, 200, "GET session events must return 200");
    const eventsData = await eventsRes.json();
    assertEqual(eventsData.events.length, 2, "Seeded session must return 2 persisted events");
    assertEqual(eventsData.events[0].kind, "user_msg", "First seeded event kind");
    assertEqual(eventsData.events[1].kind, "assistant_final", "Second seeded event kind");

    // Launch real Chromium via launchE2eBrowser and verify SPA rendering + assertViewportLayout
    browserHandle = await launchE2eBrowser({ hubUrl: hub.hubUrl });
    const { page } = browserHandle;

    await page.goto(`${hub.altOriginUrl}/#/sessions/${encodeURIComponent(session.id)}`, {
      waitUntil: "domcontentloaded",
    });
    const tokenInput = page.locator("#connect-hub-token");
    await tokenInput.waitFor({ state: "visible", timeout: 15_000 });
    await tokenInput.fill(hub.token);
    await page.locator('form button[type="submit"]').click();

    await page.locator("header.nous-chat-topbar-container").waitFor({ state: "visible", timeout: 15_000 });
    await page.locator("#turn-prompt-input").waitFor({ state: "visible", timeout: 15_000 });
    await page.getByText("Harness verification response rendered cleanly.").waitFor({
      state: "visible",
      timeout: 15_000,
    });

    const layoutReports = await assertViewportLayout(page, {
      label: "harness-cockpit",
      checkHeader: true,
      nonZeroWidthSelectors: ["header.nous-chat-topbar-container", "#turn-prompt-input"],
      screenshotDir,
      screenshotPrefix: "harness-check",
    });
    assertEqual(layoutReports.length, 2, "Default assertViewportLayout must check 2 viewports (1280x800, 1440x900)");
    for (const report of layoutReports) {
      assert(report.screenshotPath && existsSync(report.screenshotPath), `Screenshot must exist at ${report.screenshotPath}`);
      assert(statSync(report.screenshotPath).size > 1_000, `Screenshot must be a non-empty PNG (${report.screenshotPath})`);
    }

    browserHandle.assertNoErrors("harness-cockpit");
    await browserHandle.close();
    browserHandle = null;

    // Verify clean teardown and idempotent stop()
    const savedProfileDir = hub.profileDir;
    const savedHubUrl = hub.hubUrl;
    await hub.stop();
    await hub.stop(); // idempotent second stop
    hub = null;

    assert(!existsSync(savedProfileDir), `profileDir must be deleted after stop(): ${savedProfileDir}`);

    let stillReachable = false;
    try {
      await fetch(`${savedHubUrl}/health`, { signal: AbortSignal.timeout(1_000) });
      stillReachable = true;
    } catch {
      stillReachable = false;
    }
    assert(!stillReachable, `Ephemeral Hub at ${savedHubUrl} must not respond after stop()`);

    log("Harness full lifecycle OK (Hub -> apiFetch -> seed -> Chromium -> layout -> clean stop).");
  } finally {
    if (browserHandle) {
      await browserHandle.close();
    }
    if (hub) {
      await hub.stop();
    }
    rmDirWithRetry(screenshotDir);
    assertNoLeakedNousTempEntries(beforeTempEntries, SUITE);
  }
}

async function run() {
  await verifyWorkflowsYamlAndStructure();
  await verifyHarnessFullLifecycle();
  log("PASS: All E2E harness and CI/Release workflow validations succeeded (0 temp leaks).");
}

run().catch((err) => {
  console.error(`[${SUITE}] FAIL:`, err instanceof Error ? err.stack || err.message : String(err));
  process.exit(1);
});
