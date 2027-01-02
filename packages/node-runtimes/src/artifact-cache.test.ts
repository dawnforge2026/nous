import { createHash } from "node:crypto";
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  symlinkSync,
  utimesSync,
  writeFileSync,
} from "node:fs";
import { createServer } from "node:http";
import { tmpdir } from "node:os";
import { dirname, isAbsolute, join, relative, resolve } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import {
  buildMaterializedArtifactPath,
  materializeArtifact,
  pruneArtifactCache,
  redactArtifactUrl,
  resolveDefaultArtifactCacheDir,
  resolveSandboxFilesystemConfig,
  sanitizeArtifactFilename,
  sanitizeArtifactSegment,
} from "./index.js";

const tempDirs: string[] = [];

function makeTempDir(prefix: string): string {
  const dir = mkdtempSync(join(tmpdir(), prefix));
  tempDirs.push(dir);
  return dir;
}

afterEach(() => {
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop()!;
    rmSync(dir, { recursive: true, force: true });
  }
});

describe("Local Artifact Materializer & Cache GC", () => {
  it("resolves isolated profile cache roots and cross-platform temp fallback without hardcoding /tmp", () => {
    const root = makeTempDir("nous-art-root-");
    const workProfile = join(root, "work");
    const homeProfile = join(root, "home");

    const workCache = resolveDefaultArtifactCacheDir(workProfile);
    const homeCache = resolveDefaultArtifactCacheDir(homeProfile);
    expect(workCache).toBe(resolve(join(workProfile, "cache", "artifacts")));
    expect(homeCache).toBe(resolve(join(homeProfile, "cache", "artifacts")));
    expect(workCache).not.toBe(homeCache);

    const fallback = resolveDefaultArtifactCacheDir();
    expect(fallback).toBe(resolve(join(tmpdir(), "nous-artifact-cache")));
  });

  it("sanitizes filenames, preserves safe extensions, infers MIME extensions, and blocks POSIX/Windows traversal", () => {
    expect(sanitizeArtifactFilename("../../etc/passwd", "text/plain")).toBe("passwd.txt");
    expect(sanitizeArtifactFilename("..\\..\\Windows\\System32\\clip.MOV", "video/quicktime")).toBe(
      "clip.mov",
    );
    expect(sanitizeArtifactFilename("bug report (final)!.mp4", "video/mp4")).toBe(
      "bug_report_final.mp4",
    );
    expect(sanitizeArtifactFilename("recording_no_ext", "video/webm")).toBe(
      "recording_no_ext.webm",
    );
    expect(sanitizeArtifactFilename(undefined, "application/pdf")).toBe("file.pdf");
    expect(sanitizeArtifactSegment("CON", "fallback")).toBe("_CON");
    expect(sanitizeArtifactSegment("../..", "default")).toBe("default");

    const cacheRoot = makeTempDir("nous-art-path-");
    const built = buildMaterializedArtifactPath({
      cacheRoot,
      sessionId: "../../evil/session",
      artifactId: "..\\art:123",
      filename: "../../../secret/screen recording.MP4",
      mime: "video/mp4",
    });

    const rel = relative(resolve(cacheRoot), built.filePath);
    expect(rel.startsWith("..")).toBe(false);
    expect(isAbsolute(rel)).toBe(false);
    expect(built.safeFilename.endsWith(".mp4")).toBe(true);
    expect(built.safeFilename).not.toContain("..");
  });

  it("downloads artifacts, verifies SHA-256, hits cache on repeat calls, rejects bad digests, and redacts signed URL tokens", async () => {
    const cacheRoot = makeTempDir("nous-art-mat-");
    const payload = Buffer.from("fake-mp4-video-payload-bytes-for-testing-1234567890");
    const payloadSha = createHash("sha256").update(payload).digest("hex");
    const wrongSha = "0".repeat(64);
    let hits = 0;

    const server = createServer((req, res) => {
      hits += 1;
      if (req.url?.startsWith("/video.mp4")) {
        res.writeHead(200, {
          "content-type": "video/mp4",
          "content-length": String(payload.byteLength),
        });
        res.end(payload);
        return;
      }
      if (req.url?.startsWith("/fail")) {
        res.writeHead(403);
        res.end("forbidden");
        return;
      }
      res.writeHead(404);
      res.end();
    });
    await new Promise<void>((r) => server.listen(0, "127.0.0.1", () => r()));
    const addr = server.address() as { port: number };
    const signedToken = "super_secret_hub_sig_987654321";

    try {
      const first = await materializeArtifact({
        cacheRoot,
        sessionId: "sess_abc",
        artifact: {
          artifactId: "art_vid_1",
          mime: "video/mp4",
          byteSize: payload.byteLength,
          sha256: payloadSha,
          filename: "../../bug-repro.mp4",
          downloadUrl: `http://127.0.0.1:${addr.port}/video.mp4?token=${signedToken}`,
        },
      });

      expect(first.cacheHit).toBe(false);
      expect(first.sha256).toBe(payloadSha);
      expect(first.byteSize).toBe(payload.byteLength);
      expect(existsSync(first.localPath)).toBe(true);
      expect(readFileSync(first.localPath).equals(payload)).toBe(true);
      expect(hits).toBe(1);

      // Repeat materialization hits verified local cache without another HTTP request
      const second = await materializeArtifact({
        cacheRoot,
        sessionId: "sess_abc",
        artifact: {
          artifactId: "art_vid_1",
          mime: "video/mp4",
          byteSize: payload.byteLength,
          sha256: payloadSha,
          filename: "../../bug-repro.mp4",
          downloadUrl: `http://127.0.0.1:${addr.port}/video.mp4?token=${signedToken}`,
        },
      });
      expect(second.cacheHit).toBe(true);
      expect(second.localPath).toBe(first.localPath);
      expect(hits).toBe(1);

      // SHA-256 mismatch rejects and leaves zero temp/target files behind
      await expect(
        materializeArtifact({
          cacheRoot,
          sessionId: "sess_bad",
          artifact: {
            artifactId: "art_bad_1",
            mime: "video/mp4",
            byteSize: payload.byteLength,
            sha256: wrongSha,
            filename: "corrupt.mp4",
            downloadUrl: `http://127.0.0.1:${addr.port}/video.mp4?token=${signedToken}`,
          },
        }),
      ).rejects.toThrow(/SHA-256 verification failed/);
      const badPath = buildMaterializedArtifactPath({
        cacheRoot,
        sessionId: "sess_bad",
        artifactId: "art_bad_1",
        filename: "corrupt.mp4",
        mime: "video/mp4",
      }).filePath;
      expect(existsSync(badPath)).toBe(false);

      // HTTP failure error never leaks raw signed download token
      let caughtMsg = "";
      try {
        await materializeArtifact({
          cacheRoot,
          sessionId: "sess_err",
          artifact: {
            artifactId: "art_err_1",
            mime: "application/pdf",
            byteSize: 10,
            sha256: payloadSha,
            filename: "doc.pdf",
            downloadUrl: `http://127.0.0.1:${addr.port}/fail?token=${signedToken}`,
          },
        });
      } catch (err) {
        caughtMsg = err instanceof Error ? err.message : String(err);
      }
      expect(caughtMsg).toContain("HTTP 403");
      expect(caughtMsg).not.toContain(signedToken);

      expect(
        redactArtifactUrl(`https://hub.example.test/api/v1/artifacts/a1?token=${signedToken}&dl=1`),
      ).toBe("https://hub.example.test/api/v1/artifacts/a1?token=REDACTED&dl=1");
    } finally {
      await new Promise<void>((r) => server.close(() => r()));
    }
  });

  it("evicts expired files by TTL and oldest files by total size cap while skipping symlinks", () => {
    const cacheRoot = makeTempDir("nous-art-gc-");
    const sessOld = join(cacheRoot, "sess_old");
    const sessFresh = join(cacheRoot, "sess_fresh");
    mkdirSync(sessOld, { recursive: true });
    mkdirSync(sessFresh, { recursive: true });

    const nowMs = Date.now();
    const expiredFile = join(sessOld, "art_old-video.mp4");
    const freshOldest = join(sessFresh, "art_1-a.pdf");
    const freshNewest = join(sessFresh, "art_2-b.pdf");

    writeFileSync(expiredFile, Buffer.alloc(100, 1));
    writeFileSync(freshOldest, Buffer.alloc(600, 2));
    writeFileSync(freshNewest, Buffer.alloc(600, 3));

    const expiredDate = new Date(nowMs - 25 * 60 * 60 * 1000);
    const olderFreshDate = new Date(nowMs - 2 * 60 * 60 * 1000);
    const newerFreshDate = new Date(nowMs - 10 * 60 * 1000);

    utimesSync(expiredFile, expiredDate, expiredDate);
    utimesSync(freshOldest, olderFreshDate, olderFreshDate);
    utimesSync(freshNewest, newerFreshDate, newerFreshDate);

    // Optional symlink safety check on POSIX
    let symlinkPath: string | null = null;
    if (process.platform !== "win32") {
      const outside = join(makeTempDir("nous-art-outside-"), "keep.txt");
      writeFileSync(outside, "keep");
      symlinkPath = join(sessFresh, "art_link-escape.txt");
      symlinkSync(outside, symlinkPath);
    }

    const res = pruneArtifactCache({
      cacheRoot,
      ttlMs: 24 * 60 * 60 * 1000,
      maxTotalBytes: 800,
      nowMs,
      logger: () => undefined,
    });

    expect(res.prunedByTtl.length).toBe(1);
    expect(existsSync(expiredFile)).toBe(false);
    expect(existsSync(sessOld)).toBe(false); // empty session dir removed
    expect(res.prunedBySize.length).toBe(1);
    expect(existsSync(freshOldest)).toBe(false);
    expect(existsSync(freshNewest)).toBe(true);
    expect(res.remainingBytes).toBe(600);
    if (symlinkPath) {
      expect(res.skippedUnsafe.length).toBeGreaterThanOrEqual(1);
    }
  });

  it("carves out <profileRoot>/cache/artifacts into OS sandbox allowRead while keeping secrets denied", () => {
    const fakeHome = makeTempDir("nous-art-sandbox-home-");
    const workProfile = join(fakeHome, ".nous-profiles", "work");
    const workCache = resolveDefaultArtifactCacheDir(workProfile);
    const workSecrets = join(workProfile, "secrets");
    const workspace = join(fakeHome, "workspace");
    mkdirSync(workCache, { recursive: true });
    mkdirSync(workSecrets, { recursive: true });
    mkdirSync(workspace, { recursive: true });

    const fsConfig = resolveSandboxFilesystemConfig(
      {
        cwd: workspace,
        allowWriteDirs: [workspace],
        allowReadDirs: [workCache],
      },
      fakeHome,
    );

    expect(fsConfig.allowRead).toContain(resolve(workCache));
    expect(fsConfig.denyRead).toContain(resolve(workSecrets));
    expect(fsConfig.denyWrite).toContain(resolve(workSecrets));
    expect(fsConfig.denyRead).toContain(resolve(join(fakeHome, ".nous-profiles")));
    expect(dirname(workCache)).toBe(resolve(join(workProfile, "cache")));
  });
});
