import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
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
import { ensureManagedNpmToolsManifest } from "./doctor.js";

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
  it("generates --prefix <toolsDir> --save for Linux ~/.nous/tools packages (codex, claude-agent-acp, codex-acp)", () => {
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
      command: `npm install --prefix ${linuxTools} --save @openai/codex@latest`,
      execCommand: "/usr/bin/npm",
      execArgs: ["install", "--prefix", linuxTools, "--save", "@openai/codex@latest"],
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
      command: `npm install --prefix ${linuxTools} --save @agentclientprotocol/claude-agent-acp@latest`,
      execCommand: "/usr/bin/npm",
      execArgs: [
        "install",
        "--prefix",
        linuxTools,
        "--save",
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
      command: `npm install --prefix ${linuxTools} --save @agentclientprotocol/codex-acp@latest`,
      execCommand: "/usr/bin/npm",
      execArgs: [
        "install",
        "--prefix",
        linuxTools,
        "--save",
        "@agentclientprotocol/codex-acp@latest",
      ],
    });
  });

  it("generates --prefix <toolsDir> --save for macOS ~/.nous/tools and custom npmToolsDir", () => {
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
      command: `npm install --prefix ${macTools} --save @openai/codex@latest`,
      execCommand: "/opt/homebrew/bin/npm",
      execArgs: ["install", "--prefix", macTools, "--save", "@openai/codex@latest"],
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
      command: `npm install --prefix ${customDir} --save @agentclientprotocol/codex-acp@latest`,
      execArgs: [
        "install",
        "--prefix",
        customDir,
        "--save",
        "@agentclientprotocol/codex-acp@latest",
      ],
    });
  });

  it("generates --prefix <toolsDir> --save and safely unwraps Windows npm.cmd shim for Windows ~/.nous/tools", () => {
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
      command: `npm install --prefix ${winTools} --save @openai/codex@latest`,
      execCommand: process.execPath,
      execArgs: [npmCliJs, "install", "--prefix", winTools, "--save", "@openai/codex@latest"],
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
      command: `npm install --prefix ${winTools} --save @agentclientprotocol/claude-agent-acp@latest`,
      execCommand: process.execPath,
      execArgs: [
        npmCliJs,
        "install",
        "--prefix",
        winTools,
        "--save",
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

  it("ensureManagedNpmToolsManifest creates package.json with all installed managed tools and preserves existing dependencies on re-run", () => {
    const toolsDir = makeTempDir("nous-manifest-reconcile-");
    const seedPkg = (pkgName: string, version: string) => {
      const dir = join(toolsDir, "node_modules", ...pkgName.split("/"));
      mkdirSync(dir, { recursive: true });
      writeFileSync(join(dir, "package.json"), JSON.stringify({ name: pkgName, version }), "utf-8");
    };

    seedPkg("@openai/codex", "0.119.0");
    seedPkg("@agentclientprotocol/claude-agent-acp", "0.21.0");
    seedPkg("@agentclientprotocol/codex-acp", "0.10.0");
    seedPkg("agent-browser", "0.22.0");
    // Transitive/unknown package should NOT pollute managed dependencies
    seedPkg("some-transitive-dep", "1.2.3");

    expect(existsSync(join(toolsDir, "package.json"))).toBe(false);

    const first = ensureManagedNpmToolsManifest(toolsDir);
    expect(existsSync(first.manifestPath)).toBe(true);
    expect(first.dependencies).toEqual({
      "@agentclientprotocol/claude-agent-acp": "0.21.0",
      "@agentclientprotocol/codex-acp": "0.10.0",
      "@openai/codex": "0.119.0",
      "agent-browser": "0.22.0",
    });
    expect(first.dependencies["some-transitive-dep"]).toBeUndefined();

    const written = JSON.parse(readFileSync(join(toolsDir, "package.json"), "utf-8")) as {
      name: string;
      private: boolean;
      dependencies: Record<string, string>;
    };
    expect(written.name).toBe("nous-managed-tools");
    expect(written.private).toBe(true);
    expect(written.dependencies).toEqual(first.dependencies);

    // Preserve user/existing dependencies and add newly installed managed packages on re-run
    written.dependencies["custom-user-tool"] = "^2.0.0";
    written.dependencies["@openai/codex"] = "^0.120.0";
    writeFileSync(join(toolsDir, "package.json"), JSON.stringify(written, null, 2), "utf-8");
    seedPkg("@anthropic-ai/sandbox-runtime", "0.0.44");

    const second = ensureManagedNpmToolsManifest(toolsDir);
    expect(second.dependencies).toEqual({
      "@agentclientprotocol/claude-agent-acp": "0.21.0",
      "@agentclientprotocol/codex-acp": "0.10.0",
      "@anthropic-ai/sandbox-runtime": "0.0.44",
      "@openai/codex": "^0.120.0",
      "agent-browser": "0.22.0",
      "custom-user-tool": "^2.0.0",
    });
    expect(second.addedPackages).toEqual(["@anthropic-ai/sandbox-runtime"]);
  });

  it("runLocalCliUpdate reconciles package.json BEFORE executing npm --prefix --save so sibling managed packages are never pruned", async () => {
    const toolsDir = makeTempDir("nous-managed-codex-update-");
    const binDir = join(toolsDir, "node_modules", ".bin");
    const codexPkgDir = join(toolsDir, "node_modules", "@openai", "codex");
    const codexBinFile = join(binDir, "codex");
    const codexRealFile = join(codexPkgDir, "bin", "codex.js");
    const claudeAcpDir = join(toolsDir, "node_modules", "@agentclientprotocol", "claude-agent-acp");
    const codexAcpDir = join(toolsDir, "node_modules", "@agentclientprotocol", "codex-acp");

    mkdirSync(join(codexPkgDir, "bin"), { recursive: true });
    mkdirSync(binDir, { recursive: true });
    mkdirSync(claudeAcpDir, { recursive: true });
    mkdirSync(codexAcpDir, { recursive: true });
    writeFileSync(codexBinFile, "#!/bin/sh\necho 0.119.0\n");
    writeFileSync(codexRealFile, "console.log('0.119.0');\n");
    writeFileSync(join(codexPkgDir, "package.json"), JSON.stringify({ name: "@openai/codex", version: "0.119.0" }));
    writeFileSync(
      join(claudeAcpDir, "package.json"),
      JSON.stringify({ name: "@agentclientprotocol/claude-agent-acp", version: "0.21.0" }),
    );
    writeFileSync(
      join(codexAcpDir, "package.json"),
      JSON.stringify({ name: "@agentclientprotocol/codex-acp", version: "0.10.0" }),
    );

    // Initially NO package.json (legacy --no-save layout)
    expect(existsSync(join(toolsDir, "package.json"))).toBe(false);

    const cache = new CliVersionProbeCache();
    let codexVersion = "0.119.0";
    let manifestDepsSeenInsideExecCli: Record<string, string> | null = null;
    const invokedCommands: Array<{ bin: string; args: string[] }> = [];

    const updateRes = await runLocalCliUpdate({
      cli: "codex",
      cache,
      npmToolsDir: toolsDir,
      platform: "linux",
      arch: "x64",
      lookupExecutable: (name) => {
        if (name === "codex") return codexBinFile;
        if (name === "npm") return "/usr/bin/npm";
        return null;
      },
      resolveRealPath: (p) => (p === codexBinFile ? codexRealFile : p),
      statFile: () => ({ mtimeMs: codexVersion === "0.119.0" ? 100 : 200, size: 64 }),
      checkWritable: () => true,
      readNpmPackage: () => null,
      execCli: async (bin, args) => {
        if (args[0] === "--version") {
          return { stdout: `codex-cli ${codexVersion}\n`, stderr: "", exitCode: 0 };
        }
        invokedCommands.push({ bin, args });
        // package.json MUST ALREADY exist and declare all sibling managed tools BEFORE npm runs!
        expect(existsSync(join(toolsDir, "package.json"))).toBe(true);
        const pkg = JSON.parse(readFileSync(join(toolsDir, "package.json"), "utf-8")) as {
          dependencies: Record<string, string>;
        };
        manifestDepsSeenInsideExecCli = pkg.dependencies;
        codexVersion = "0.128.0";
        return { stdout: "changed 1 package", stderr: "", exitCode: 0 };
      },
    });

    expect(manifestDepsSeenInsideExecCli).toEqual({
      "@agentclientprotocol/claude-agent-acp": "0.21.0",
      "@agentclientprotocol/codex-acp": "0.10.0",
      "@openai/codex": "0.119.0",
    });
    expect(invokedCommands).toEqual([
      {
        bin: "/usr/bin/npm",
        args: ["install", "--prefix", toolsDir, "--save", "@openai/codex@latest"],
      },
    ]);
    expect(invokedCommands[0]?.args).not.toContain("--no-save");
    expect(updateRes.ok).toBe(true);
    expect(updateRes.verified).toBe(true);
    expect(updateRes.previousVersion).toBe("0.119.0");
    expect(updateRes.newVersion).toBe("0.128.0");
  });

  it("runLocalCliUpdate updates managed npmToolsDir ACP adapter via --prefix --save and observes updated version on re-probe", async () => {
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
      `npm install --prefix ${toolsDir} --save @agentclientprotocol/codex-acp@latest`,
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
          "--save",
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
