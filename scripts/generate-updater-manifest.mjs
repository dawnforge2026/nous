#!/usr/bin/env node
/**
 * Generates Tauri v2 `latest.json` updater manifest from signed 3-OS release artifacts.
 *
 * Usage:
 *   node scripts/generate-updater-manifest.mjs \
 *     --dir all-artifacts \
 *     --tag v0.5.1 \
 *     --repo dawnforge2026/nous \
 *     --out all-artifacts/latest.json \
 *     [--require-all]
 */
import { existsSync, readdirSync, readFileSync, writeFileSync } from "node:fs";
import { basename, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";

function parseArgs(argv) {
  const args = {
    dir: "all-artifacts",
    tag: "",
    repo: process.env.GITHUB_REPOSITORY ?? "dawnforge2026/nous",
    out: "",
    notes: "",
    requireAll: false,
  };
  for (let i = 0; i < argv.length; i += 1) {
    const a = argv[i];
    if (a === "--dir") args.dir = argv[++i] ?? args.dir;
    else if (a === "--tag") args.tag = argv[++i] ?? "";
    else if (a === "--repo") args.repo = argv[++i] ?? args.repo;
    else if (a === "--out") args.out = argv[++i] ?? "";
    else if (a === "--notes") args.notes = argv[++i] ?? "";
    else if (a === "--require-all") args.requireAll = true;
  }
  if (!args.tag) {
    throw new Error("Missing required --tag argument (e.g. --tag v0.5.1)");
  }
  if (!args.out) {
    args.out = join(args.dir, "latest.json");
  }
  return args;
}

export function buildUpdaterManifest({ dir, tag, repo, notes, pubDate = new Date().toISOString(), requireAll = false }) {
  const absDir = resolve(dir);
  const files = readdirSync(absDir);
  const version = tag.replace(/^v/i, "");
  const baseDownloadUrl = `https://github.com/${repo}/releases/download/${encodeURIComponent(tag)}`;

  const pickSignedArtifact = (matchers) => {
    for (const matcher of matchers) {
      const candidate = files.find((f) => matcher(f) && !f.endsWith(".sig") && files.includes(`${f}.sig`));
      if (candidate) {
        const sigPath = join(absDir, `${candidate}.sig`);
        if (!existsSync(sigPath)) continue;
        const signature = readFileSync(sigPath, "utf-8").trim();
        if (!signature) continue;
        return {
          file: candidate,
          signature,
          url: `${baseDownloadUrl}/${encodeURIComponent(basename(candidate))}`,
        };
      }
    }
    return null;
  };

  const targetDefs = {
    "darwin-aarch64": [(f) => f === "Nous_macos-arm64.app.tar.gz"],
    "darwin-x86_64": [(f) => f === "Nous_macos-x64.app.tar.gz"],
    "windows-x86_64": [
      (f) => /-setup\.exe$/i.test(f),
      (f) => /\.msi$/i.test(f),
    ],
    "linux-x86_64": [(f) => /\.AppImage$/i.test(f)],
  };

  const platforms = {};
  const missing = [];

  for (const [platformKey, matchers] of Object.entries(targetDefs)) {
    const picked = pickSignedArtifact(matchers);
    if (picked) {
      platforms[platformKey] = {
        signature: picked.signature,
        url: picked.url,
      };
    } else {
      missing.push(platformKey);
    }
  }

  if (requireAll && missing.length > 0) {
    throw new Error(
      `Missing signed Tauri updater artifacts for platform(s): ${missing.join(", ")} in ${absDir}. Found files: ${files.join(", ")}`,
    );
  }

  return {
    version,
    notes: notes || `Nous ${tag} — macOS · Windows · Linux Release`,
    pub_date: pubDate,
    platforms,
  };
}

// Run as CLI when executed directly
const isDirectRun =
  Boolean(process.argv[1]) && resolve(process.argv[1]) === resolve(fileURLToPath(import.meta.url));

if (isDirectRun) {
  const args = parseArgs(process.argv.slice(2));
  const manifest = buildUpdaterManifest(args);
  writeFileSync(resolve(args.out), `${JSON.stringify(manifest, null, 2)}\n`, "utf-8");
  console.log(
    `Generated Tauri updater manifest ${args.out} for v${manifest.version} with platforms: ${Object.keys(manifest.platforms).join(", ")}`,
  );
}
