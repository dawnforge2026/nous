import { execFileSync } from "node:child_process";
import { createHash } from "node:crypto";
import {
  chmodSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { delimiter, join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { afterEach, describe, expect, it } from "vitest";
import { buildDefaultProfileConfig } from "@nous/protocol";
import {
  backupSqliteOnline,
  buildDetachedLifecycleSpawnSpec,
  buildServiceControlPlan,
  executeLifecycleOperation,
  parseSha256Sums,
  readLifecycleStatusFile,
  restoreLifecycleBackup,
  createLifecycleBackup,
  spawnDetachedLifecycleProcess,
  lifecycleLogFilePath,
  probeLinuxUserSystemdAvailable,
  type LifecycleServiceController,
} from "./platform/lifecycle.js";

const tempRoots: string[] = [];

function makeTempDir(prefix: string): string {
  const dir = mkdtempSync(join(tmpdir(), prefix));
  tempRoots.push(dir);
  return dir;
}

function writeFakeNousRuntime(dir: string, version: string, markerContent: string): void {
  mkdirSync(join(dir, "apps", "cli", "dist"), { recursive: true });
  mkdirSync(join(dir, "apps", "hub", "dist"), { recursive: true });
  writeFileSync(
    join(dir, "package.json"),
    JSON.stringify({ name: "nous-mock-runtime", version }, null, 2),
    "utf-8",
  );
  writeFileSync(
    join(dir, "apps", "cli", "package.json"),
    JSON.stringify({ name: "@nous/cli", version }, null, 2),
    "utf-8",
  );
  writeFileSync(
    join(dir, "apps", "cli", "dist", "index.js"),
    `if (process.argv.includes("--version")) { console.log(${JSON.stringify(version)}); process.exit(0); }\n`,
    "utf-8",
  );
  writeFileSync(join(dir, "apps", "hub", "dist", "marker.txt"), markerContent, "utf-8");
}

function createTarGzBuffer(sourceDir: string, archivePath: string): Buffer {
  execFileSync("tar", ["-czf", archivePath, "-C", sourceDir, "."]);
  return readFileSync(archivePath);
}

function removeTempDirSafe(dir: string): void {
  try {
    rmSync(dir, { recursive: true, force: true, maxRetries: 15, retryDelay: 80 });
  } catch (err) {
    const code = (err as NodeJS.ErrnoException | undefined)?.code;
    if (
      process.platform === "win32" &&
      (code === "EBUSY" || code === "EPERM" || code === "ENOTEMPTY")
    ) {
      // Windows NTFS / Defender handle release can lag briefly after detached child exit;
      // allow best-effort cleanup on Windows rather than flaking the test suite.
      return;
    }
    throw err;
  }
}

async function waitForPidExit(pid: number | undefined, timeoutMs = 3_000): Promise<boolean> {
  if (!pid || pid <= 0) return true;
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    try {
      process.kill(pid, 0);
    } catch (err) {
      const code = (err as NodeJS.ErrnoException | undefined)?.code;
      if (code === "ESRCH" || code !== "EPERM") {
        return true;
      }
    }
    await new Promise((r) => setTimeout(r, 40));
  }
  return false;
}

afterEach(() => {
  for (const dir of tempRoots.splice(0, tempRoots.length)) {
    removeTempDirSafe(dir);
  }
});

describe("@nous/node-runtimes lifecycle (v0.8.0 Wave 2)", () => {
  it("builds cross-platform detached spawn plans for Linux (systemd-run + fallback), macOS (detached + launchctl), and Windows (detached + schtask)", () => {
    const baseOpts = {
      operationId: "lcr_abcdef12-3456-7890",
      nodeBin: "/usr/bin/node",
      cliEntry: "/opt/nous/apps/cli/dist/index.js",
      args: ["lifecycle", "restart", "--profile", "work", "--json"],
      logPath: "/var/log/nous/lifecycle-lcr_abcdef12.log",
      cwd: "/home/user/.nous-profiles/work",
    };

    // Linux with systemd-run
    const linuxSystemd = buildDetachedLifecycleSpawnSpec({
      ...baseOpts,
      platform: "linux",
      systemdRunPath: "/usr/bin/systemd-run",
      setsidPath: "/usr/bin/setsid",
    });
    expect(linuxSystemd.strategy).toBe("systemd-run");
    expect(linuxSystemd.command).toBe("/usr/bin/systemd-run");
    expect(linuxSystemd.args).toContain("--user");
    expect(linuxSystemd.args).toContain("--scope");
    expect(linuxSystemd.args).toContain("--unit=nous-lifecycle-abcdef123456");
    expect(linuxSystemd.args).toContain("/opt/nous/apps/cli/dist/index.js");
    expect(linuxSystemd.spawnOptions.detached).toBe(true);

    // Linux fallback without systemd-run -> setsid
    const linuxSetsid = buildDetachedLifecycleSpawnSpec({
      ...baseOpts,
      platform: "linux",
      systemdRunPath: null,
      setsidPath: "/usr/bin/setsid",
    });
    expect(linuxSetsid.strategy).toBe("setsid");
    expect(linuxSetsid.command).toBe("/usr/bin/setsid");
    expect(linuxSetsid.args[0]).toBe("/usr/bin/node");
    expect(linuxSetsid.spawnOptions.detached).toBe(true);

    // Linux fallback without systemd-run or setsid -> node detached
    const linuxNode = buildDetachedLifecycleSpawnSpec({
      ...baseOpts,
      platform: "linux",
      systemdRunPath: null,
      setsidPath: null,
    });
    expect(linuxNode.strategy).toBe("node-detached-unix");
    expect(linuxNode.command).toBe("/usr/bin/node");
    expect(linuxNode.spawnOptions.detached).toBe(true);

    // macOS detached independent process group
    const macDetached = buildDetachedLifecycleSpawnSpec({
      ...baseOpts,
      platform: "darwin",
      macosStrategy: "detached",
    });
    expect(macDetached.strategy).toBe("macos-detached");
    expect(macDetached.command).toBe("/usr/bin/node");
    expect(macDetached.spawnOptions.detached).toBe(true);

    // macOS launchctl transient Aqua job
    const macLaunchctl = buildDetachedLifecycleSpawnSpec({
      ...baseOpts,
      platform: "darwin",
      macosStrategy: "launchctl",
      uid: 501,
      macosPlistPath: "/Users/test/.nous-profiles/work/logs/dev.nous.lifecycle.abcdef123456.plist",
    });
    expect(macLaunchctl.strategy).toBe("macos-launchctl");
    expect(macLaunchctl.command).toBe("/bin/launchctl");
    expect(macLaunchctl.args).toEqual([
      "bootstrap",
      "gui/501",
      "/Users/test/.nous-profiles/work/logs/dev.nous.lifecycle.abcdef123456.plist",
    ]);
    expect(macLaunchctl.plistContent).toContain("<string>Aqua</string>");
    expect(macLaunchctl.plistContent).toContain("<key>RunAtLoad</key>");
    expect(macLaunchctl.plistContent).toContain("<key>KeepAlive</key>\n  <false/>");

    // Windows detached (CREATE_NEW_PROCESS_GROUP | DETACHED_PROCESS via Node detached: true)
    const winDetached = buildDetachedLifecycleSpawnSpec({
      ...baseOpts,
      nodeBin: "C:\\Program Files\\nodejs\\node.exe",
      cliEntry: "C:\\nous\\apps\\cli\\dist\\index.js",
      platform: "win32",
      windowsStrategy: "detached",
    });
    expect(winDetached.strategy).toBe("windows-detached");
    expect(winDetached.command).toBe("C:\\Program Files\\nodejs\\node.exe");
    expect(winDetached.spawnOptions.detached).toBe(true);
    expect(winDetached.spawnOptions.windowsHide).toBe(true);

    // Windows one-shot Interactive Scheduled Task
    const winTask = buildDetachedLifecycleSpawnSpec({
      ...baseOpts,
      nodeBin: "C:\\Program Files\\nodejs\\node.exe",
      cliEntry: "C:\\nous\\apps\\cli\\dist\\index.js",
      platform: "win32",
      windowsStrategy: "schtask",
    });
    expect(winTask.strategy).toBe("windows-schtask");
    expect(winTask.command).toBe("powershell.exe");
    expect(winTask.taskName).toBe("Nous-Lifecycle-abcdef123456");
    expect(winTask.args.join(" ")).toContain("Register-ScheduledTask");
    expect(winTask.args.join(" ")).toContain("-LogonType Interactive");
    expect(winTask.args.join(" ")).toContain("Start-ScheduledTask");
  });

  it("builds cross-platform native service control commands (Linux systemctl, macOS launchctl, Windows schtasks)", () => {
    const workDir = makeTempDir("nous-svc-plan-");
    const profile = buildDefaultProfileConfig("work", { baseDir: workDir });

    const linuxPlan = buildServiceControlPlan({
      profile,
      target: "all",
      action: "restart",
      platform: "linux",
    });
    expect(linuxPlan).toEqual([
      { command: "systemctl", args: ["--user", "restart", "nous-hub@work.service"], label: "nous-hub@work.service" },
      { command: "systemctl", args: ["--user", "restart", "nous-node@work.service"], label: "nous-node@work.service" },
    ]);

    const macPlan = buildServiceControlPlan({
      profile,
      target: "hub",
      action: "restart",
      platform: "darwin",
      uid: 502,
    });
    expect(macPlan).toEqual([
      { command: "launchctl", args: ["kickstart", "-k", "gui/502/dev.nous.work.hub"], label: "dev.nous.work.hub" },
    ]);

    const winPlan = buildServiceControlPlan({
      profile,
      target: "node",
      action: "restart",
      platform: "win32",
    });
    expect(winPlan).toEqual([
      { command: "schtasks", args: ["/End", "/TN", "Nous-Node-work"], label: "Nous-Node-work:stop" },
      { command: "schtasks", args: ["/Run", "/TN", "Nous-Node-work"], label: "Nous-Node-work:start" },
    ]);
  });

  it("creates online SQLite WAL backups and restores cleanly without WAL corruption", async () => {
    const workDir = makeTempDir("nous-sqlite-bak-");
    const profile = buildDefaultProfileConfig("work", { baseDir: workDir });
    mkdirSync(join(profile.paths.rootDir, "data"), { recursive: true });
    writeFileSync(join(profile.paths.rootDir, "profile.json"), JSON.stringify(profile), "utf-8");

    // Open WAL database and keep an active connection while running online backup!
    const liveDb = new DatabaseSync(profile.paths.dbPath);
    liveDb.exec("PRAGMA journal_mode = WAL;");
    liveDb.exec("CREATE TABLE items (id TEXT PRIMARY KEY, val TEXT NOT NULL);");
    liveDb.prepare("INSERT INTO items (id, val) VALUES (?, ?)").run("k1", "good-before-upgrade");

    const backupManifest = await createLifecycleBackup({
      operationId: "lcr_sqlbak1234",
      profile,
      fromVersion: "0.7.5",
      targetRef: "v0.8.0",
      includeRuntime: false,
    });
    expect(backupManifest.dbBackedUp).toBe(true);
    expect(existsSync(join(backupManifest.backupDir, "hub.sqlite"))).toBe(true);

    // Mutate DB (simulating faulty upgrade writing bad state into WAL)
    liveDb.prepare("INSERT INTO items (id, val) VALUES (?, ?)").run("k2", "bad-after-upgrade");
    liveDb.close();

    // Standalone online backup API also works directly
    const directCopy = join(workDir, "direct.sqlite");
    await backupSqliteOnline(profile.paths.dbPath, directCopy);
    const directDb = new DatabaseSync(directCopy);
    expect(directDb.prepare("SELECT COUNT(*) AS c FROM items").get()).toEqual({ c: 2 });
    directDb.close();

    // Restore backup -> stale WAL removed, DB back to exact pre-upgrade snapshot (1 row!)
    restoreLifecycleBackup(backupManifest);
    const restoredDb = new DatabaseSync(profile.paths.dbPath);
    const rows = restoredDb.prepare("SELECT id, val FROM items ORDER BY id").all();
    restoredDb.close();
    expect(rows).toEqual([{ id: "k1", val: "good-before-upgrade" }]);
  });

  it("aborts --from-release upgrade BEFORE touching active installation on SHA-256 mismatch (fail-closed)", async () => {
    const workDir = makeTempDir("nous-sha-mismatch-");
    const profile = buildDefaultProfileConfig("work", { baseDir: join(workDir, "profiles") });
    const installDir = join(workDir, "install");
    const releaseSrcDir = join(workDir, "release-src");

    writeFakeNousRuntime(installDir, "0.7.5", "ACTIVE_0_7_5");
    writeFakeNousRuntime(releaseSrcDir, "0.8.0", "NEW_0_8_0");
    const tarballBytes = createTarGzBuffer(releaseSrcDir, join(workDir, "nous-runtime-v0.8.0.tar.gz"));
    const wrongDigest = "0".repeat(64);
    const sumsText = `${wrongDigest}  nous-runtime-v0.8.0.tar.gz\n`;

    expect(parseSha256Sums(sumsText).get("nous-runtime-v0.8.0.tar.gz")).toBe(wrongDigest);

    let restartCalls = 0;
    const serviceController: LifecycleServiceController = {
      restart: async () => {
        restartCalls += 1;
      },
      stop: async () => undefined,
      start: async () => undefined,
    };

    const mockFetch: typeof fetch = async (input) => {
      const url = String(input);
      if (url.endsWith("/SHA256SUMS.txt")) {
        return new Response(sumsText, { status: 200 });
      }
      if (url.endsWith("/nous-runtime-v0.8.0.tar.gz")) {
        return new Response(new Uint8Array(tarballBytes), { status: 200 });
      }
      return new Response("not found", { status: 404 });
    };

    const result = await executeLifecycleOperation({
      operationId: "lcr_shamismatch1",
      action: "upgrade",
      profile,
      fromVersion: "0.7.5",
      fromRelease: "v0.8.0",
      releaseBaseUrl: "https://releases.example.test/nous",
      installDir,
      healthTimeoutSec: 2,
      pollIntervalMs: 50,
      fetchImpl: mockFetch,
      serviceController,
    });

    expect(result.ok).toBe(false);
    expect(result.status).toBe("failed");
    expect(result.error).toContain("SHA256_MISMATCH");
    expect(restartCalls).toBe(0);

    // Active installation MUST be 100% untouched!
    expect(readFileSync(join(installDir, "apps", "hub", "dist", "marker.txt"), "utf-8")).toBe(
      "ACTIVE_0_7_5",
    );
    const statusJson = readLifecycleStatusFile(profile.paths.logsDir, "lcr_shamismatch1");
    expect(statusJson?.phase).toBe("failed");
    expect(statusJson?.error).toContain("SHA256_MISMATCH");
  });

  it("completes --from-release upgrade when SHA-256 matches and /api/v1/health passes", async () => {
    const workDir = makeTempDir("nous-sha-ok-");
    const profile = buildDefaultProfileConfig("work", { baseDir: join(workDir, "profiles") });
    const installDir = join(workDir, "install");
    const releaseSrcDir = join(workDir, "release-src");

    writeFakeNousRuntime(installDir, "0.7.5", "ACTIVE_0_7_5");
    writeFakeNousRuntime(releaseSrcDir, "0.8.0", "NEW_0_8_0");
    const tarballBytes = createTarGzBuffer(releaseSrcDir, join(workDir, "nous-runtime-v0.8.0.tar.gz"));
    const realDigest = createHash("sha256").update(tarballBytes).digest("hex");
    const sumsText = `${realDigest}  nous-runtime-v0.8.0.tar.gz\n`;

    let runningMarker = "ACTIVE_0_7_5";
    const serviceController: LifecycleServiceController = {
      restart: async () => {
        runningMarker = readFileSync(join(installDir, "apps", "hub", "dist", "marker.txt"), "utf-8");
      },
      stop: async () => undefined,
      start: async () => undefined,
    };

    const mockFetch: typeof fetch = async (input) => {
      const url = String(input);
      if (url.endsWith("/SHA256SUMS.txt")) return new Response(sumsText, { status: 200 });
      if (url.endsWith("/nous-runtime-v0.8.0.tar.gz")) {
        return new Response(new Uint8Array(tarballBytes), { status: 200 });
      }
      if (url.endsWith("/api/v1/health")) {
        return Response.json({
          ok: true,
          version: runningMarker === "NEW_0_8_0" ? "0.8.0" : "0.7.5",
          pid: process.pid,
          uptimeMs: 120,
          timestamp: Date.now(),
          profile: "work",
          nodes: { total: 1, online: 1, onlineIds: ["node-work-local"] },
        });
      }
      return new Response("not found", { status: 404 });
    };

    const result = await executeLifecycleOperation({
      operationId: "lcr_shaok1234",
      action: "upgrade",
      profile,
      fromVersion: "0.7.5",
      fromRelease: "v0.8.0",
      releaseBaseUrl: "https://releases.example.test/nous",
      installDir,
      healthTimeoutSec: 2,
      pollIntervalMs: 50,
      fetchImpl: mockFetch,
      serviceController,
    });

    expect(result.ok).toBe(true);
    expect(result.status).toBe("succeeded");
    expect(result.currentVersion).toBe("0.8.0");
    expect(result.rolledBack).toBe(false);
    expect(readFileSync(join(installDir, "apps", "hub", "dist", "marker.txt"), "utf-8")).toBe(
      "NEW_0_8_0",
    );
    expect(readLifecycleStatusFile(profile.paths.logsDir, "lcr_shaok1234")?.phase).toBe("succeeded");
  });

  it("anti-brick watchdog detects faulty upgraded version, rolls back files + SQLite, verifies previous version healthy, and records rolled_back", async () => {
    const workDir = makeTempDir("nous-antibrick-");
    const profile = buildDefaultProfileConfig("work", { baseDir: join(workDir, "profiles") });
    mkdirSync(join(profile.paths.rootDir, "data"), { recursive: true });
    writeFileSync(join(profile.paths.rootDir, "profile.json"), JSON.stringify(profile), "utf-8");

    const db = new DatabaseSync(profile.paths.dbPath);
    db.exec("PRAGMA journal_mode = WAL; CREATE TABLE kv (k TEXT PRIMARY KEY, v TEXT);");
    db.prepare("INSERT INTO kv (k, v) VALUES ('state', 'pre-upgrade')").run();
    db.close();

    const installDir = join(workDir, "active-install");
    const faultyNewDir = join(workDir, "faulty-new-dist");
    writeFakeNousRuntime(installDir, "0.7.5", "GOOD_0_7_5");
    writeFakeNousRuntime(faultyNewDir, "0.8.0-broken", "FAULTY_0_8_0");

    // Track which version is booted by mock service controller
    let bootedMarker = "GOOD_0_7_5";
    const serviceEvents: string[] = [];
    const serviceController: LifecycleServiceController = {
      restart: async (target) => {
        serviceEvents.push(`restart:${target}`);
        bootedMarker = readFileSync(join(installDir, "apps", "hub", "dist", "marker.txt"), "utf-8");
        if (bootedMarker === "FAULTY_0_8_0") {
          // Simulate faulty new version corrupting/mutating SQLite before failing health check
          const badDb = new DatabaseSync(profile.paths.dbPath);
          badDb.prepare("UPDATE kv SET v = 'corrupted-by-faulty-v080' WHERE k = 'state'").run();
          badDb.close();
        }
      },
      stop: async (target) => {
        serviceEvents.push(`stop:${target}`);
      },
      start: async (target) => {
        serviceEvents.push(`start:${target}`);
      },
    };

    const mockFetch: typeof fetch = async (input) => {
      const url = String(input);
      if (url.endsWith("/api/v1/health")) {
        if (bootedMarker === "FAULTY_0_8_0") {
          return new Response("503 Service Crashed On Boot", { status: 503 });
        }
        return Response.json({
          ok: true,
          version: "0.7.5",
          pid: process.pid,
          uptimeMs: 250,
          timestamp: Date.now(),
          profile: "work",
          nodes: { total: 1, online: 1, onlineIds: ["node-work-local"] },
        });
      }
      return new Response("not found", { status: 404 });
    };

    const reportUpdates: Array<{ status: string; summaryMd?: string | null }> = [];

    const result = await executeLifecycleOperation({
      operationId: "lcr_rollbacktest1",
      action: "upgrade",
      profile,
      fromVersion: "0.7.5",
      fromLocal: faultyNewDir,
      installDir,
      healthTimeoutSec: 1,
      pollIntervalMs: 50,
      fetchImpl: mockFetch,
      serviceController,
      onReportUpdate: (u) => {
        reportUpdates.push({ status: u.status, summaryMd: u.summaryMd });
      },
    });

    expect(result.ok).toBe(false);
    expect(result.status).toBe("rolled_back");
    expect(result.phase).toBe("rolled_back");
    expect(result.rolledBack).toBe(true);
    expect(result.rollbackVerified).toBe(true);
    expect(result.currentVersion).toBe("0.7.5");
    expect(result.summaryMd).toContain("Auto-rollback triggered");
    expect(result.summaryMd).toContain("HTTP 503");

    // Service controller sequence: restart (faulty) -> stop (faulty) -> restart (restored)
    expect(serviceEvents).toEqual(["restart:all", "stop:all", "restart:all"]);

    // Active installation restored to exact pre-upgrade 0.7.5 content!
    expect(readFileSync(join(installDir, "apps", "hub", "dist", "marker.txt"), "utf-8")).toBe(
      "GOOD_0_7_5",
    );

    // SQLite DB restored cleanly to pre-upgrade snapshot!
    const verifyDb = new DatabaseSync(profile.paths.dbPath);
    const kvRow = verifyDb.prepare("SELECT v FROM kv WHERE k = 'state'").get() as { v: string };
    verifyDb.close();
    expect(kvRow.v).toBe("pre-upgrade");

    // Status file and report callback recorded rolled_back
    const statusJson = readLifecycleStatusFile(profile.paths.logsDir, "lcr_rollbacktest1");
    expect(statusJson?.phase).toBe("rolled_back");
    expect(statusJson?.rolledBack).toBe(true);
    expect(statusJson?.rollbackVerified).toBe(true);
    expect(reportUpdates.at(-1)?.status).toBe("rolled_back");
  });

  it("spawns a real detached child process redirecting stdio to profile log file without leaking env secrets", async () => {
    const workDir = makeTempDir("nous-detached-spawn-");
    const logsDir = join(workDir, "logs");
    const scriptPath = join(workDir, "echo-runner.mjs");
    writeFileSync(
      scriptPath,
      [
        'console.log("DETACHED_OK:" + process.argv.slice(2).join(","));',
        'console.log("SECRET_LEAK:" + String(process.env.NOUS_API_TOKEN ?? "CLEAN"));',
      ].join("\n"),
      "utf-8",
    );

    const logPath = lifecycleLogFilePath(logsDir, "lcr_detached_real1");
    const prevToken = process.env.NOUS_API_TOKEN;
    process.env.NOUS_API_TOKEN = "nous_should_not_leak_to_detached";
    let spawnedPid: number | undefined;
    try {
      const spawned = spawnDetachedLifecycleProcess({
        operationId: "lcr_detached_real1",
        cliEntry: scriptPath,
        args: ["--flag", "ok"],
        logPath,
        cwd: workDir,
      });
      spawnedPid = spawned.pid;
      expect(spawned.logPath).toBe(logPath);
      expect(spawned.strategy).toBeTruthy();

      const deadline = Date.now() + 5_000;
      let logContent = "";
      while (Date.now() < deadline) {
        if (existsSync(logPath)) {
          logContent = readFileSync(logPath, "utf-8");
          if (logContent.includes("DETACHED_OK:--flag,ok") && logContent.includes("SECRET_LEAK:")) {
            break;
          }
        }
        await new Promise((r) => setTimeout(r, 40));
      }
      expect(logContent).toContain("DETACHED_OK:--flag,ok");
      expect(logContent).toContain("SECRET_LEAK:CLEAN");
      expect(logContent).not.toContain("nous_should_not_leak_to_detached");
    } finally {
      if (prevToken === undefined) {
        delete process.env.NOUS_API_TOKEN;
      } else {
        process.env.NOUS_API_TOKEN = prevToken;
      }
      // On Windows, a freshly detached child can still hold its cwd/log handle open briefly
      // after stdout flushes; wait for PID exit before afterEach tears down the temp directory.
      const exited = await waitForPidExit(spawnedPid, 3_000);
      if (!exited && spawnedPid && spawnedPid > 0) {
        try {
          process.kill(spawnedPid);
        } catch {
          // Process may have exited concurrently
        }
        await waitForPidExit(spawnedPid, 1_000);
      }
    }
  });

  it("strips Hub/IM/Git secrets from systemctl subprocess env in probeLinuxUserSystemdAvailable()", () => {
    if (process.platform !== "linux") return;

    const fakeBinDir = makeTempDir("nous-systemd-env-");
    const envDumpPath = join(fakeBinDir, "systemctl-env.json");
    const systemdRunPath = join(fakeBinDir, "systemd-run");
    const systemctlPath = join(fakeBinDir, "systemctl");

    writeFileSync(systemdRunPath, "#!/usr/bin/env bash\nexit 0\n", "utf-8");
    writeFileSync(
      systemctlPath,
      `#!/usr/bin/env bash\nexec "${process.execPath}" -e 'require("node:fs").writeFileSync(${JSON.stringify(envDumpPath)}, JSON.stringify(process.env)); console.log("running");'\n`,
      "utf-8",
    );
    chmodSync(systemdRunPath, 0o755);
    chmodSync(systemctlPath, 0o755);

    const prevPath = process.env.PATH;
    const savedSecrets: Record<string, string | undefined> = {
      FEISHU_APP_SECRET: process.env.FEISHU_APP_SECRET,
      TELEGRAM_BOT_TOKEN: process.env.TELEGRAM_BOT_TOKEN,
      GITHUB_TOKEN: process.env.GITHUB_TOKEN,
      NOUS_API_TOKEN: process.env.NOUS_API_TOKEN,
    };
    process.env.PATH = `${fakeBinDir}${delimiter}${prevPath ?? ""}`;
    process.env.FEISHU_APP_SECRET = "feishu-secret-should-not-leak";
    process.env.TELEGRAM_BOT_TOKEN = "tg-token-should-not-leak";
    process.env.GITHUB_TOKEN = "ghp_secret_should_not_leak";
    process.env.NOUS_API_TOKEN = "nous_secret_should_not_leak";

    try {
      expect(probeLinuxUserSystemdAvailable()).toBe(true);
      const dumpedEnv = JSON.parse(readFileSync(envDumpPath, "utf-8")) as Record<string, string>;
      expect(dumpedEnv.FEISHU_APP_SECRET).toBeUndefined();
      expect(dumpedEnv.TELEGRAM_BOT_TOKEN).toBeUndefined();
      expect(dumpedEnv.GITHUB_TOKEN).toBeUndefined();
      expect(dumpedEnv.NOUS_API_TOKEN).toBeUndefined();
      expect(dumpedEnv.PATH).toBeTruthy();
    } finally {
      if (prevPath === undefined) delete process.env.PATH;
      else process.env.PATH = prevPath;
      for (const [k, v] of Object.entries(savedSecrets)) {
        if (v === undefined) delete process.env[k];
        else process.env[k] = v;
      }
    }
  });
});
