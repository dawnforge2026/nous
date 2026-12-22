import { execFile, spawn } from "node:child_process";
import { mkdirSync, rmSync } from "node:fs";
import { homedir, tmpdir } from "node:os";
import { join } from "node:path";
import { promisify } from "node:util";

const execFileAsync = promisify(execFile);

function sleep(ms: number): Promise<void> {
  return new Promise((r) => setTimeout(r, ms));
}

function isAlive(pid: number): boolean {
  try {
    process.kill(pid, 0);
    return true;
  } catch {
    return false;
  }
}

export async function killProcessTree(pid: number, graceMs = 1500): Promise<void> {
  if (process.platform === "win32") {
    await execFileAsync("taskkill", ["/PID", String(pid), "/T", "/F"]).catch(() => undefined);
    return;
  }
  try {
    process.kill(-pid, "SIGTERM");
  } catch {
    return;
  }
  const deadline = Date.now() + graceMs;
  while (Date.now() < deadline && isAlive(pid)) {
    await sleep(50);
  }
  if (isAlive(pid)) {
    try {
      process.kill(-pid, "SIGKILL");
    } catch {
      // already exited
    }
  }
}

async function testProcessTreeKill() {
  const child = spawn("sh", ["-c", "sleep 120 & GPID=$!; echo GPID=$GPID; wait"], {
    detached: true,
    stdio: ["ignore", "pipe", "pipe"],
  });

  const gpid = await new Promise<number>((resolve, reject) => {
    let out = "";
    const timer = setTimeout(() => reject(new Error("Timed out waiting for GPID")), 5000);
    child.stdout.on("data", (d) => {
      out += d.toString();
      const m = out.match(/GPID=(\d+)/);
      if (m?.[1]) {
        clearTimeout(timer);
        resolve(Number(m[1]));
      }
    });
  });

  const parentPid = child.pid!;
  const beforeAlive = isAlive(parentPid) && isAlive(gpid);
  await killProcessTree(parentPid, 500);
  await sleep(150);
  const afterParentAlive = isAlive(parentPid);
  const afterGrandchildAlive = isAlive(gpid);

  return {
    ok: beforeAlive && !afterParentAlive && !afterGrandchildAlive,
    parentPid,
    grandchildPid: gpid,
    beforeAlive,
    afterParentAlive,
    afterGrandchildAlive,
  };
}

async function testHerdrCore() {
  const hcBin = join(homedir(), ".local", "bin", "hc");
  const scratchRoot = join(tmpdir(), `nous-spike2-${Date.now()}`);
  mkdirSync(scratchRoot, { recursive: true });

  const env = {
    ...process.env,
    HC_SESSION: `nous-spike-${Date.now()}`,
    XDG_CONFIG_HOME: join(scratchRoot, "config"),
    XDG_DATA_HOME: join(scratchRoot, "data"),
    XDG_RUNTIME_DIR: join(scratchRoot, "run"),
    XDG_STATE_HOME: join(scratchRoot, "state"),
  };
  mkdirSync(env.XDG_RUNTIME_DIR, { mode: 0o700, recursive: true });

  const hc = async (args: string[]) => {
    const res = await execFileAsync(hcBin, args, { env, timeout: 15000 });
    return { stdout: res.stdout.trim(), stderr: res.stderr.trim() };
  };

  try {
    const version = (await hc(["--version"])).stdout;

    // 1. Start a background PTY that emits OSC 7501 blocked status and ticks
    const runOut = await hc([
      "run",
      "--bg",
      "--name",
      "demo",
      "--",
      "sh",
      "-c",
      "echo START_PID=$$; printf '\\033]7501;state=blocked:app=nous-probe\\033\\\\'; i=0; while true; do i=$((i+1)); echo TICK_$i; sleep 1; done",
    ]);

    await sleep(1200);
    const lsBefore = await hc(["ls", "--json"]);
    const readBefore = await hc(["read", "demo", "--lines", "20"]);
    const pidMatch = readBefore.stdout.match(/START_PID=(\d+)/);
    const innerPid = pidMatch?.[1] ? Number(pidMatch[1]) : null;

    // 2. Restart herdr-core server — verify Holder keeps the PTY & process alive!
    let restartNote = "";
    try {
      const r = await hc(["server", "restart"]);
      restartNote = r.stdout || r.stderr || "restarted";
    } catch (e) {
      restartNote = String(e);
    }

    await sleep(1200);
    const lsAfter = await hc(["ls", "--json"]);
    const readAfter = await hc(["read", "demo", "--lines", "20"]);
    const innerStillAlive = innerPid ? isAlive(innerPid) : false;

    // 3. Cleanup
    await hc(["kill", "demo"]).catch(() => undefined);
    await hc(["server", "stop"]).catch(() => undefined);

    const sawOscBlocked = lsBefore.stdout.includes("blocked") || lsAfter.stdout.includes("blocked");
    const survivedRestart = innerStillAlive && readAfter.stdout.includes("START_PID=");

    return {
      ok: Boolean(innerPid) && sawOscBlocked && survivedRestart,
      version,
      innerPid,
      sawOscBlocked,
      survivedRestart,
      restartNote,
      runOut: runOut.stdout,
      lsBefore: lsBefore.stdout,
      lsAfter: lsAfter.stdout,
      readAfterSnippet: readAfter.stdout.split("\n").slice(-5),
    };
  } finally {
    await execFileAsync(hcBin, ["server", "stop"], { env, timeout: 5000 }).catch(() => undefined);
    rmSync(scratchRoot, { recursive: true, force: true });
  }
}

async function main() {
  console.log("=== SPIKE 2: herdr-core (Holder+Core + OSC 7501) & Process-Tree Kill ===");
  const ptree = await testProcessTreeKill();
  console.log(`\n[${ptree.ok ? "PASS" : "FAIL"}] Cross-platform Process-Tree Kill (zero orphans)`);
  console.log(JSON.stringify(ptree, null, 2));

  const herdr = await testHerdrCore();
  console.log(`\n[${herdr.ok ? "PASS" : "FAIL"}] herdr-core 0.1.23 (OSC 7501 + Core Restart Survival)`);
  console.log(JSON.stringify(herdr, null, 2));

  if (!ptree.ok || !herdr.ok) {
    process.exit(1);
  }
}

main().catch((err) => {
  console.error(err);
  process.exit(1);
});
