import { execFile } from "node:child_process";
import { existsSync, readFileSync } from "node:fs";
import { resolve } from "node:path";
import { promisify } from "node:util";
import type { NodeCapabilities } from "@nous/protocol";
import {
  currentArch,
  currentPlatform,
  detectOsSandboxKind,
  findExecutableOnPath,
  probeLinuxBwrapSandbox,
} from "./platform/process-tree.js";

const execFileAsync = promisify(execFile);

export interface DoctorCheckItem {
  name: string;
  status: "ok" | "warn" | "missing";
  expectedVersion?: string;
  detectedVersion?: string;
  path?: string | null;
  note?: string;
}

export interface DoctorReport {
  platform: string;
  arch: string;
  nodeVersion: string;
  osSandbox: string;
  checks: DoctorCheckItem[];
  capabilities: NodeCapabilities;
  healthy: boolean;
}

async function probeVersion(bin: string, args: string[] = ["--version"]): Promise<string | null> {
  try {
    const isWinShim = process.platform === "win32" && /\.(cmd|bat)$/i.test(bin);
    const { stdout, stderr } = await execFileAsync(bin, args, {
      timeout: 6000,
      shell: isWinShim,
    });
    return (stdout.trim() || stderr.trim()).split(/\r?\n/)[0] ?? null;
  } catch {
    return null;
  }
}

export async function runDoctor(opts: {
  manifestPath?: string;
  extraBinDirs?: string[];
} = {}): Promise<DoctorReport> {
  const extraDirs = opts.extraBinDirs ?? [];
  let manifest: {
    npmPackages?: Record<string, { version: string }>;
    standaloneBinaries?: Record<string, { version: string }>;
  } = {};

  if (opts.manifestPath && existsSync(resolve(opts.manifestPath))) {
    manifest = JSON.parse(readFileSync(resolve(opts.manifestPath), "utf-8")) as typeof manifest;
  }

  const checks: DoctorCheckItem[] = [];

  // 1. Node.js
  const nodeMajor = Number(process.versions.node.split(".")[0]);
  checks.push({
    name: "node",
    status: nodeMajor >= 22 ? "ok" : "warn",
    expectedVersion: ">=22.12.0",
    detectedVersion: process.version,
    path: process.execPath,
  });

  // 2. Git
  const gitBin = findExecutableOnPath("git", extraDirs);
  checks.push({
    name: "git",
    status: gitBin ? "ok" : "missing",
    detectedVersion: gitBin ? (await probeVersion(gitBin)) ?? undefined : undefined,
    path: gitBin,
  });

  // 3. herdr-core (hc)
  const hcBin = findExecutableOnPath("hc", extraDirs) ?? findExecutableOnPath("herdr-core", extraDirs);
  const hcExpected = manifest.standaloneBinaries?.["herdr-core"]?.version;
  const hcDetected = hcBin ? (await probeVersion(hcBin)) ?? undefined : undefined;
  checks.push({
    name: "herdr-core",
    status: hcBin ? "ok" : "warn",
    expectedVersion: hcExpected,
    detectedVersion: hcDetected,
    path: hcBin,
    note: hcBin ? undefined : "Install via https://releases.herdr.dev/core/install.sh (or install.ps1 on Windows)",
  });

  // 4. agent-browser
  const abBin = findExecutableOnPath("agent-browser", extraDirs);
  const abExpected = manifest.npmPackages?.["agent-browser"]?.version;
  checks.push({
    name: "agent-browser",
    status: abBin ? "ok" : "warn",
    expectedVersion: abExpected,
    detectedVersion: abBin ? (await probeVersion(abBin)) ?? undefined : undefined,
    path: abBin,
  });

  // 5. ACP adapters
  const acpProviders: string[] = [];
  for (const [label, binName, pkgKey] of [
    ["agy-acp", "agy", null],
    ["codex-acp", "codex-acp", "@agentclientprotocol/codex-acp"],
    ["claude-acp", "claude-agent-acp", "@agentclientprotocol/claude-agent-acp"],
  ] as const) {
    const found = findExecutableOnPath(binName, extraDirs);
    if (found) acpProviders.push(label);
    checks.push({
      name: label,
      status: found ? "ok" : "warn",
      expectedVersion: pkgKey ? manifest.npmPackages?.[pkgKey]?.version : undefined,
      detectedVersion: found ? (await probeVersion(found)) ?? undefined : undefined,
      path: found,
    });
  }

  // 6. OS Sandbox
  const osSandbox = detectOsSandboxKind();
  const linuxSandboxReason =
    process.platform === "linux" && osSandbox === "none" ? probeLinuxBwrapSandbox().reason : undefined;
  checks.push({
    name: "os-sandbox",
    status: osSandbox !== "none" ? "ok" : "warn",
    detectedVersion: osSandbox,
    note:
      osSandbox === "none"
        ? `${linuxSandboxReason ? `${linuxSandboxReason}; ` : ""}OS sandbox inactive; Hub split-authority credential isolation + ACP approval remain enforced`
        : undefined,
  });

  // 7. Chrome / Chromium
  const chromeBin =
    findExecutableOnPath("google-chrome", extraDirs) ??
    findExecutableOnPath("chromium", extraDirs) ??
    findExecutableOnPath("chromium-browser", extraDirs);
  checks.push({
    name: "chrome",
    status: chromeBin ? "ok" : "warn",
    path: chromeBin,
  });

  const healthy = checks.every((c) => c.status !== "missing");

  return {
    platform: currentPlatform(),
    arch: currentArch(),
    nodeVersion: process.version,
    osSandbox,
    checks,
    capabilities: {
      acpProviders,
      herdrCore: Boolean(hcBin),
      agentBrowser: Boolean(abBin),
      osSandbox,
      cow: process.platform === "darwin" ? "apfs" : "none",
    },
    healthy,
  };
}
