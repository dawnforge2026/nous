import { spawn } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, readdirSync, rmSync, statSync } from "node:fs";
import { homedir, tmpdir } from "node:os";
import { delimiter, dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";

const __dirname = dirname(fileURLToPath(import.meta.url));

export const REPO_ROOT = resolve(__dirname, "..");
export const CLI_DIST_ENTRY = resolve(REPO_ROOT, "apps/cli/dist/index.js");
export const HUB_DIST_ENTRY = resolve(REPO_ROOT, "apps/hub/dist/hub-server.js");
export const HUB_AUTH_DIST_ENTRY = resolve(REPO_ROOT, "apps/hub/dist/auth.js");
export const WEB_DIST_DIR = resolve(REPO_ROOT, "apps/web/dist");
export const TAURI_MANIFEST_PATH = resolve(
  REPO_ROOT,
  "apps/desktop-tauri/src-tauri/Cargo.toml",
);
export const TAURI_CONF_PATH = resolve(
  REPO_ROOT,
  "apps/desktop-tauri/src-tauri/tauri.conf.json",
);
export const TAURI_WEB_BUNDLE_RS_PATH = resolve(
  REPO_ROOT,
  "apps/desktop-tauri/src-tauri/src/web_bundle.rs",
);

const AMBIENT_NOUS_ENV_KEYS = [
  "NOUS_API_TOKEN",
  "NOUS_PROFILE",
  "NOUS_PROFILES_DIR",
  "NOUS_HUB_URL",
  "NOUS_PUBLIC_BASE_URL",
  "NOUS_HMAC_SECRET",
  "NOUS_ALLOWED_ORIGINS",
  "NOUS_TEST_INSTANCE",
  "NOUS_TEST_DATA_DIR",
  "NOUS_START_HIDDEN",
  "NOUS_QUIT_ON_CLOSE",
];

/**
 * Returns a clean child process environment with ambient Nous runtime variables stripped
 * so black-box E2E tests never accidentally inherit developer/production tokens or profiles.
 */
export function buildIsolatedEnv(overrides = {}) {
  const env = { ...process.env };
  for (const key of AMBIENT_NOUS_ENV_KEYS) {
    delete env[key];
  }
  for (const [key, value] of Object.entries(overrides)) {
    if (value === undefined) {
      delete env[key];
    } else {
      env[key] = String(value);
    }
  }
  return env;
}

function normalizeTempPrefixes(prefix = "nous-") {
  if (Array.isArray(prefix)) {
    const cleaned = prefix.map((p) => String(p ?? "")).filter(Boolean);
    return cleaned.length > 0 ? cleaned : ["nous-"];
  }
  const single = String(prefix ?? "");
  return [single || "nous-"];
}

/**
 * Snapshots temp entries matching `prefix` (string or string[]) in `baseDir` (default `os.tmpdir()`).
 * Pass a suite-specific prefix (e.g. `"nous-e2e-cli-"`) to avoid false failures when unrelated
 * sibling processes create `/tmp/nous-*` entries concurrently.
 */
export function snapshotNousTempEntries(prefix = "nous-", baseDir = tmpdir()) {
  const prefixes = normalizeTempPrefixes(prefix);
  try {
    return new Set(
      readdirSync(baseDir).filter((entry) =>
        prefixes.some((p) => entry.startsWith(p)),
      ),
    );
  } catch {
    return new Set();
  }
}

/**
 * Asserts that zero new entries matching `prefix` were leaked in `baseDir` compared to `beforeSet`.
 * Backwards-compatible with 1-arg / 2-arg calls `(beforeSet, suiteLabel)`.
 */
export function assertNoLeakedNousTempEntries(
  beforeSet,
  suiteLabel = "e2e",
  prefix = "nous-",
  baseDir = tmpdir(),
) {
  const after = snapshotNousTempEntries(prefix, baseDir);
  const leaked = [...after].filter((entry) => !beforeSet.has(entry));
  if (leaked.length > 0) {
    const prefixLabel = normalizeTempPrefixes(prefix).join("|");
    throw new Error(
      `[${suiteLabel}] Leaked temporary (${prefixLabel}*) entries in ${baseDir}: ${leaked.join(", ")}`,
    );
  }
}

/**
 * Creates a per-run private temp directory (`TMPDIR` / `TMP` / `TEMP`) for isolated E2E child
 * processes so concurrent runs never interfere with one another's `/tmp/nous-*` leak assertions.
 */
export function createRunTempScope(suiteLabel = "e2e") {
  const slug = String(suiteLabel)
    .toLowerCase()
    .replace(/[^a-z0-9-]+/g, "-")
    .replace(/^-+|-+$/g, "") || "e2e";
  const prefix = `nous-${slug}-`;
  const beforeEntries = snapshotNousTempEntries(prefix);
  const rootDir = mkdtempSync(join(tmpdir(), prefix));
  const childTmpDir = join(rootDir, "tmp");
  mkdirSync(childTmpDir, { recursive: true });
  return {
    prefix,
    rootDir,
    childTmpDir,
    envOverrides: {
      TMPDIR: childTmpDir,
      TMP: childTmpDir,
      TEMP: childTmpDir,
    },
    assertCleanAndRemove() {
      rmDirWithRetry(rootDir);
      assertNoLeakedNousTempEntries(beforeEntries, suiteLabel, prefix);
    },
  };
}

/**
 * Recursively removes a directory with brief retries for Windows EBUSY/EPERM handle release.
 */
export function rmDirWithRetry(targetDir) {
  if (!targetDir || !existsSync(targetDir)) return;
  rmSync(targetDir, {
    recursive: true,
    force: true,
    maxRetries: 8,
    retryDelay: 100,
  });
}

/**
 * Runs a subprocess without shell interpolation and resolves with exit code + stdout/stderr.
 */
export function runSubprocess(command, args, opts = {}) {
  const {
    cwd = REPO_ROOT,
    env = buildIsolatedEnv(),
    timeoutMs = 30_000,
    stdin = "ignore",
  } = opts;

  return new Promise((resolvePromise, rejectPromise) => {
    const child = spawn(command, args, {
      cwd,
      env,
      stdio: [stdin, "pipe", "pipe"],
      windowsHide: true,
    });

    const stdoutChunks = [];
    const stderrChunks = [];
    let settled = false;

    const timer =
      timeoutMs > 0
        ? setTimeout(() => {
            if (settled) return;
            settled = true;
            try {
              child.kill("SIGKILL");
            } catch {
              // ignore
            }
            rejectPromise(
              new Error(
                `Command timed out after ${timeoutMs}ms: ${command} ${args.join(" ")}`,
              ),
            );
          }, timeoutMs)
        : null;

    child.stdout?.on("data", (chunk) => stdoutChunks.push(chunk));
    child.stderr?.on("data", (chunk) => stderrChunks.push(chunk));

    child.on("error", (err) => {
      if (settled) return;
      settled = true;
      if (timer) clearTimeout(timer);
      rejectPromise(err);
    });

    child.on("close", (code, signal) => {
      if (settled) return;
      settled = true;
      if (timer) clearTimeout(timer);
      resolvePromise({
        code: code ?? -1,
        signal,
        stdout: Buffer.concat(stdoutChunks).toString("utf8"),
        stderr: Buffer.concat(stderrChunks).toString("utf8"),
      });
    });
  });
}

/**
 * Gracefully terminates a child process and waits for its `'close'` event so Windows releases
 * directory handles before temp directory cleanup.
 */
export async function stopChildProcess(child, timeoutMs = 5_000) {
  if (!child || child.exitCode !== null || child.signalCode !== null) {
    return;
  }

  const closed = new Promise((resolvePromise) => {
    child.once("close", () => resolvePromise());
    child.once("exit", () => resolvePromise());
  });

  try {
    child.kill("SIGTERM");
  } catch {
    return;
  }

  let killTimer = null;
  const timedOut = await Promise.race([
    closed.then(() => false),
    new Promise((resolvePromise) => {
      killTimer = setTimeout(() => resolvePromise(true), timeoutMs);
    }),
  ]);
  if (killTimer) clearTimeout(killTimer);

  if (timedOut && child.exitCode === null && child.signalCode === null) {
    if (process.platform === "win32" && child.pid) {
      await runSubprocess("taskkill", ["/PID", String(child.pid), "/T", "/F"], {
        timeoutMs: 5_000,
      }).catch(() => undefined);
    } else {
      try {
        child.kill("SIGKILL");
      } catch {
        // ignore
      }
    }
    await Promise.race([
      closed,
      new Promise((resolvePromise) => setTimeout(resolvePromise, 2_000)),
    ]);
  }
}

function isExecutableFile(filePath) {
  if (!filePath || !existsSync(filePath)) return false;
  try {
    return statSync(filePath).isFile();
  } catch {
    return false;
  }
}

function findInPath(binaryNames) {
  const pathEnv = process.env.PATH ?? "";
  const dirs = pathEnv.split(delimiter).filter(Boolean);
  for (const dir of dirs) {
    for (const name of binaryNames) {
      const candidate = join(dir, name);
      if (isExecutableFile(candidate)) {
        return candidate;
      }
    }
  }
  return null;
}

function parsePlaywrightRevision(dirName) {
  const match = dirName.match(/-(\d+)$/);
  return match ? Number(match[1]) : 0;
}

function findChromiumInPlaywrightDir(rootDir) {
  if (!rootDir || !existsSync(rootDir)) return null;
  let entries;
  try {
    entries = readdirSync(rootDir);
  } catch {
    return null;
  }

  const chromiumDirs = entries
    .filter(
      (name) =>
        name.startsWith("chromium-") ||
        name.startsWith("chromium_headless_shell-"),
    )
    .sort((a, b) => {
      // Prefer full `chromium-*` over `chromium_headless_shell-*`, then highest revision
      const aFull = a.startsWith("chromium-") ? 1 : 0;
      const bFull = b.startsWith("chromium-") ? 1 : 0;
      if (aFull !== bFull) return bFull - aFull;
      return parsePlaywrightRevision(b) - parsePlaywrightRevision(a);
    });

  const relCandidates =
    process.platform === "darwin"
      ? [
          "chrome-mac-arm64/Google Chrome for Testing.app/Contents/MacOS/Google Chrome for Testing",
          "chrome-mac-x64/Google Chrome for Testing.app/Contents/MacOS/Google Chrome for Testing",
          "chrome-mac/Chromium.app/Contents/MacOS/Chromium",
          "chrome-mac-arm64/Chromium.app/Contents/MacOS/Chromium",
          "chrome-mac-x64/Chromium.app/Contents/MacOS/Chromium",
          "chrome-headless-shell-mac-arm64/chrome-headless-shell",
          "chrome-headless-shell-mac-x64/chrome-headless-shell",
        ]
      : process.platform === "win32"
        ? [
            "chrome-win64/chrome.exe",
            "chrome-win/chrome.exe",
            "chrome-headless-shell-win64/chrome-headless-shell.exe",
            "chrome-headless-shell-win32/chrome-headless-shell.exe",
          ]
        : [
            "chrome-linux64/chrome",
            "chrome-linux/chrome",
            "chrome-headless-shell-linux64/chrome-headless-shell",
            "chrome-linux/headless_shell",
          ];

  for (const dirName of chromiumDirs) {
    for (const rel of relCandidates) {
      const candidate = join(rootDir, dirName, rel);
      if (isExecutableFile(candidate)) {
        return candidate;
      }
    }
  }
  return null;
}

/**
 * Auto-discovers a usable Chromium / Chrome / Edge binary in strict priority order:
 * 1. `NOUS_E2E_CHROME_PATH`
 * 2. `PLAYWRIGHT_BROWSERS_PATH` (and default Playwright cache locations)
 * 3. System Chrome / Chromium / Edge binaries
 */
export function discoverChromiumExecutable() {
  const explicit = process.env.NOUS_E2E_CHROME_PATH?.trim();
  if (explicit) {
    if (isExecutableFile(explicit)) {
      return { executablePath: explicit, source: "NOUS_E2E_CHROME_PATH" };
    }
    throw new Error(
      `NOUS_E2E_CHROME_PATH points to a missing or non-file path: "${explicit}". ` +
        `Set NOUS_E2E_CHROME_PATH to a valid Chromium/Chrome/Edge executable or unset it to use auto-discovery.`,
    );
  }

  const playwrightRoots = [];
  if (process.env.PLAYWRIGHT_BROWSERS_PATH?.trim()) {
    playwrightRoots.push(process.env.PLAYWRIGHT_BROWSERS_PATH.trim());
  }
  if (process.platform === "darwin") {
    playwrightRoots.push(join(homedir(), "Library/Caches/ms-playwright"));
  } else if (process.platform === "win32") {
    if (process.env.LOCALAPPDATA) {
      playwrightRoots.push(join(process.env.LOCALAPPDATA, "ms-playwright"));
    }
  } else {
    playwrightRoots.push(join(homedir(), ".cache/ms-playwright"));
  }

  for (const root of playwrightRoots) {
    const found = findChromiumInPlaywrightDir(root);
    if (found) {
      return { executablePath: found, source: `PLAYWRIGHT_BROWSERS_PATH (${root})` };
    }
  }

  const systemCandidates =
    process.platform === "darwin"
      ? [
          "/Applications/Google Chrome.app/Contents/MacOS/Google Chrome",
          "/Applications/Chromium.app/Contents/MacOS/Chromium",
          "/Applications/Microsoft Edge.app/Contents/MacOS/Microsoft Edge",
        ]
      : process.platform === "win32"
        ? [
            join(process.env.PROGRAMFILES ?? "C:\\Program Files", "Google\\Chrome\\Application\\chrome.exe"),
            join(process.env["PROGRAMFILES(X86)"] ?? "C:\\Program Files (x86)", "Google\\Chrome\\Application\\chrome.exe"),
            join(process.env.LOCALAPPDATA ?? "", "Google\\Chrome\\Application\\chrome.exe"),
            join(process.env["PROGRAMFILES(X86)"] ?? "C:\\Program Files (x86)", "Microsoft\\Edge\\Application\\msedge.exe"),
            join(process.env.PROGRAMFILES ?? "C:\\Program Files", "Microsoft\\Edge\\Application\\msedge.exe"),
          ]
        : [];

  for (const candidate of systemCandidates) {
    if (isExecutableFile(candidate)) {
      return { executablePath: candidate, source: "system-install" };
    }
  }

  const pathBinaries =
    process.platform === "win32"
      ? ["chrome.exe", "chromium.exe", "msedge.exe"]
      : ["google-chrome", "google-chrome-stable", "chromium", "chromium-browser", "msedge"];
  const fromPath = findInPath(pathBinaries);
  if (fromPath) {
    return { executablePath: fromPath, source: "PATH" };
  }

  throw new Error(
    [
      "Unable to locate a Chromium/Chrome/Edge executable for Web E2E.",
      "Searched in order:",
      "  1. NOUS_E2E_CHROME_PATH (unset)",
      `  2. PLAYWRIGHT_BROWSERS_PATH / cache (${playwrightRoots.join(", ")})`,
      "  3. System google-chrome / chromium / msedge",
      "Fix: install Chromium (e.g. `npx playwright-core install chromium`) or set NOUS_E2E_CHROME_PATH=/path/to/chrome.",
    ].join("\n"),
  );
}

/**
 * Ensures parent directories exist before writing artifacts/screenshots.
 */
export function ensureDir(dirPath) {
  mkdirSync(dirPath, { recursive: true });
  return dirPath;
}

/**
 * Simple assertion helper for standalone Node E2E scripts.
 */
export function assert(condition, message) {
  if (!condition) {
    throw new Error(`Assertion failed: ${message}`);
  }
}

export function assertEqual(actual, expected, message) {
  if (actual !== expected) {
    throw new Error(
      `Assertion failed: ${message}\n  expected: ${JSON.stringify(expected)}\n  actual:   ${JSON.stringify(actual)}`,
    );
  }
}
