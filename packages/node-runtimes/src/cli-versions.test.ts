import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import {
  buildCliUpdatePlan,
  CliVersionProbeCache,
  detectManagedNpmPrefix,
  probeLocalCliVersions,
  runLocalCliUpdate,
} from "./cli-versions.js";

const tempDirs: string[] = [];
function makeTempDir(prefix: string): string {
  const dir = mkdtempSync(join(tmpdir(), prefix));
  tempDirs.push(dir);
  return dir;
}

afterEach(() => {
  while (tempDirs.length > 0) {
    rmSync(tempDirs.pop()!, { recursive: true, force: true });
  }
});

describe("cli-versions: managed ~/.nous/tools npm prefix vs global npm update plans", () => {
  it("generates --prefix <toolsDir> --no-save for Linux ~/.nous/tools packages (codex, claude-agent-acp, codex-acp)", () => {
    const linuxTools = "/home/dev/.nous/tools";
    const lookupNpm = (name: string) => (name === "npm" ? "/usr/bin/npm" : null);

    const codexPlan = buildCliUpdatePlan({
      cliId: "codex",
      installSource: "npm_global",
      installedVersion: "0.125.0",
      binaryPath: `${linuxTools}/node_modules/.bin/codex`,
      realPath: `${linuxTools}/node_modules/@openai/codex/bin/codex.js`,
      writable: true,
      platform: "linux",
      lookupExecutable: lookupNpm,
    });
    expect(codexPlan).toEqual({
      runnable: true,
      command: `npm install --prefix ${linuxTools} --no-save @openai/codex@latest`,
      execCommand: "/usr/bin/npm",
      execArgs: ["install", "--prefix", linuxTools, "--no-save", "@openai/codex@latest"],
    });

    const claudeAcpPlan = buildCliUpdatePlan({
      cliId: "claude-agent-acp",
      installSource: "acp_package",
      installedVersion: "0.21.0",
      binaryPath: `${linuxTools}/node_modules/@agentclientprotocol/claude-agent-acp`,
      realPath: `${linuxTools}/node_modules/@agentclientprotocol/claude-agent-acp`,
      writable: true,
      platform: "linux",
      lookupExecutable: lookupNpm,
    });
    expect(claudeAcpPlan).toEqual({
      runnable: true,
      command: `npm install --prefix ${linuxTools} --no-save @agentclientprotocol/claude-agent-acp@latest`,
      execCommand: "/usr/bin/npm",
      execArgs: [
        "install",
        "--prefix",
        linuxTools,
        "--no-save",
        "@agentclientprotocol/claude-agent-acp@latest",
      ],
    });

    const codexAcpPlan = buildCliUpdatePlan({
      cliId: "codex-acp",
      installSource: "acp_package",
      installedVersion: "0.10.0",
      binaryPath: `${linuxTools}/node_modules/@agentclientprotocol/codex-acp`,
      realPath: `${linuxTools}/node_modules/@agentclientprotocol/codex-acp`,
      writable: true,
      platform: "linux",
      lookupExecutable: lookupNpm,
    });
    expect(codexAcpPlan).toEqual({
      runnable: true,
      command: `npm install --prefix ${linuxTools} --no-save @agentclientprotocol/codex-acp@latest`,
      execCommand: "/usr/bin/npm",
      execArgs: [
        "install",
        "--prefix",
        linuxTools,
        "--no-save",
        "@agentclientprotocol/codex-acp@latest",
      ],
    });
  });

  it("generates --prefix <toolsDir> --no-save for macOS ~/.nous/tools and custom npmToolsDir", () => {
    const macTools = "/Users/alice/.nous/tools";
    const lookupNpm = (name: string) => (name === "npm" ? "/opt/homebrew/bin/npm" : null);

    const macCodex = buildCliUpdatePlan({
      cliId: "codex",
      installSource: "npm_global",
      installedVersion: "0.125.0",
      binaryPath: `${macTools}/node_modules/.bin/codex`,
      realPath: `${macTools}/node_modules/@openai/codex/bin/codex.js`,
      writable: true,
      platform: "darwin",
      lookupExecutable: lookupNpm,
    });
    expect(macCodex).toMatchObject({
      runnable: true,
      command: `npm install --prefix ${macTools} --no-save @openai/codex@latest`,
      execCommand: "/opt/homebrew/bin/npm",
      execArgs: ["install", "--prefix", macTools, "--no-save", "@openai/codex@latest"],
    });

    // Custom npmToolsDir (outside ~/.nous/tools)
    const customDir = "/srv/custom-agent-tools";
    const customAcp = buildCliUpdatePlan({
      cliId: "codex-acp",
      installSource: "acp_package",
      installedVersion: "0.10.0",
      binaryPath: `${customDir}/node_modules/@agentclientprotocol/codex-acp`,
      realPath: `${customDir}/node_modules/@agentclientprotocol/codex-acp`,
      npmToolsDir: customDir,
      writable: true,
      platform: "darwin",
      lookupExecutable: lookupNpm,
    });
    expect(customAcp).toMatchObject({
      runnable: true,
      command: `npm install --prefix ${customDir} --no-save @agentclientprotocol/codex-acp@latest`,
      execArgs: [
        "install",
        "--prefix",
        customDir,
        "--no-save",
        "@agentclientprotocol/codex-acp@latest",
      ],
    });
  });

  it("generates --prefix <toolsDir> --no-save and safely unwraps Windows npm.cmd shim for Windows ~/.nous/tools", () => {
    const winTools = "C:\\Users\\dev\\.nous\\tools";
    const winShimDir = makeTempDir("nous-win-managed-npm-");
    const npmCliDir = join(winShimDir, "node_modules", "npm", "bin");
    mkdirSync(npmCliDir, { recursive: true });
    const npmCliJs = join(npmCliDir, "npm-cli.js");
    writeFileSync(npmCliJs, "console.log('npm');\n");
    const winNpmCmd = join(winShimDir, "npm.cmd");
    writeFileSync(
      winNpmCmd,
      `@ECHO OFF\r\nSET "NPM_CLI_JS=%~dp0\\node_modules\\npm\\bin\\npm-cli.js"\r\n"%NODE_EXE%" "%NPM_CLI_JS%" %*\r\n`,
    );

    const winCodex = buildCliUpdatePlan({
      cliId: "codex",
      installSource: "npm_global",
      installedVersion: "0.125.0",
      binaryPath: `${winTools}\\node_modules\\.bin\\codex.cmd`,
      realPath: `${winTools}\\node_modules\\@openai\\codex\\bin\\codex.js`,
      writable: true,
      platform: "win32",
      lookupExecutable: (name) => (name === "npm" ? winNpmCmd : null),
    });
    expect(winCodex).toEqual({
      runnable: true,
      command: `npm install --prefix ${winTools} --no-save @openai/codex@latest`,
      execCommand: process.execPath,
      execArgs: [npmCliJs, "install", "--prefix", winTools, "--no-save", "@openai/codex@latest"],
    });

    const winClaudeAcp = buildCliUpdatePlan({
      cliId: "claude-agent-acp",
      installSource: "acp_package",
      installedVersion: "0.21.0",
      binaryPath: `${winTools}\\node_modules\\@agentclientprotocol\\claude-agent-acp`,
      realPath: `${winTools}\\node_modules\\@agentclientprotocol\\claude-agent-acp`,
      writable: true,
      platform: "win32",
      lookupExecutable: (name) => (name === "npm" ? winNpmCmd : null),
    });
    expect(winClaudeAcp).toEqual({
      runnable: true,
      command: `npm install --prefix ${winTools} --no-save @agentclientprotocol/claude-agent-acp@latest`,
      execCommand: process.execPath,
      execArgs: [
        npmCliJs,
        "install",
        "--prefix",
        winTools,
        "--no-save",
        "@agentclientprotocol/claude-agent-acp@latest",
      ],
    });
  });

  it("keeps npm install -g for genuine global npm directories across Linux, macOS, and Windows", () => {
    const cases: Array<{
      label: string;
      platform: "linux" | "darwin" | "win32";
      binaryPath: string;
      realPath: string;
      npmBin: string;
    }> = [
      {
        label: "Linux /usr/local/lib/node_modules",
        platform: "linux",
        binaryPath: "/usr/local/bin/codex",
        realPath: "/usr/local/lib/node_modules/@openai/codex/bin/codex.js",
        npmBin: "/usr/local/bin/npm",
      },
      {
        label: "Linux ~/.nvm/.../lib/node_modules",
        platform: "linux",
        binaryPath: "/home/dev/.nvm/versions/node/v22.14.0/bin/codex",
        realPath: "/home/dev/.nvm/versions/node/v22.14.0/lib/node_modules/@openai/codex/bin/codex.js",
        npmBin: "/home/dev/.nvm/versions/node/v22.14.0/bin/npm",
      },
      {
        label: "macOS /opt/homebrew/lib/node_modules",
        platform: "darwin",
        binaryPath: "/opt/homebrew/bin/codex",
        realPath: "/opt/homebrew/lib/node_modules/@openai/codex/bin/codex.js",
        npmBin: "/opt/homebrew/bin/npm",
      },
      {
        label: "Windows AppData\\Roaming\\npm\\node_modules",
        platform: "win32",
        binaryPath: "C:\\Users\\dev\\AppData\\Roaming\\npm\\codex.cmd",
        realPath: "C:\\Users\\dev\\AppData\\Roaming\\npm\\node_modules\\@openai\\codex\\bin\\codex.exe",
        npmBin: "C:\\Program Files\\nodejs\\npm.exe",
      },
    ];

    for (const c of cases) {
      expect(
        detectManagedNpmPrefix({ binaryPath: c.binaryPath, realPath: c.realPath }),
        c.label,
      ).toBeNull();
      const plan = buildCliUpdatePlan({
        cliId: "codex",
        installSource: "npm_global",
        installedVersion: "0.125.0",
        binaryPath: c.binaryPath,
        realPath: c.realPath,
        writable: true,
        platform: c.platform,
        lookupExecutable: (name) => (name === "npm" ? c.npmBin : null),
      });
      expect(plan, c.label).toEqual({
        runnable: true,
        command: "npm install -g @openai/codex@latest",
        execCommand: c.npmBin,
        execArgs: ["install", "-g", "@openai/codex@latest"],
      });
    }
  });

  it("runLocalCliUpdate updates managed npmToolsDir via --prefix --no-save and observes updated version on re-probe", async () => {
    const toolsDir = makeTempDir("nous-managed-tools-e2e-");
    const codexAcpDir = join(toolsDir, "node_modules", "@agentclientprotocol", "codex-acp");
    mkdirSync(codexAcpDir, { recursive: true });
    writeFileSync(join(codexAcpDir, "package.json"), JSON.stringify({ version: "0.10.0" }));

    const cache = new CliVersionProbeCache();
    const invokedCommands: Array<{ bin: string; args: string[] }> = [];

    const initialReport = await probeLocalCliVersions({
      force: true,
      cache,
      npmToolsDir: toolsDir,
      platform: "linux",
      arch: "x64",
      lookupExecutable: (name) => (name === "npm" ? "/usr/bin/npm" : null),
      checkWritable: () => true,
      readNpmPackage: (pkg) =>
        pkg === "@agentclientprotocol/codex-acp"
          ? { version: "0.10.0", path: codexAcpDir }
          : null,
    });
    const entry = initialReport.entries.find((e) => e.id === "codex-acp");
    expect(entry?.updatePlan?.command).toBe(
      `npm install --prefix ${toolsDir} --no-save @agentclientprotocol/codex-acp@latest`,
    );

    let currentPkgVersion = "0.10.0";
    const updateRes = await runLocalCliUpdate({
      cli: "codex-acp",
      cache,
      npmToolsDir: toolsDir,
      platform: "linux",
      arch: "x64",
      lookupExecutable: (name) => (name === "npm" ? "/usr/bin/npm" : null),
      checkWritable: () => true,
      readNpmPackage: (pkg) =>
        pkg === "@agentclientprotocol/codex-acp"
          ? { version: currentPkgVersion, path: codexAcpDir }
          : null,
      execCli: async (bin, args) => {
        invokedCommands.push({ bin, args });
        currentPkgVersion = "0.11.0";
        return { stdout: "added 1 package", stderr: "", exitCode: 0 };
      },
    });

    expect(invokedCommands).toEqual([
      {
        bin: "/usr/bin/npm",
        args: [
          "install",
          "--prefix",
          toolsDir,
          "--no-save",
          "@agentclientprotocol/codex-acp@latest",
        ],
      },
    ]);
    expect(updateRes.ok).toBe(true);
    expect(updateRes.verified).toBe(true);
    expect(updateRes.previousVersion).toBe("0.10.0");
    expect(updateRes.newVersion).toBe("0.11.0");
  });
});
