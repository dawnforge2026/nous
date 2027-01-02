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

  assert(
    Array.isArray(ciDoc.on?.schedule) &&
      ciDoc.on.schedule.some((entry) => entry && entry.cron === "0 20 * * *"),
    "ci.yml must schedule daily Nightly 3-OS verification at cron '0 20 * * *'",
  );
  assert(
    ciRaw.includes("Scheduled Nightly run: enforcing full 3-OS + Rust verification."),
    "ci.yml schedule event must enforce full 3-OS + Rust verification",
  );
  assert(
    !ciRaw.includes("plan_run_macos_swift"),
    "ci.yml must NOT auto-enable verify-macos-swift on routine PRs from plan_run_macos_swift",
  );
  assert(ciRaw.includes("run-cross-os-ci"), "ci.yml must support PR label opt-in 'run-cross-os-ci'");
  assert(
    ciRaw.includes("Non-PR event (${EVENT_NAME}): enforcing full 3-shard Ubuntu CI safety net."),
    "ci.yml non-PR events must enforce full 3-shard Ubuntu CI safety net",
  );
  assert(
    ciRaw.includes("node scripts/verify-affected.mjs"),
    "ci.yml changes job must compute affected shards via scripts/verify-affected.mjs",
  );

  // Build shard job (`build-ubuntu`)
  const buildJob = ciDoc.jobs?.["build-ubuntu"];
  assert(buildJob, "ci.yml must define build-ubuntu job");
  assert(typeof buildJob["timeout-minutes"] === "number" && buildJob["timeout-minutes"] > 0, "build-ubuntu must set timeout-minutes");
  const buildSteps = buildJob.steps ?? [];
  assert(
    buildSteps.some((s) => typeof s.run === "string" && s.run.includes("ubuntu-dist.tar.gz")),
    "build-ubuntu must archive ubuntu-dist.tar.gz",
  );

  // 3 Ubuntu verification shards with bounded concurrency & per-shard typecheck
  for (const jobId of ["verify-ubuntu-packages", "verify-ubuntu-apps", "verify-ubuntu-node-agent"]) {
    const job = ciDoc.jobs?.[jobId];
    assert(job, `ci.yml must define '${jobId}' job`);
    assert(typeof job["timeout-minutes"] === "number" && job["timeout-minutes"] > 0, `ci.yml '${jobId}' must set timeout-minutes`);
    const steps = job.steps ?? [];
    const testStep = steps.find(
      (s) =>
        typeof s.run === "string" &&
        s.run.includes("pnpm -r ") &&
        s.run.includes("--if-present test --maxWorkers=2"),
    );
    assert(testStep, `ci.yml job '${jobId}' must have a bounded shard test step (--maxWorkers=2)`);
    const typecheckStep = steps.find(
      (s) =>
        typeof s.run === "string" &&
        s.run.includes("pnpm -r ") &&
        s.run.includes("--if-present typecheck"),
    );
    assert(typecheckStep, `ci.yml job '${jobId}' must run per-shard typecheck`);
  }
  assert(
    (ciDoc.jobs?.["verify-ubuntu-apps"]?.steps ?? []).some(
      (s) => typeof s.run === "string" && s.run.includes("node scripts/check-web-bundle-budget.mjs"),
    ),
    "ci.yml verify-ubuntu-apps must run scripts/check-web-bundle-budget.mjs",
  );

  // Fast dedicated macOS Swift lane (`verify-macos-swift`)
  const macosSwiftJob = ciDoc.jobs?.["verify-macos-swift"];
  assert(macosSwiftJob, "ci.yml must define verify-macos-swift job");
  assertEqual(macosSwiftJob["runs-on"], "macos-15", "verify-macos-swift must run on macos-15");
  assert(
    typeof macosSwiftJob["timeout-minutes"] === "number" && macosSwiftJob["timeout-minutes"] > 0,
    "verify-macos-swift must set timeout-minutes",
  );
  const macosSwiftSteps = macosSwiftJob.steps ?? [];
  assert(
    macosSwiftSteps.some((s) => typeof s.run === "string" && s.run.includes("swift test --package-path native/nous-cua-macos")),
    "verify-macos-swift must run swift test for native/nous-cua-macos",
  );
  assert(
    macosSwiftSteps.some((s) => typeof s.run === "string" && s.run.includes("swift test --package-path apps/ios/Packages/NousCore")),
    "verify-macos-swift must run swift test for apps/ios/Packages/NousCore",
  );

  for (const jobId of ["verify-macos", "verify-windows"]) {
    const job = ciDoc.jobs?.[jobId];
    assert(job, `ci.yml must define '${jobId}' job`);
    assert(typeof job["timeout-minutes"] === "number" && job["timeout-minutes"] > 0, `ci.yml '${jobId}' must set timeout-minutes`);
    const steps = job.steps ?? [];
    const testStep = steps.find(
      (s) => typeof s.run === "string" && s.run.includes("scripts/run-workspace-tests-collect-all.mjs"),
    );
    assert(testStep, `ci.yml job '${jobId}' must invoke scripts/run-workspace-tests-collect-all.mjs`);
    assert(
      /\bnode\s+scripts\/run-workspace-tests-collect-all\.mjs\b/.test(testStep.run) &&
        /--max-workers(?:=|\s+)2\b/.test(testStep.run),
      `ci.yml job '${jobId}' must run collect-all runner with bounded vitest workers (--max-workers 2)`,
    );
    const hasTypecheck = steps.some((s) => typeof s.run === "string" && s.run.includes("pnpm typecheck"));
    assert(!hasTypecheck, `ci.yml ${jobId} must not run redundant pnpm typecheck`);
  }

  // Verify scripts/run-workspace-tests-collect-all.mjs bounds workspace concurrency to 1 and forwards --maxWorkers
  const collectAllRunnerPath = join(REPO_ROOT, "scripts", "run-workspace-tests-collect-all.mjs");
  assert(existsSync(collectAllRunnerPath), "scripts/run-workspace-tests-collect-all.mjs must exist");
  const collectAllRunnerRaw = readFileSync(collectAllRunnerPath, "utf8");
  assert(
    collectAllRunnerRaw.includes("--maxWorkers=${opts.maxWorkers}"),
    "scripts/run-workspace-tests-collect-all.mjs must forward bounded --maxWorkers to pnpm test",
  );
  const { parseCliArgs: parseCollectAllArgs, runWorkspaceTestsCollectAll } = await import(
    pathToFileURL(collectAllRunnerPath).href
  );
  assertEqual(
    parseCollectAllArgs(["--max-workers", "2"]).maxWorkers,
    2,
    "collect-all runner must parse --max-workers 2",
  );
  let activeWorkspaces = 0;
  let peakWorkspaceConcurrency = 0;
  const seenMaxWorkers = [];
  const collectAllCheck = await runWorkspaceTestsCollectAll({
    workspaces: [
      { name: "@nous/check-a", dir: "packages/check-a" },
      { name: "@nous/check-b", dir: "packages/check-b" },
    ],
    cwd: REPO_ROOT,
    maxWorkers: 2,
    quiet: true,
    runOne: async (_ws, runOpts) => {
      activeWorkspaces += 1;
      peakWorkspaceConcurrency = Math.max(peakWorkspaceConcurrency, activeWorkspaces);
      seenMaxWorkers.push(runOpts.maxWorkers);
      await new Promise((resolveTick) => setImmediate(resolveTick));
      activeWorkspaces -= 1;
      return { exitCode: 0, signal: null, durationMs: 1, output: "" };
    },
  });
  assert(collectAllCheck.ok, "collect-all runner sequential concurrency check must succeed");
  assertEqual(peakWorkspaceConcurrency, 1, "collect-all runner must bound workspace concurrency to 1");
  assertEqual(seenMaxWorkers.join(","), "2,2", "collect-all runner must forward maxWorkers=2 to every workspace");

  // ci-gate validation
  const ciGateJob = ciDoc.jobs?.["ci-gate"];
  assert(ciGateJob, "ci.yml must define ci-gate job");
  assertEqual(ciGateJob.if, "always()", "ci-gate must run with if: always()");
  assert(
    typeof ciGateJob["timeout-minutes"] === "number" && ciGateJob["timeout-minutes"] > 0,
    "ci-gate must set timeout-minutes",
  );
  for (const neededJob of [
    "changes",
    "build-ubuntu",
    "verify-ubuntu-packages",
    "verify-ubuntu-apps",
    "verify-ubuntu-node-agent",
    "verify-macos",
    "verify-macos-swift",
    "verify-windows",
  ]) {
    assert(
      Array.isArray(ciGateJob.needs) && ciGateJob.needs.includes(neededJob),
      `ci-gate must depend on '${neededJob}'`,
    );
  }
  const ciGateRun = ciGateJob.steps?.[0]?.run ?? "";
  assert(ciGateRun.includes("check_job()"), "ci-gate must define check_job helper");
  for (const checkedJob of [
    "build-ubuntu",
    "verify-ubuntu-packages",
    "verify-ubuntu-apps",
    "verify-ubuntu-node-agent",
    "verify-macos",
    "verify-macos-swift",
    "verify-windows",
  ]) {
    assert(
      ciGateRun.includes(`check_job "${checkedJob}"`),
      `ci-gate must validate '${checkedJob}' via check_job`,
    );
  }
  assert(
    ciGateRun.includes("Non-PR event (${EVENT_NAME}) must enforce full 3-shard Ubuntu CI."),
    "ci-gate must enforce full 3-shard Ubuntu CI on non-PR events",
  );
  assert(
    ciGateRun.includes("Scheduled Nightly CI must enforce full 3-OS verification"),
    "ci-gate must enforce full 3-OS verification on scheduled Nightly runs",
  );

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
  const planStep = (planJob.steps ?? []).find((s) => s.id === "plan" || typeof s.run === "string");
  const planRun = planStep?.run ?? "";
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

  // Runtime bundle & publish gating + timeouts
  const runtimeBundleJob = releaseDoc.jobs?.["build-runtime-bundle"];
  assert(runtimeBundleJob, "release.yml must define build-runtime-bundle job");
  assert(
    typeof runtimeBundleJob["timeout-minutes"] === "number" && runtimeBundleJob["timeout-minutes"] > 0,
    "build-runtime-bundle must set timeout-minutes",
  );
  assert(
    releaseRaw.includes("apps/desktop-tauri/package.json") && releaseRaw.includes("spikes/package.json"),
    "release.yml runtime tarball must include all workspace manifests (apps/desktop-tauri/package.json, spikes/package.json)",
  );

  const publishJob = releaseDoc.jobs?.["publish-release"];
  assert(publishJob, "release.yml must define publish-release job");
  assert(
    typeof publishJob["timeout-minutes"] === "number" && publishJob["timeout-minutes"] > 0,
    "publish-release must set timeout-minutes",
  );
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
  const tempPrefixes = ["nous-e2e-harness-", "nous-e2e-updater-"];
  const beforeTempEntries = snapshotNousTempEntries(tempPrefixes);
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
    assertNoLeakedNousTempEntries(beforeTempEntries, SUITE, tempPrefixes);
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
