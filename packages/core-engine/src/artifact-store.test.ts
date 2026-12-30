import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { ArtifactStore, DEFAULT_ARTIFACT_TOKEN_TTL_MS } from "./artifact-store.js";
import { CoreDatabase } from "./database.js";

const tempDirs: string[] = [];

afterEach(() => {
  for (const dir of tempDirs.splice(0)) {
    rmSync(dir, { recursive: true, force: true });
  }
});

describe("ArtifactStore deterministic token bucketing (zero idle media reload flicker)", () => {
  it("quantizes default 24h and 15m TTL expiries deterministically within the same bucket while enforcing expiry accurately", () => {
    const baseNow = 1_750_000_000_000;
    const exp1 = ArtifactStore.computeQuantizedExpiry(baseNow, DEFAULT_ARTIFACT_TOKEN_TTL_MS);
    const exp2 = ArtifactStore.computeQuantizedExpiry(baseNow + 5_000, DEFAULT_ARTIFACT_TOKEN_TTL_MS);
    const exp3 = ArtifactStore.computeQuantizedExpiry(baseNow + 120_000, DEFAULT_ARTIFACT_TOKEN_TTL_MS);
    expect(exp1).toBe(exp2);
    expect(exp2).toBe(exp3);
    expect(exp1 - baseNow).toBeGreaterThanOrEqual(23.75 * 60 * 60_000);
    expect(exp1 - baseNow).toBeLessThanOrEqual(24.25 * 60 * 60_000);

    // Medium TTL (15m) quantizes upward to deterministic 1-minute boundaries
    const m1 = ArtifactStore.computeQuantizedExpiry(baseNow, 15 * 60_000);
    const m2 = ArtifactStore.computeQuantizedExpiry(baseNow + 5_000, 15 * 60_000);
    expect(m1).toBe(m2);
    expect(m1 - baseNow).toBeGreaterThanOrEqual(15 * 60_000);
    expect(m1 - baseNow).toBeLessThanOrEqual(16 * 60_000);

    // Short / expired TTL preserves exact expiry without rounding into the future
    expect(ArtifactStore.computeQuantizedExpiry(baseNow, 60_000)).toBe(baseNow + 60_000);
    expect(ArtifactStore.computeQuantizedExpiry(baseNow, -60_000)).toBe(baseNow - 60_000);

    // Live ArtifactStore.signToken returns identical tokens across consecutive calls
    const blobDir = mkdtempSync(join(tmpdir(), "nous-art-bucket-"));
    tempDirs.push(blobDir);
    const db = new CoreDatabase(":memory:");
    const store = new ArtifactStore(db, blobDir, "bucket-secret");
    const art = store.put({ data: Buffer.from("video-bytes"), mimeType: "video/mp4" });

    const t1 = store.signToken(art.id);
    const t2 = store.signToken(art.id);
    expect(t1).toBe(t2);
    expect(store.verifyToken(art.id, t1)).toBe(true);

    const expired = store.signToken(art.id, -1_000);
    expect(store.verifyToken(art.id, expired)).toBe(false);
    db.close();
  });
});
