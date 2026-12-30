import type { DatabaseSync } from "node:sqlite";
import { ProviderQuotaReadingSchema, type ProviderQuotaReading } from "@nous/protocol";

export interface PersistedProviderQuotaSnapshot {
  nodeId: string;
  provider: string;
  accountFingerprint: string | null;
  reading: ProviderQuotaReading;
  fetchedAt: number;
  updatedAt: number;
}

const SECRET_VALUE_PATTERNS: readonly RegExp[] = [
  /\bBearer\s+[A-Za-z0-9._~+/=-]{8,}/gi,
  /\bsk-(?:ant-|proj-|live-|test-)?[A-Za-z0-9_-]{12,}/g,
  /\b(?:ghp|gho|ghu|ghs|ghr|github_pat)_[A-Za-z0-9_]{12,}/g,
  /\b(?:xoxb|xoxp|xoxa|xoxr)-[A-Za-z0-9-]{12,}/g,
  /\bAIza[0-9A-Za-z_-]{20,}/g,
  /\beyJ[A-Za-z0-9_-]{10,}\.[A-Za-z0-9_-]{10,}\.[A-Za-z0-9_-]{10,}\b/g,
  /(?:api[_-]?key|access[_-]?token|refresh[_-]?token|secret|password|cookie)\s*[:=]\s*[^\s,;'"`]{6,}/gi,
];

function scrubPotentialSecretText(value: string | null | undefined, maxLen = 256): string | null {
  if (typeof value !== "string") return null;
  let cleaned = value;
  for (const re of SECRET_VALUE_PATTERNS) {
    cleaned = cleaned.replace(re, "[REDACTED]");
  }
  return cleaned.slice(0, maxLen);
}

/**
 * Produces a strictly allowlisted, secret-free copy of a `ProviderQuotaReading` safe for
 * SQLite persistence across Hub restarts.
 *
 * Security invariants:
 * - Never persists raw tokens, API keys, cookies, or `credentialFingerprint`.
 * - Strips transient display-only `sharedNodeIds` (recomputed dynamically from live nodes).
 * - Scrubs potential secret patterns from any string metadata fields.
 */
export function sanitizeQuotaReadingForPersistence(
  reading: ProviderQuotaReading,
): ProviderQuotaReading {
  const safeAccountFingerprint =
    typeof reading.accountFingerprint === "string" &&
    /^[a-f0-9]{16,64}$/.test(reading.accountFingerprint)
      ? reading.accountFingerprint
      : null;

  const candidate: ProviderQuotaReading = {
    nodeId: reading.nodeId,
    ...(reading.nodeName ? { nodeName: reading.nodeName } : {}),
    ...(reading.scope ? { scope: reading.scope } : {}),
    provider: reading.provider,
    displayName: reading.displayName,
    status: reading.status,
    source: reading.source,
    planType: scrubPotentialSecretText(reading.planType, 128),
    reason: scrubPotentialSecretText(reading.reason, 128),
    windows: (reading.windows ?? []).map((w) => ({
      id: w.id,
      label: scrubPotentialSecretText(w.label, 128) ?? w.id,
      ...(w.windowMinutes !== undefined ? { windowMinutes: w.windowMinutes } : {}),
      ...(w.usedPercent !== undefined ? { usedPercent: w.usedPercent } : {}),
      ...(w.remainingPercent !== undefined ? { remainingPercent: w.remainingPercent } : {}),
      ...(w.remainingAmount !== undefined ? { remainingAmount: w.remainingAmount } : {}),
      ...(w.limitAmount !== undefined ? { limitAmount: w.limitAmount } : {}),
      ...(w.unit !== undefined ? { unit: scrubPotentialSecretText(w.unit, 32) ?? undefined } : {}),
      ...(w.resetsAt !== undefined ? { resetsAt: w.resetsAt } : {}),
      ...(w.resetsAtMs !== undefined ? { resetsAtMs: w.resetsAtMs } : {}),
      exhausted: Boolean(w.exhausted),
    })),
    buckets: (reading.buckets ?? []).map((b) => ({
      id: b.id,
      name: scrubPotentialSecretText(b.name, 128) ?? b.id,
      ...(b.groupName !== undefined
        ? { groupName: scrubPotentialSecretText(b.groupName, 128) ?? undefined }
        : {}),
      ...(b.window !== undefined
        ? { window: scrubPotentialSecretText(b.window, 64) ?? undefined }
        : {}),
      ...(b.remainingPercent !== undefined ? { remainingPercent: b.remainingPercent } : {}),
      ...(b.usedPercent !== undefined ? { usedPercent: b.usedPercent } : {}),
      ...(b.resetsAt !== undefined ? { resetsAt: b.resetsAt } : {}),
      ...(b.resetsAtMs !== undefined ? { resetsAtMs: b.resetsAtMs } : {}),
      exhausted: Boolean(b.exhausted),
    })),
    extraUsage: reading.extraUsage
      ? {
          available: Boolean(reading.extraUsage.available),
          ...(reading.extraUsage.balance !== undefined
            ? { balance: reading.extraUsage.balance }
            : {}),
          ...(reading.extraUsage.limit !== undefined ? { limit: reading.extraUsage.limit } : {}),
          ...(reading.extraUsage.used !== undefined ? { used: reading.extraUsage.used } : {}),
          ...(reading.extraUsage.currency !== undefined
            ? { currency: scrubPotentialSecretText(reading.extraUsage.currency, 32) ?? undefined }
            : {}),
          ...(reading.extraUsage.unlimited !== undefined
            ? { unlimited: Boolean(reading.extraUsage.unlimited) }
            : {}),
        }
      : null,
    fetchedAt: reading.fetchedAt,
    stale: false,
    staleReason: null,
    lastError: scrubPotentialSecretText(reading.lastError, 256),
    cooldownUntilMs: reading.cooldownUntilMs ?? null,
    ...(safeAccountFingerprint ? { accountFingerprint: safeAccountFingerprint } : {}),
  };

  return ProviderQuotaReadingSchema.parse(candidate);
}

/**
 * Standalone, 100% idempotent SQLite migration v44:
 * Adds `provider_quota_snapshots` to persist sanitized provider quota readings across Hub restarts
 * so UI opens stay <50ms warm via Stale-While-Revalidate (SWR).
 */
export function applyMigrationV44(db: DatabaseSync): void {
  db.exec(`
    CREATE TABLE IF NOT EXISTS provider_quota_snapshots (
      node_id             TEXT NOT NULL,
      provider            TEXT NOT NULL,
      account_fingerprint TEXT,
      reading_json        TEXT NOT NULL,
      fetched_at          INTEGER NOT NULL,
      updated_at          INTEGER NOT NULL,
      PRIMARY KEY (node_id, provider)
    );
    CREATE INDEX IF NOT EXISTS idx_provider_quota_snapshots_fp
      ON provider_quota_snapshots(provider, account_fingerprint);
  `);
}

export function upsertProviderQuotaSnapshot(
  db: DatabaseSync,
  reading: ProviderQuotaReading,
  updatedAt: number = Date.now(),
): void {
  const sanitized = sanitizeQuotaReadingForPersistence(reading);
  db.prepare(
    `INSERT INTO provider_quota_snapshots (
      node_id, provider, account_fingerprint, reading_json, fetched_at, updated_at
    ) VALUES (?, ?, ?, ?, ?, ?)
    ON CONFLICT(node_id, provider) DO UPDATE SET
      account_fingerprint = excluded.account_fingerprint,
      reading_json = excluded.reading_json,
      fetched_at = excluded.fetched_at,
      updated_at = excluded.updated_at`,
  ).run(
    sanitized.nodeId,
    sanitized.provider,
    sanitized.accountFingerprint ?? null,
    JSON.stringify(sanitized),
    sanitized.fetchedAt,
    updatedAt,
  );
}

export function loadProviderQuotaSnapshots(db: DatabaseSync): PersistedProviderQuotaSnapshot[] {
  const rows = db
    .prepare(
      `SELECT node_id, provider, account_fingerprint, reading_json, fetched_at, updated_at
       FROM provider_quota_snapshots`,
    )
    .all() as Array<{
    node_id: string;
    provider: string;
    account_fingerprint: string | null;
    reading_json: string;
    fetched_at: number;
    updated_at: number;
  }>;

  const out: PersistedProviderQuotaSnapshot[] = [];
  for (const row of rows) {
    try {
      const parsed = ProviderQuotaReadingSchema.safeParse(JSON.parse(row.reading_json));
      if (!parsed.success) continue;
      const reading: ProviderQuotaReading = {
        ...parsed.data,
        ...(row.account_fingerprint && !parsed.data.accountFingerprint
          ? { accountFingerprint: row.account_fingerprint }
          : {}),
      };
      out.push({
        nodeId: row.node_id,
        provider: row.provider,
        accountFingerprint: reading.accountFingerprint ?? row.account_fingerprint ?? null,
        reading,
        fetchedAt: row.fetched_at,
        updatedAt: row.updated_at,
      });
    } catch {
      // Skip malformed rows gracefully
    }
  }
  return out;
}

export function deleteProviderQuotaSnapshotsByProvider(
  db: DatabaseSync,
  provider: string,
): void {
  db.prepare("DELETE FROM provider_quota_snapshots WHERE provider = ?").run(provider);
}

export function deleteProviderQuotaSnapshot(
  db: DatabaseSync,
  nodeId: string,
  provider: string,
): void {
  db.prepare("DELETE FROM provider_quota_snapshots WHERE node_id = ? AND provider = ?").run(
    nodeId,
    provider,
  );
}
