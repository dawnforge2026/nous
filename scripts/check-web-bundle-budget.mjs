#!/usr/bin/env node
/**
 * Deterministic Web Critical Bundle Budget Gate (Wave 4B)
 *
 * Parses built `apps/web/dist/index.html` to find all eagerly loaded:
 *   - `<script type="module" src="...">`
 *   - `<link rel="modulepreload" href="...">`
 *   - `<link rel="stylesheet" href="...">`
 *
 * Computes exact raw + gzip sizes and enforces:
 *   1. Total critical initial gzipped payload <= 320 KB (default; override with --max-kb)
 *   2. Heavy lazy chunks (`vendor-markdown`, `vendor-codemirror`, `vendor-diff`) are
 *      NEVER eagerly referenced in `index.html` `<script>` or `<link rel="modulepreload">` tags.
 */

import { existsSync, readFileSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { gzipSync } from "node:zlib";

export const DEFAULT_MAX_CRITICAL_GZIP_BYTES = 320 * 1024;
export const DEFAULT_FORBIDDEN_EAGER_CHUNKS = Object.freeze([
  "vendor-markdown",
  "vendor-codemirror",
  "vendor-diff",
]);

function readHtmlAttr(tagSource, attrName) {
  const re = new RegExp(`\\b${attrName}\\s*=\\s*(?:"([^"]*)"|'([^']*)'|([^\\s>]+))`, "i");
  const match = tagSource.match(re);
  if (!match) return null;
  return (match[1] ?? match[2] ?? match[3] ?? "").trim();
}

function isLocalAssetPath(ref) {
  if (!ref) return false;
  if (/^(?:https?:|data:|blob:|\/\/)/i.test(ref)) return false;
  return true;
}

/**
 * Extracts all eagerly loaded critical asset references from `index.html`.
 */
export function parseCriticalAssetsFromHtml(html) {
  const found = [];
  const seen = new Set();

  // 1. <script ... type="module" ... src="...">
  for (const match of html.matchAll(/<script\b[^>]*>/gi)) {
    const tag = match[0];
    const type = (readHtmlAttr(tag, "type") ?? "").toLowerCase();
    const src = readHtmlAttr(tag, "src");
    if (type !== "module" || !src || !isLocalAssetPath(src)) continue;
    const cleanRef = src.split(/[?#]/)[0];
    const key = `script:${cleanRef}`;
    if (seen.has(key)) continue;
    seen.add(key);
    found.push({ kind: "script", ref: cleanRef });
  }

  // 2. <link ... rel="modulepreload"|"stylesheet" ... href="...">
  for (const match of html.matchAll(/<link\b[^>]*>/gi)) {
    const tag = match[0];
    const relTokens = (readHtmlAttr(tag, "rel") ?? "")
      .toLowerCase()
      .split(/\s+/)
      .filter(Boolean);
    const href = readHtmlAttr(tag, "href");
    if (!href || !isLocalAssetPath(href)) continue;
    let kind = null;
    if (relTokens.includes("modulepreload")) {
      kind = "modulepreload";
    } else if (relTokens.includes("stylesheet")) {
      kind = "stylesheet";
    }
    if (!kind) continue;
    const cleanRef = href.split(/[?#]/)[0];
    const key = `${kind}:${cleanRef}`;
    if (seen.has(key)) continue;
    seen.add(key);
    found.push({ kind, ref: cleanRef });
  }

  return found;
}

export function formatKb(bytes) {
  return `${(bytes / 1024).toFixed(2)} KB`;
}

/**
 * Analyzes a built Vite `dist` directory and evaluates all bundle budget invariants.
 */
export function analyzeWebBundleBudget(options = {}) {
  const scriptDir = dirname(fileURLToPath(import.meta.url));
  const distDir = resolve(options.distDir ?? resolve(scriptDir, "..", "apps", "web", "dist"));
  const maxCriticalGzipBytes =
    typeof options.maxCriticalGzipBytes === "number" && Number.isFinite(options.maxCriticalGzipBytes)
      ? options.maxCriticalGzipBytes
      : DEFAULT_MAX_CRITICAL_GZIP_BYTES;
  const forbiddenEagerChunks = options.forbiddenEagerChunks ?? DEFAULT_FORBIDDEN_EAGER_CHUNKS;

  const indexHtmlPath = join(distDir, "index.html");
  const errors = [];
  if (!existsSync(indexHtmlPath)) {
    errors.push(`Built index.html not found at ${indexHtmlPath}. Run pnpm --filter @nous/web build first.`);
    return {
      ok: false,
      distDir,
      indexHtmlPath,
      assets: [],
      totalRawBytes: 0,
      totalGzipBytes: 0,
      maxCriticalGzipBytes,
      forbiddenHits: [],
      missingAssets: [],
      errors,
    };
  }

  const html = readFileSync(indexHtmlPath, "utf8");
  const parsed = parseCriticalAssetsFromHtml(html);

  // Deduplicate physical files when summing payload sizes while preserving all tag occurrences for forbidden checks
  const seenFiles = new Set();
  const assets = [];
  const missingAssets = [];
  const forbiddenHits = [];
  let totalRawBytes = 0;
  let totalGzipBytes = 0;

  for (const item of parsed) {
    const normalizedRel = item.ref.replace(/^\/+/, "");

    if (item.kind === "script" || item.kind === "modulepreload") {
      for (const chunkName of forbiddenEagerChunks) {
        if (normalizedRel.includes(chunkName)) {
          forbiddenHits.push({
            kind: item.kind,
            ref: item.ref,
            chunkName,
          });
        }
      }
    }

    if (seenFiles.has(normalizedRel)) continue;
    seenFiles.add(normalizedRel);

    const absPath = resolve(distDir, normalizedRel);
    if (!existsSync(absPath)) {
      missingAssets.push(item.ref);
      continue;
    }

    const buf = readFileSync(absPath);
    const rawBytes = buf.byteLength;
    const gzipBytes = gzipSync(buf).byteLength;
    totalRawBytes += rawBytes;
    totalGzipBytes += gzipBytes;
    assets.push({
      kind: item.kind,
      ref: item.ref,
      rawBytes,
      gzipBytes,
    });
  }

  if (assets.length === 0) {
    errors.push("No critical module scripts or stylesheets found in index.html.");
  }
  if (missingAssets.length > 0) {
    errors.push(`Missing critical assets referenced by index.html: ${missingAssets.join(", ")}`);
  }
  if (forbiddenHits.length > 0) {
    const detail = forbiddenHits
      .map((hit) => `${hit.chunkName} via <${hit.kind === "script" ? "script" : 'link rel="modulepreload"'}> (${hit.ref})`)
      .join("; ");
    errors.push(`Heavy lazy chunks must NEVER be eagerly loaded on initial boot: ${detail}`);
  }
  if (totalGzipBytes > maxCriticalGzipBytes) {
    errors.push(
      `Critical initial gzipped payload (${formatKb(totalGzipBytes)}) exceeds budget (${formatKb(maxCriticalGzipBytes)}).`,
    );
  }

  return {
    ok: errors.length === 0,
    distDir,
    indexHtmlPath,
    assets,
    totalRawBytes,
    totalGzipBytes,
    maxCriticalGzipBytes,
    forbiddenHits,
    missingAssets,
    errors,
  };
}

export function formatBudgetReport(report) {
  const lines = [];
  lines.push("Nous Web Critical Initial Bundle Budget Gate");
  lines.push(`  dist:   ${report.distDir}`);
  lines.push(`  budget: <= ${formatKb(report.maxCriticalGzipBytes)} gzip`);
  if (report.assets.length > 0) {
    lines.push("  critical assets:");
    for (const asset of report.assets) {
      lines.push(
        `    - [${asset.kind.padEnd(13)}] ${asset.ref}  raw=${formatKb(asset.rawBytes)}  gzip=${formatKb(asset.gzipBytes)}`,
      );
    }
  }
  lines.push(
    `  total:  raw=${formatKb(report.totalRawBytes)}  gzip=${formatKb(report.totalGzipBytes)} (${((report.totalGzipBytes / report.maxCriticalGzipBytes) * 100).toFixed(1)}% of budget)`,
  );
  if (report.ok) {
    lines.push("  status: PASS");
  } else {
    lines.push("  status: FAIL");
    for (const err of report.errors) {
      lines.push(`  error:  ${err}`);
    }
  }
  return lines.join("\n");
}

function parseCliArgs(argv) {
  let distDir;
  let maxCriticalGzipBytes = DEFAULT_MAX_CRITICAL_GZIP_BYTES;
  let json = false;
  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i];
    if (arg === "--dist" && argv[i + 1]) {
      distDir = argv[++i];
    } else if (arg === "--max-kb" && argv[i + 1]) {
      const kb = Number(argv[++i]);
      if (Number.isFinite(kb) && kb > 0) {
        maxCriticalGzipBytes = Math.round(kb * 1024);
      }
    } else if (arg === "--json") {
      json = true;
    }
  }
  return { distDir, maxCriticalGzipBytes, json };
}

export function main(argv = process.argv.slice(2)) {
  const opts = parseCliArgs(argv);
  const report = analyzeWebBundleBudget({
    distDir: opts.distDir,
    maxCriticalGzipBytes: opts.maxCriticalGzipBytes,
  });
  if (opts.json) {
    console.log(JSON.stringify(report, null, 2));
  } else {
    console.log(formatBudgetReport(report));
  }
  return report.ok ? 0 : 1;
}

const isDirectCli =
  process.argv[1] && import.meta.url === pathToFileURL(resolve(process.argv[1])).href;
if (isDirectCli) {
  process.exit(main());
}
