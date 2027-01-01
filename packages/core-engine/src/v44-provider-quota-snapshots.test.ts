import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { CoreDatabase, SCHEMA_VERSION } from "./database.js";
import { applyMigrationV44 } from "./migrations/v44-provider-quota-snapshots.js";
import {
  deleteProviderQuotaSnapshotsByProvider,
  loadProviderQuotaSnapshots,
  sanitizeQuotaReadingForPersistence,
  upsertProviderQuotaSnapshot,
} from "./provider-quota-snapshots.js";

const tempDirs: string[] = [];
afterEach(() => {
  while (tempDirs.length > 0) {
    rmSync(tempDirs.pop()!, { recursive: true, force: true });
  }
});

describe("v44 migration: provider_quota_snapshots SQLite persistence & secret isolation", () => {
  it("persists and reloads sanitized quota snapshots across DB restarts and stays idempotent", () => {
    const dir = mkdtempSync(join(tmpdir(), "nous-v44-quota-"));
    tempDirs.push(dir);
    const dbPath = join(dir, "hub.sqlite");

    const db1 = new CoreDatabase(dbPath);
    expect(SCHEMA_VERSION).toBeGreaterThanOrEqual(44);
    // Calling migration a second time is 100% idempotent
    applyMigrationV44(db1.db);

    upsertProviderQuotaSnapshot(
      db1.db,
      {
        nodeId: "node-a",
        nodeName: "Workstation A",
        provider: "antigravity",
        displayName: "Antigravity",
        status: "ok",
        source: "official_cli",
        planType: "Pro",
        windows: [],
        buckets: [
          {
            id: "gemini-pro",
            name: "Gemini Pro",
            remainingPercent: 82,
            usedPercent: 18,
            resetsAt: "2027-01-01T00:00:00.000Z",
            resetsAtMs: 1_798_761_600_000,
            exhausted: false,
          },
        ],
        extraUsage: null,
        fetchedAt: 1_700_000_000_000,
        stale: false,
        accountFingerprint: "0123456789abcdef",
        sharedNodeIds: ["node-b"],
        credentialFingerprint: "cred-fp-should-not-persist",
      },
      1_700_000_000_100,
    );
    db1.close();

    const db2 = new CoreDatabase(dbPath);
    const loaded = loadProviderQuotaSnapshots(db2.db);
    expect(loaded).toHaveLength(1);
    expect(loaded[0]?.nodeId).toBe("node-a");
    expect(loaded[0]?.provider).toBe("antigravity");
    expect(loaded[0]?.accountFingerprint).toBe("0123456789abcdef");
    expect(loaded[0]?.reading.buckets[0]?.remainingPercent).toBe(82);
    // Transient/credential fields are stripped before persisting
    expect(loaded[0]?.reading.sharedNodeIds).toBeUndefined();
    expect(loaded[0]?.reading.credentialFingerprint).toBeUndefined();

    deleteProviderQuotaSnapshotsByProvider(db2.db, "antigravity");
    expect(loadProviderQuotaSnapshots(db2.db)).toHaveLength(0);
    db2.close();
  });

  it("scrubs secrets, tokens, API keys, and JWTs before persisting to SQLite", () => {
    const db = new CoreDatabase(":memory:");
    const fakeApiKey = "sk-proj-superSecretKeyValue1234567890";
    const fakeBearer = "Bearer super_secret_oauth_token_abcdef123456";
    const fakeJwt = "eyJhbGciOiJIUzI1NiJ9.eyJzdWIiOiJ1c2VyIn0.signature1234567890";

    const readingWithSecrets = {
      nodeId: "node-sec",
      provider: "codex",
      displayName: "Codex",
      status: "ok" as const,
      source: "official_rpc" as const,
      planType: `Plus ${fakeApiKey}`,
      windows: [
        {
          id: "primary_5h",
          label: `5h ${fakeBearer}`,
          remainingPercent: 75,
          usedPercent: 25,
          exhausted: false,
        },
      ],
      buckets: [],
      extraUsage: null,
      fetchedAt: 1_700_000_000_000,
      stale: false,
      lastError: `auth failed: ${fakeJwt}`,
      credentialFingerprint: "cred-fp-123456",
      // Extra unexpected property injected at runtime
      rawToken: fakeApiKey,
    };

    const sanitized = sanitizeQuotaReadingForPersistence(
      readingWithSecrets as Parameters<typeof sanitizeQuotaReadingForPersistence>[0],
    );
    const serialized = JSON.stringify(sanitized);
    expect(serialized).not.toContain(fakeApiKey);
    expect(serialized).not.toContain(fakeBearer);
    expect(serialized).not.toContain(fakeJwt);
    expect(serialized).not.toContain("cred-fp-123456");
    expect(serialized).not.toContain("rawToken");

    upsertProviderQuotaSnapshot(
      db.db,
      readingWithSecrets as Parameters<typeof upsertProviderQuotaSnapshot>[1],
    );
    const rawRow = db.db
      .prepare("SELECT reading_json FROM provider_quota_snapshots WHERE node_id = ?")
      .get("node-sec") as { reading_json: string };
    expect(rawRow.reading_json).not.toContain(fakeApiKey);
    expect(rawRow.reading_json).not.toContain(fakeBearer);
    expect(rawRow.reading_json).not.toContain(fakeJwt);
    expect(rawRow.reading_json).toContain("[REDACTED]");
    db.close();
  });
});
