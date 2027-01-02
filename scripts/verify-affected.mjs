#!/usr/bin/env node
import { execFileSync, spawnSync } from "node:child_process";
import { existsSync, readdirSync, readFileSync, realpathSync } from "node:fs";
import { join, resolve } from "node:path";
import { fileURLToPath } from "node:url";

const WORKSPACE_ROOT_DIRS = ["packages", "apps"];

const FULL_FALLBACK_PATTERNS = [
  /^package\.json$/,
  /^pnpm-lock\.yaml$/,
  /^pnpm-workspace\.yaml$/,
  /^tsconfig(?:\.[^/]+)?\.json$/,
  /^vitest\.config\.[^/]+$/,
  /^binary-manifest\.json$/,
  /^\.github\/workflows\/ci\.yml$/,
];

const SCRIPT_TEST_TRIGGERS = [
  {
    pattern: /^scripts\/verify-affected(?:\.test)?\.mjs$/,
    testFile: "scripts/verify-affected.test.mjs",
    includeOnFull: true,
  },
  {
    pattern: /^scripts\/run-workspace-tests-collect-all(?:\.test)?\.mjs$/,
    testFile: "scripts/run-workspace-tests-collect-all.test.mjs",
    includeOnFull: true,
  },
  {
    pattern:
      /^(?:scripts\/cli-conformance(?:-[^/]+)?(?:\.test)?\.mjs|apps\/node-agent\/src\/acp-permission-policy\.ts|packages\/provider-acp\/src\/(?:acp-adapter|launchers)\.ts|apps\/hub\/src\/routes\/sessions\.ts)$/,
    testFile: "scripts/cli-conformance.test.mjs",
    includeOnFull: false,
  },
];

/**
 * Workspace dist artifacts dynamically imported by standalone script tests.
 * Expanded into `buildClosure` only (never into `affected` / `testOrder`) so
 * triggered script tests always have fresh compiled dist outputs available.
 */
const SCRIPT_TEST_BUILD_DEPS = {
  "scripts/cli-conformance.test.mjs": [
    "@nous/hub",
    "@nous/node-agent",
    "@nous/provider-acp",
    "@nous/node-runtimes",
    "@nous/protocol",
  ],
};

const EXTRA_PACKAGE_TRIGGERS = [
  {
    pattern: /^scripts\/check-web-bundle-budget\.mjs$/,
    packages: ["@nous/web"],
  },
  {
    pattern: /^scripts\/cli-conformance(?:-[^/]+)?(?:\.test)?\.mjs$/,
    packages: ["@nous/cli"],
  },
  {
    pattern: /^spikes(?:\/|$)/,
    packages: ["@nous/provider-acp", "@nous/node-agent", "@nous/node-runtimes"],
  },
];

/**
 * Implicit build-only dependencies required by runtime/Playwright test fixtures
 * that load sibling dist outputs without declaring a package.json workspace dep.
 * Expanded only in the upstream build closure so affected test scope stays minimal.
 */
const IMPLICIT_TEST_BUILD_DEPS = {
  "@nous/web": ["@nous/hub"],
  "@nous/hub": ["@nous/web"],
  "@nous/provider-acp": ["@nous/provider-pi-acp"],
  "@nous/node-runtimes": ["@nous/provider-pi-acp"],
  "@nous/node-agent": ["@nous/web", "@nous/provider-pi-acp"],
  "@nous/cli": ["@nous/provider-pi-acp"],
};

/**
 * Normalize a file path to POSIX forward slashes with no leading `./`.
 * @param {string} filePath
 * @returns {string}
 */
export function normalizePosixPath(filePath) {
  return filePath
    .trim()
    .replace(/\\/g, "/")
    .replace(/^\.\//, "")
    .replace(/\/+/g, "/");
}

/**
 * Discover all workspace packages under `packages/*` and `apps/*`.
 * @param {string} repoRoot
 */
export function discoverWorkspaces(repoRoot) {
  /** @type {Array<{ name: string; dir: string; absDir: string; rawDeps: string[]; scripts: { build: boolean; typecheck: boolean; test: boolean } }>} */
  const rawWorkspaces = [];

  for (const rootDir of WORKSPACE_ROOT_DIRS) {
    const absRoot = join(repoRoot, rootDir);
    if (!existsSync(absRoot)) continue;

    const entries = readdirSync(absRoot, { withFileTypes: true })
      .filter((entry) => entry.isDirectory())
      .map((entry) => entry.name)
      .sort((a, b) => a.localeCompare(b));

    for (const entryName of entries) {
      const absDir = join(absRoot, entryName);
      const pkgPath = join(absDir, "package.json");
      if (!existsSync(pkgPath)) continue;

      const pkg = JSON.parse(readFileSync(pkgPath, "utf8"));
      if (typeof pkg.name !== "string" || !pkg.name.trim()) continue;

      const rawDeps = [
        ...Object.keys(pkg.dependencies ?? {}),
        ...Object.keys(pkg.devDependencies ?? {}),
        ...Object.keys(pkg.peerDependencies ?? {}),
        ...Object.keys(pkg.optionalDependencies ?? {}),
      ];

      rawWorkspaces.push({
        name: pkg.name.trim(),
        dir: normalizePosixPath(`${rootDir}/${entryName}`),
        absDir,
        rawDeps,
        scripts: {
          build: typeof pkg.scripts?.build === "string" && pkg.scripts.build.trim().length > 0,
          typecheck:
            typeof pkg.scripts?.typecheck === "string" && pkg.scripts.typecheck.trim().length > 0,
          test: typeof pkg.scripts?.test === "string" && pkg.scripts.test.trim().length > 0,
        },
      });
    }
  }

  const workspaceNames = new Set(rawWorkspaces.map((w) => w.name));

  return rawWorkspaces
    .map((w) => ({
      name: w.name,
      dir: w.dir,
      absDir: w.absDir,
      scripts: w.scripts,
      internalDeps: Array.from(
        new Set(w.rawDeps.filter((dep) => dep !== w.name && workspaceNames.has(dep))),
      ).sort((a, b) => a.localeCompare(b)),
    }))
    .sort((a, b) => a.name.localeCompare(b.name));
}

/**
 * Build workspace dependency DAG and deterministic topological order
 * (upstream dependencies before downstream dependents).
 * @param {ReturnType<typeof discoverWorkspaces>} workspaces
 */
export function buildWorkspaceGraph(workspaces) {
  /** @type {Map<string, (typeof workspaces)[number]>} */
  const byName = new Map();
  /** @type {Map<string, Set<string>>} */
  const deps = new Map();
  /** @type {Map<string, Set<string>>} */
  const dependents = new Map();

  for (const ws of workspaces) {
    byName.set(ws.name, ws);
    deps.set(ws.name, new Set());
    dependents.set(ws.name, new Set());
  }

  for (const ws of workspaces) {
    for (const dep of ws.internalDeps) {
      if (!byName.has(dep) || dep === ws.name) continue;
      deps.get(ws.name).add(dep);
      dependents.get(dep).add(ws.name);
    }
  }

  // Deterministic Kahn's topological sort
  /** @type {Map<string, number>} */
  const inDegree = new Map();
  for (const ws of workspaces) {
    inDegree.set(ws.name, deps.get(ws.name).size);
  }

  const ready = Array.from(inDegree.entries())
    .filter(([, deg]) => deg === 0)
    .map(([name]) => name)
    .sort((a, b) => a.localeCompare(b));

  /** @type {string[]} */
  const topoOrder = [];
  while (ready.length > 0) {
    const current = ready.shift();
    topoOrder.push(current);
    const nextNames = Array.from(dependents.get(current)).sort((a, b) => a.localeCompare(b));
    for (const dependent of nextNames) {
      const nextDeg = inDegree.get(dependent) - 1;
      inDegree.set(dependent, nextDeg);
      if (nextDeg === 0) {
        ready.push(dependent);
        ready.sort((a, b) => a.localeCompare(b));
      }
    }
  }

  // Fallback for any cyclic edge (should never happen in a layered workspace)
  if (topoOrder.length < workspaces.length) {
    const placed = new Set(topoOrder);
    for (const ws of workspaces) {
      if (!placed.has(ws.name)) topoOrder.push(ws.name);
    }
  }

  /** @type {Map<string, number>} */
  const topoIndex = new Map(topoOrder.map((name, idx) => [name, idx]));

  return {
    byName,
    deps,
    dependents,
    topoOrder,
    topoIndex,
  };
}

/**
 * Determine whether a changed file path triggers a full workspace verification fallback.
 * @param {string} posixPath
 * @returns {boolean}
 */
export function isFullFallbackPath(posixPath) {
  return FULL_FALLBACK_PATTERNS.some((pattern) => pattern.test(posixPath));
}

/**
 * Classify a workspace into its Ubuntu CI test shard.
 * - `nodeAgent`: `@nous/node-agent` (`apps/node-agent`)
 * - `apps`: `@nous/hub` (`apps/hub`) and `@nous/web` (`apps/web`)
 * - `packages`: all `packages/*`, `@nous/cli`, `@nous/desktop-tauri`, and any other workspace
 * @param {{ name: string; dir: string }} ws
 * @returns {"packages" | "apps" | "nodeAgent"}
 */
export function classifyWorkspaceShard(ws) {
  if (ws.name === "@nous/node-agent" || ws.dir === "apps/node-agent") {
    return "nodeAgent";
  }
  if (
    ws.name === "@nous/hub" ||
    ws.dir === "apps/hub" ||
    ws.name === "@nous/web" ||
    ws.dir === "apps/web"
  ) {
    return "apps";
  }
  return "packages";
}

/**
 * Format package names into pnpm `--filter <pkg>` flags.
 * @param {string[]} packages
 * @returns {string}
 */
export function formatPnpmFilterString(packages) {
  return packages.map((pkg) => `--filter ${pkg}`).join(" ");
}

/**
 * Build deterministic CI shard assignments for Ubuntu CI jobs.
 * @param {{
 *   graph: ReturnType<typeof buildWorkspaceGraph>;
 *   workspaces: ReturnType<typeof discoverWorkspaces>;
 *   buildOrder: string[];
 *   typecheckOrder: string[];
 *   testOrder: string[];
 *   affected: string[];
 *   scriptTests: string[];
 *   fullFallback: boolean;
 *   touchedIos?: boolean;
 *   touchedMacosCua?: boolean;
 *   touchedCuaCore?: boolean;
 *   touchedLinuxCua?: boolean;
 *   touchedWinCua?: boolean;
 * }} params
 */
export function buildCiShards({
  graph,
  workspaces,
  buildOrder,
  typecheckOrder,
  testOrder,
  affected,
  scriptTests,
  fullFallback,
  touchedIos = false,
  touchedMacosCua = false,
  touchedCuaCore = false,
  touchedLinuxCua = false,
  touchedWinCua = false,
}) {
  const inShard = (name, shard) => {
    const ws = graph.byName.get(name);
    return ws ? classifyWorkspaceShard(ws) === shard : false;
  };

  const packagesTypecheckOrder = typecheckOrder.filter((name) => inShard(name, "packages"));
  const packagesTestOrder = testOrder.filter((name) => inShard(name, "packages"));

  const appsTypecheckOrder = typecheckOrder.filter((name) => inShard(name, "apps"));
  const appsTestOrder = testOrder.filter((name) => inShard(name, "apps"));

  const nodeAgentTypecheckOrder = typecheckOrder.filter((name) => inShard(name, "nodeAgent"));
  const nodeAgentTestOrder = testOrder.filter((name) => inShard(name, "nodeAgent"));

  const hasWebWorkspace = workspaces.some(
    (ws) => ws.name === "@nous/web" || ws.dir === "apps/web",
  );
  const webAffected = affected.some((name) => {
    const ws = graph.byName.get(name);
    return name === "@nous/web" || ws?.dir === "apps/web";
  });
  const runWebBundleBudget = hasWebWorkspace && (fullFallback || webAffected);
  // Routine PRs run incremental Linux shards only; verify-macos-swift is gated on Nightly schedule,
  // workflow_dispatch(run_macos=true), or PRs labeled `run-cross-os-ci`.
  const runMacosSwift = false;
  const runCuaCoreRust = Boolean(touchedCuaCore);
  const runLinuxCuaRust = Boolean(touchedLinuxCua || touchedCuaCore);
  const runWinCuaRust = Boolean(touchedWinCua || touchedCuaCore);

  return {
    runBuild: buildOrder.length > 0,
    buildOrder,
    buildFilters: formatPnpmFilterString(buildOrder),
    runMacosSwift,
    touchedIos: Boolean(touchedIos),
    touchedMacosCua: Boolean(touchedMacosCua),
    touchedCuaCore: Boolean(touchedCuaCore),
    runCuaCoreRust,
    runLinuxCuaRust,
    runWinCuaRust,
    packages: {
      run:
        packagesTypecheckOrder.length > 0 ||
        packagesTestOrder.length > 0 ||
        scriptTests.length > 0,
      typecheckOrder: packagesTypecheckOrder,
      testOrder: packagesTestOrder,
      typecheckFilters: formatPnpmFilterString(packagesTypecheckOrder),
      testFilters: formatPnpmFilterString(packagesTestOrder),
      scriptTests,
    },
    apps: {
      run: appsTypecheckOrder.length > 0 || appsTestOrder.length > 0 || runWebBundleBudget,
      typecheckOrder: appsTypecheckOrder,
      testOrder: appsTestOrder,
      typecheckFilters: formatPnpmFilterString(appsTypecheckOrder),
      testFilters: formatPnpmFilterString(appsTestOrder),
      runWebBundleBudget,
    },
    nodeAgent: {
      run: nodeAgentTypecheckOrder.length > 0 || nodeAgentTestOrder.length > 0,
      typecheckOrder: nodeAgentTypecheckOrder,
      testOrder: nodeAgentTestOrder,
      typecheckFilters: formatPnpmFilterString(nodeAgentTypecheckOrder),
      testFilters: formatPnpmFilterString(nodeAgentTestOrder),
    },
  };
}

/**
 * Compute affected packages, reverse dependency closure, upstream build closure,
 * CI shards, and skipped packages in deterministic topological order.
 * @param {{
 *   workspaces: ReturnType<typeof discoverWorkspaces>;
 *   changedFiles: string[];
 *   forceFull?: boolean;
 * }} params
 */
export function computeAffectedPlan({ workspaces, changedFiles, forceFull = false }) {
  const graph = buildWorkspaceGraph(workspaces);
  const normalizedFiles = Array.from(
    new Set(changedFiles.map(normalizePosixPath).filter((p) => p.length > 0)),
  ).sort((a, b) => a.localeCompare(b));

  const sortTopo = (names) =>
    Array.from(names).sort((a, b) => (graph.topoIndex.get(a) ?? 0) - (graph.topoIndex.get(b) ?? 0));

  const fullFallbackReasons = normalizedFiles.filter(isFullFallbackPath);
  const touchedIos = normalizedFiles.some(
    (file) => file === "apps/ios" || file.startsWith("apps/ios/"),
  );
  const touchedMacosCua = normalizedFiles.some(
    (file) => file === "native/nous-cua-macos" || file.startsWith("native/nous-cua-macos/"),
  );
  const touchedCuaCore = normalizedFiles.some(
    (file) => file === "native/nous-cua-core" || file.startsWith("native/nous-cua-core/"),
  );
  const touchedLinuxCua = normalizedFiles.some(
    (file) => file === "native/nous-cua-linux" || file.startsWith("native/nous-cua-linux/"),
  );
  const touchedWinCua = normalizedFiles.some(
    (file) => file === "native/nous-cua-win" || file.startsWith("native/nous-cua-win/"),
  );
  // Routine PRs run incremental Linux shards only; macOS Swift runs on Nightly / run-cross-os-ci / workflow_dispatch.
  const runMacosSwift = false;
  const runCuaCoreRust = touchedCuaCore;
  const runLinuxCuaRust = touchedLinuxCua || touchedCuaCore;
  const runWinCuaRust = touchedWinCua || touchedCuaCore;
  const directlyAffectedSet = new Set();

  // Sort by longest dir first to prevent prefix ambiguity
  const workspacesByDirDesc = [...workspaces].sort((a, b) => b.dir.length - a.dir.length);

  for (const file of normalizedFiles) {
    for (const ws of workspacesByDirDesc) {
      if (file === ws.dir || file.startsWith(`${ws.dir}/`)) {
        directlyAffectedSet.add(ws.name);
        break;
      }
    }
    for (const trigger of EXTRA_PACKAGE_TRIGGERS) {
      if (trigger.pattern.test(file)) {
        for (const pkgName of trigger.packages) {
          if (graph.byName.has(pkgName)) {
            directlyAffectedSet.add(pkgName);
          }
        }
      }
    }
  }

  const fullFallback = forceFull || fullFallbackReasons.length > 0;
  const scriptTestsSet = new Set();
  for (const trigger of SCRIPT_TEST_TRIGGERS) {
    if (
      (fullFallback && trigger.includeOnFull) ||
      normalizedFiles.some((file) => trigger.pattern.test(file))
    ) {
      scriptTestsSet.add(trigger.testFile);
    }
  }

  const directlyAffected = sortTopo(directlyAffectedSet);

  /** @type {Set<string>} */
  const affectedSet = new Set();
  /** @type {Set<string>} */
  const buildClosureSet = new Set();

  if (fullFallback) {
    for (const name of graph.topoOrder) {
      affectedSet.add(name);
      buildClosureSet.add(name);
    }
  } else {
    // 1. Expand reverse dependency closure (changed package + all transitive dependents)
    const downQueue = [...directlyAffected];
    for (const name of directlyAffected) affectedSet.add(name);
    while (downQueue.length > 0) {
      const current = downQueue.shift();
      for (const depOfCurrent of graph.dependents.get(current) ?? []) {
        if (!affectedSet.has(depOfCurrent)) {
          affectedSet.add(depOfCurrent);
          downQueue.push(depOfCurrent);
        }
      }
    }

    // 2. Expand upstream build closure (all affected packages + triggered script-test build deps + implicit test build fixtures + upstream deps)
    const upQueue = [...affectedSet];
    for (const name of affectedSet) buildClosureSet.add(name);
    for (const testFile of scriptTestsSet) {
      for (const reqPkg of SCRIPT_TEST_BUILD_DEPS[testFile] ?? []) {
        if (graph.byName.has(reqPkg) && !buildClosureSet.has(reqPkg)) {
          buildClosureSet.add(reqPkg);
          upQueue.push(reqPkg);
        }
      }
    }
    while (upQueue.length > 0) {
      const current = upQueue.shift();
      for (const upstreamDep of graph.deps.get(current) ?? []) {
        if (!buildClosureSet.has(upstreamDep)) {
          buildClosureSet.add(upstreamDep);
          upQueue.push(upstreamDep);
        }
      }
      for (const implicitDep of IMPLICIT_TEST_BUILD_DEPS[current] ?? []) {
        if (graph.byName.has(implicitDep) && !buildClosureSet.has(implicitDep)) {
          buildClosureSet.add(implicitDep);
          upQueue.push(implicitDep);
        }
      }
    }
  }

  const affected = sortTopo(affectedSet);
  const buildClosure = sortTopo(buildClosureSet);
  const skipped = graph.topoOrder.filter((name) => !affectedSet.has(name));

  const buildOrder = buildClosure.filter((name) => graph.byName.get(name)?.scripts.build);
  const typecheckOrder = affected.filter((name) => graph.byName.get(name)?.scripts.typecheck);
  const testOrder = affected.filter((name) => graph.byName.get(name)?.scripts.test);
  const scriptTests = Array.from(scriptTestsSet).sort((a, b) => a.localeCompare(b));
  const ciShards = buildCiShards({
    graph,
    workspaces,
    buildOrder,
    typecheckOrder,
    testOrder,
    affected,
    scriptTests,
    fullFallback,
    touchedIos,
    touchedMacosCua,
    touchedCuaCore,
    touchedLinuxCua,
    touchedWinCua,
  });

  return {
    mode: fullFallback ? "full" : "affected",
    forceFull,
    fullFallback,
    fullFallbackReasons,
    touchedIos,
    touchedMacosCua,
    touchedCuaCore,
    runMacosSwift,
    runCuaCoreRust,
    runLinuxCuaRust,
    runWinCuaRust,
    changedFiles: normalizedFiles,
    directlyAffected,
    affected,
    buildClosure,
    buildOrder,
    typecheckOrder,
    testOrder,
    scriptTests,
    ciShards,
    skipped,
    workspaceCount: workspaces.length,
  };
}

/**
 * Run a git command safely without shell interpolation.
 * @param {string} repoRoot
 * @param {string[]} args
 * @returns {{ ok: boolean; stdout: string }}
 */
function runGit(repoRoot, args) {
  try {
    const stdout = execFileSync("git", args, {
      cwd: repoRoot,
      encoding: "utf8",
      stdio: ["ignore", "pipe", "pipe"],
    });
    return { ok: true, stdout };
  } catch {
    return { ok: false, stdout: "" };
  }
}

/**
 * Resolve the base Git reference when `--base` is omitted.
 * @param {string} repoRoot
 * @param {string | undefined} explicitBase
 * @returns {string}
 */
export function resolveBaseRef(repoRoot, explicitBase) {
  if (explicitBase && explicitBase.trim()) {
    return explicitBase.trim();
  }
  for (const candidate of ["origin/main", "main", "HEAD~1", "HEAD"]) {
    const check = runGit(repoRoot, ["rev-parse", "--verify", "--quiet", `${candidate}^{commit}`]);
    if (check.ok) return candidate;
  }
  return "HEAD";
}

/**
 * Collect changed files from `<base>...<head>`, plus (unless `committedOnly` is true)
 * unstaged `HEAD`, staged `--cached`, and untracked non-ignored files.
 * @param {string} repoRoot
 * @param {string | undefined} explicitBase
 * @param {{ headRef?: string; committedOnly?: boolean }} [options]
 */
export function collectChangedFiles(repoRoot, explicitBase, options = {}) {
  const baseRef = resolveBaseRef(repoRoot, explicitBase);
  const headRef =
    typeof options.headRef === "string" && options.headRef.trim()
      ? options.headRef.trim()
      : "HEAD";
  const committedOnly = options.committedOnly === true;
  const files = new Set();

  const addLines = (output) => {
    for (const line of output.split(/\r?\n/)) {
      const normalized = normalizePosixPath(line);
      if (normalized) files.add(normalized);
    }
  };

  // Committed changes relative to merge-base with baseRef
  const threeDot = runGit(repoRoot, ["diff", "--name-only", `${baseRef}...${headRef}`]);
  if (threeDot.ok) {
    addLines(threeDot.stdout);
  } else {
    const twoDot = runGit(repoRoot, ["diff", "--name-only", baseRef, headRef]);
    if (twoDot.ok) {
      addLines(twoDot.stdout);
    } else if (committedOnly) {
      throw new Error(
        `Failed to compute committed git diff between "${baseRef}" and "${headRef}"`,
      );
    }
  }

  if (!committedOnly) {
    // Working tree (unstaged) changes
    const unstaged = runGit(repoRoot, ["diff", "--name-only", "HEAD"]);
    if (unstaged.ok) addLines(unstaged.stdout);

    // Staged changes
    const staged = runGit(repoRoot, ["diff", "--name-only", "--cached"]);
    if (staged.ok) addLines(staged.stdout);

    // Untracked non-ignored files
    const untracked = runGit(repoRoot, ["ls-files", "--others", "--exclude-standard"]);
    if (untracked.ok) addLines(untracked.stdout);
  }

  return {
    baseRef,
    headRef,
    committedOnly,
    changedFiles: Array.from(files).sort((a, b) => a.localeCompare(b)),
  };
}

/**
 * Parse CLI arguments for `scripts/verify-affected.mjs`.
 * @param {string[]} argv
 */
export function parseCliArgs(argv) {
  /** @type {{ base?: string; head: string; committedOnly: boolean; dryRun: boolean; json: boolean; full: boolean; help: boolean; maxWorkers: number; workspaceConcurrency: number }} */
  const opts = {
    base: undefined,
    head: "HEAD",
    committedOnly: false,
    dryRun: false,
    json: false,
    full: false,
    help: false,
    maxWorkers: 2,
    workspaceConcurrency: 2,
  };

  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i];
    if (arg === "--dry-run") {
      opts.dryRun = true;
    } else if (arg === "--json") {
      opts.json = true;
    } else if (arg === "--full") {
      opts.full = true;
    } else if (arg === "--committed-only") {
      opts.committedOnly = true;
    } else if (arg === "--help" || arg === "-h") {
      opts.help = true;
    } else if (arg === "--base") {
      const value = argv[++i];
      if (!value) throw new Error("Missing value for --base <ref>");
      opts.base = value;
    } else if (arg.startsWith("--base=")) {
      const value = arg.slice("--base=".length);
      if (!value) throw new Error("Missing value for --base=<ref>");
      opts.base = value;
    } else if (arg === "--head") {
      const value = argv[++i];
      if (!value) throw new Error("Missing value for --head <ref>");
      opts.head = value;
    } else if (arg.startsWith("--head=")) {
      const value = arg.slice("--head=".length);
      if (!value) throw new Error("Missing value for --head=<ref>");
      opts.head = value;
    } else if (arg === "--max-workers") {
      const value = Number.parseInt(argv[++i] ?? "", 10);
      if (!Number.isFinite(value) || value < 1) {
        throw new Error("--max-workers must be a positive integer");
      }
      opts.maxWorkers = value;
    } else if (arg === "--workspace-concurrency") {
      const value = Number.parseInt(argv[++i] ?? "", 10);
      if (!Number.isFinite(value) || value < 1) {
        throw new Error("--workspace-concurrency must be a positive integer");
      }
      opts.workspaceConcurrency = value;
    } else {
      throw new Error(`Unknown argument: ${arg}`);
    }
  }

  return opts;
}

function buildPnpmFilterArgs(packages) {
  /** @type {string[]} */
  const args = [];
  for (const pkg of packages) {
    args.push("--filter", pkg);
  }
  return args;
}

function runCommand(command, args, cwd, quietStdout) {
  const isWin = process.platform === "win32";
  const bin = isWin && command === "pnpm" ? "pnpm.cmd" : command;
  const env = { ...process.env };
  delete env.NOUS_API_TOKEN;
  delete env.NOUS_PROFILE;

  const result = spawnSync(bin, args, {
    cwd,
    env,
    shell: isWin && command === "pnpm",
    stdio: quietStdout ? ["ignore", "pipe", "pipe"] : "inherit",
    encoding: "utf8",
  });

  if (result.error) {
    throw result.error;
  }
  if (result.status !== 0) {
    if (quietStdout) {
      if (result.stdout) process.stderr.write(result.stdout);
      if (result.stderr) process.stderr.write(result.stderr);
    }
    const err = new Error(
      `Command failed (exit ${result.status}): ${command} ${args.join(" ")}`,
    );
    // @ts-ignore attach exitCode
    err.exitCode = result.status ?? 1;
    throw err;
  }
}

function printHelp() {
  process.stdout.write(
    [
      "Usage: node scripts/verify-affected.mjs [options]",
      "",
      "Compute workspace dependency DAG from packages/* and apps/*, detect changed files",
      "against <base>...HEAD plus uncommitted/untracked files, and run build, typecheck,",
      "and tests for affected packages in topological order.",
      "",
      "Options:",
      "  --base <ref>                    Git base ref (default: origin/main -> main -> HEAD)",
      "  --head <ref>                    Git head ref (default: HEAD)",
      "  --committed-only                Compare only committed <base>...<head> diff (ignore worktree/untracked)",
      "  --dry-run                       Print the computed plan without executing commands",
      "  --json                          Output structured JSON (including ciShards)",
      "  --full                          Force full workspace verification",
      "  --max-workers <n>               Vitest --maxWorkers value (default: 2)",
      "  --workspace-concurrency <n>     pnpm --workspace-concurrency value (default: 2)",
      "  -h, --help                      Show this help message",
      "",
    ].join("\n"),
  );
}

/**
 * Main CLI entrypoint.
 * @param {string[]} argv
 * @param {string} [repoRoot]
 */
export function main(argv = process.argv.slice(2), repoRoot = process.cwd()) {
  const opts = parseCliArgs(argv);
  if (opts.help) {
    printHelp();
    return 0;
  }

  const workspaces = discoverWorkspaces(repoRoot);
  const { baseRef, headRef, committedOnly, changedFiles } = collectChangedFiles(
    repoRoot,
    opts.base,
    {
      headRef: opts.head,
      committedOnly: opts.committedOnly,
    },
  );
  const plan = computeAffectedPlan({
    workspaces,
    changedFiles,
    forceFull: opts.full,
  });

  const existingScriptTests = plan.scriptTests.filter((relPath) =>
    existsSync(join(repoRoot, relPath)),
  );
  const ciShards = {
    ...plan.ciShards,
    packages: {
      ...plan.ciShards.packages,
      scriptTests: existingScriptTests,
      run:
        plan.ciShards.packages.typecheckOrder.length > 0 ||
        plan.ciShards.packages.testOrder.length > 0 ||
        existingScriptTests.length > 0,
    },
  };

  const commands = [];
  if (plan.buildOrder.length > 0) {
    commands.push({
      step: "build",
      command: "pnpm",
      args: [
        "-r",
        ...buildPnpmFilterArgs(plan.buildOrder),
        `--workspace-concurrency=${opts.workspaceConcurrency}`,
        "--if-present",
        "build",
      ],
    });
  }
  if (plan.typecheckOrder.length > 0) {
    commands.push({
      step: "typecheck",
      command: "pnpm",
      args: [
        "-r",
        ...buildPnpmFilterArgs(plan.typecheckOrder),
        `--workspace-concurrency=${opts.workspaceConcurrency}`,
        "--if-present",
        "typecheck",
      ],
    });
  }
  if (plan.testOrder.length > 0) {
    commands.push({
      step: "test",
      command: "pnpm",
      args: [
        "-r",
        ...buildPnpmFilterArgs(plan.testOrder),
        `--workspace-concurrency=${opts.workspaceConcurrency}`,
        "--if-present",
        "test",
        `--maxWorkers=${opts.maxWorkers}`,
      ],
    });
  }
  for (const scriptTest of existingScriptTests) {
    commands.push({
      step: "script-test",
      command: process.execPath,
      args: ["--test", scriptTest],
    });
  }

  const summary = {
    baseRef,
    headRef,
    committedOnly,
    dryRun: opts.dryRun,
    ...plan,
    scriptTests: existingScriptTests,
    ciShards,
    commands: commands.map((c) => ({
      step: c.step,
      cmd: `${c.command === process.execPath ? "node" : c.command} ${c.args.join(" ")}`,
    })),
  };

  if (opts.dryRun) {
    if (opts.json) {
      process.stdout.write(`${JSON.stringify(summary, null, 2)}\n`);
    } else {
      process.stdout.write(
        [
          `[verify-affected] mode=${summary.mode} base=${baseRef} changedFiles=${summary.changedFiles.length}`,
          summary.fullFallbackReasons.length > 0
            ? `[verify-affected] full fallback triggers: ${summary.fullFallbackReasons.join(", ")}`
            : null,
          `[verify-affected] directlyAffected (${summary.directlyAffected.length}): ${summary.directlyAffected.join(", ") || "(none)"}`,
          `[verify-affected] affected (${summary.affected.length}/${summary.workspaceCount}): ${summary.affected.join(", ") || "(none)"}`,
          `[verify-affected] buildOrder (${summary.buildOrder.length}): ${summary.buildOrder.join(", ") || "(none)"}`,
          `[verify-affected] typecheckOrder (${summary.typecheckOrder.length}): ${summary.typecheckOrder.join(", ") || "(none)"}`,
          `[verify-affected] testOrder (${summary.testOrder.length}): ${summary.testOrder.join(", ") || "(none)"}`,
          `[verify-affected] skipped (${summary.skipped.length}): ${summary.skipped.join(", ") || "(none)"}`,
          existingScriptTests.length > 0
            ? `[verify-affected] scriptTests: ${existingScriptTests.join(", ")}`
            : null,
          ...summary.commands.map((c) => `[verify-affected] dry-run [${c.step}]: ${c.cmd}`),
        ]
          .filter(Boolean)
          .join("\n") + "\n",
      );
    }
    return 0;
  }

  if (commands.length === 0) {
    if (opts.json) {
      process.stdout.write(`${JSON.stringify({ ...summary, executed: false, ok: true }, null, 2)}\n`);
    } else {
      process.stdout.write(
        `[verify-affected] No affected workspace packages (base=${baseRef}); nothing to verify.\n`,
      );
    }
    return 0;
  }

  for (const step of commands) {
    if (!opts.json) {
      process.stdout.write(
        `[verify-affected] running [${step.step}]: ${step.command === process.execPath ? "node" : step.command} ${step.args.join(" ")}\n`,
      );
    }
    runCommand(step.command, step.args, repoRoot, opts.json);
  }

  if (opts.json) {
    process.stdout.write(`${JSON.stringify({ ...summary, executed: true, ok: true }, null, 2)}\n`);
  }
  return 0;
}

function isDirectExecution() {
  if (typeof process.argv[1] !== "string" || !process.argv[1]) return false;
  try {
    const selfPath = realpathSync(fileURLToPath(import.meta.url));
    const entryPath = realpathSync(resolve(process.argv[1]));
    return selfPath === entryPath;
  } catch {
    return resolve(fileURLToPath(import.meta.url)) === resolve(process.argv[1]);
  }
}

if (isDirectExecution()) {
  try {
    const code = main();
    process.exitCode = code;
  } catch (err) {
    const message = err instanceof Error ? err.message : String(err);
    process.stderr.write(`[verify-affected] ERROR: ${message}\n`);
    process.exitCode =
      typeof err === "object" && err !== null && "exitCode" in err && typeof err.exitCode === "number"
        ? err.exitCode
        : 1;
  }
}
