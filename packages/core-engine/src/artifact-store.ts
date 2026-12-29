import { createHash, createHmac, randomUUID, timingSafeEqual } from "node:crypto";
import { mkdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import type { CoreDatabase } from "./database.js";

export const DEFAULT_ARTIFACT_TOKEN_TTL_MS = 24 * 60 * 60_000;

export interface StoredArtifact {
  id: string;
  sessionId: string | null;
  mimeType: string;
  byteSize: number;
  sha256: string;
  storagePath: string;
  expiresAt: number | null;
  createdAt: number;
}

export class ArtifactStore {
  constructor(
    private readonly coreDb: CoreDatabase,
    private readonly blobDir: string,
    private readonly hmacSecret: string,
  ) {
    mkdirSync(blobDir, { recursive: true });
  }

  public put(params: {
    data: Buffer;
    mimeType: string;
    sessionId?: string;
    ttlMs?: number;
  }): StoredArtifact {
    const id = `art_${randomUUID().replaceAll("-", "")}`;
    const sha256 = createHash("sha256").update(params.data).digest("hex");
    const storagePath = join(this.blobDir, `${sha256}.blob`);
    writeFileSync(storagePath, params.data, { mode: 0o600 });

    const now = Date.now();
    const expiresAt = params.ttlMs ? now + params.ttlMs : null;

    this.coreDb.db
      .prepare(
        `INSERT INTO artifacts (id, session_id, mime_type, byte_size, sha256, storage_path, expires_at, created_at)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?)`,
      )
      .run(
        id,
        params.sessionId ?? null,
        params.mimeType,
        params.data.byteLength,
        sha256,
        storagePath,
        expiresAt,
        now,
      );

    return {
      id,
      sessionId: params.sessionId ?? null,
      mimeType: params.mimeType,
      byteSize: params.data.byteLength,
      sha256,
      storagePath,
      expiresAt,
      createdAt: now,
    };
  }

  public getMeta(artifactId: string): StoredArtifact | null {
    const row = this.coreDb.db
      .prepare(
        `SELECT id, session_id, mime_type, byte_size, sha256, storage_path, expires_at, created_at
         FROM artifacts WHERE id = ?`,
      )
      .get(artifactId) as
      | {
          id: string;
          session_id: string | null;
          mime_type: string;
          byte_size: number;
          sha256: string;
          storage_path: string;
          expires_at: number | null;
          created_at: number;
        }
      | undefined;
    if (!row) return null;
    if (row.expires_at !== null && row.expires_at < Date.now()) {
      return null;
    }
    return {
      id: row.id,
      sessionId: row.session_id,
      mimeType: row.mime_type,
      byteSize: row.byte_size,
      sha256: row.sha256,
      storagePath: row.storage_path,
      expiresAt: row.expires_at,
      createdAt: row.created_at,
    };
  }

  public readBytes(artifactId: string): { meta: StoredArtifact; data: Buffer } | null {
    const meta = this.getMeta(artifactId);
    if (!meta) return null;
    try {
      return { meta, data: readFileSync(meta.storagePath) };
    } catch (err) {
      if ((err as NodeJS.ErrnoException)?.code === "ENOENT") {
        return null;
      }
      throw err;
    }
  }

  public signToken(artifactId: string, ttlMs = DEFAULT_ARTIFACT_TOKEN_TTL_MS): string {
    const exp = Date.now() + ttlMs;
    const payload = `${artifactId}.${exp}`;
    const sig = createHmac("sha256", this.hmacSecret).update(payload).digest("hex");
    return `${exp}.${sig}`;
  }

  public verifyToken(artifactId: string, token: string): boolean {
    const parts = token.split(".");
    if (parts.length !== 2) return false;
    const [expStr, sig] = parts;
    if (!expStr || !sig || !/^\d+$/.test(expStr)) return false;
    const exp = Number(expStr);
    if (!Number.isSafeInteger(exp) || exp < Date.now()) return false;
    const expected = createHmac("sha256", this.hmacSecret)
      .update(`${artifactId}.${exp}`)
      .digest("hex");
    const a = Buffer.from(sig);
    const b = Buffer.from(expected);
    return a.length === b.length && timingSafeEqual(a, b);
  }

  public pruneExpired(now = Date.now()): number {
    const expired = this.coreDb.db
      .prepare("SELECT id, storage_path FROM artifacts WHERE expires_at IS NOT NULL AND expires_at < ?")
      .all(now) as Array<{ id: string; storage_path: string }>;

    if (expired.length === 0) return 0;

    this.coreDb.transaction(() => {
      const del = this.coreDb.db.prepare("DELETE FROM artifacts WHERE id = ?");
      for (const row of expired) {
        del.run(row.id);
      }
    });

    for (const row of expired) {
      const stillReferenced = this.coreDb.db
        .prepare("SELECT 1 FROM artifacts WHERE storage_path = ? LIMIT 1")
        .get(row.storage_path);
      if (!stillReferenced) {
        rmSync(row.storage_path, { force: true });
      }
    }
    return expired.length;
  }
}
