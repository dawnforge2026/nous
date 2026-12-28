import { randomBytes, createHash } from "node:crypto";
import {
  ClientDevicePlatformSchema,
  ClientDeviceScopeSchema,
  DEFAULT_MOBILE_PUSH_EVENTS,
  DevicePushProviderSchema,
  MAX_MUTED_PUSH_SESSIONS,
  MobilePushEventKindSchema,
  PushQuietHoursSchema,
  UpsertDevicePushChannelInputSchema,
  type ClientDevicePlatform,
  type ClientDeviceRecord,
  type ClientDeviceScope,
  type ClientDeviceStatus,
  type DevicePushChannelSummary,
  type DevicePushProvider,
  type MobilePushEventKind,
  type PushQuietHours,
  type SyncChangelogEntry,
  type SyncEntityType,
  type SyncOp,
  type UpsertDevicePushChannelInput,
} from "@nous/protocol";
import type { OrchestratorContext } from "./context.js";
import { GuardrailError } from "./types.js";

export const DEFAULT_SYNC_CHANGELOG_MAX_ROWS = 50_000;
export const DEFAULT_SYNC_CHANGELOG_MAX_AGE_MS = 7 * 24 * 60 * 60 * 1000;

interface ClientDeviceRow {
  device_id: string;
  label: string;
  platform: ClientDevicePlatform;
  public_key_pem: string;
  fingerprint: string;
  token_hash: string;
  scopes_json: string;
  status: ClientDeviceStatus;
  paired_at: number;
  last_seen_at: number | null;
  revoked_at: number | null;
}

interface SyncChangelogRow {
  sync_seq: number;
  entity_type: SyncEntityType;
  entity_id: string;
  op: SyncOp;
  updated_at: number;
}

interface DevicePushChannelRow {
  device_id: string;
  provider: DevicePushProvider;
  endpoint_url: string | null;
  device_key_or_token: string | null;
  encryption_key_b64: string | null;
  events_json: string;
  deep_link_scheme: string;
  enabled: number;
  preferences_json: string | null;
  updated_at: number;
}

export interface RegisterClientDeviceParams {
  deviceId?: string;
  label: string;
  platform: ClientDevicePlatform;
  publicKeyPem: string;
  fingerprint: string;
  tokenHash: string;
  scopes?: ClientDeviceScope[];
  pairedAt?: number;
}

export interface ClientDeviceListFilter {
  status?: "all" | ClientDeviceStatus;
}

export interface SyncWatermarks {
  latestSyncSeq: number;
  oldestRetainedSyncSeq: number | null;
  totalCount: number;
}

export interface SyncDeltaQueryResult {
  reset: boolean;
  latestSyncSeq: number;
  hasMore: boolean;
  entries: SyncChangelogEntry[];
}

export interface DevicePushChannelInternalRecord {
  deviceId: string;
  provider: DevicePushProvider;
  endpointUrl: string | null;
  deviceKeyOrToken: string | null;
  encryptionKeyB64: string | null;
  events: MobilePushEventKind[];
  deepLinkScheme: string;
  enabled: boolean;
  quietHours: PushQuietHours | null;
  mutedSessionIds: string[];
  updatedAt: number;
}

export interface UpdateClientDeviceParams {
  label?: string;
  scopes?: ClientDeviceScope[];
}

export function hashClientDeviceToken(token: string): string {
  return createHash("sha256").update(token, "utf8").digest("hex");
}

function parseScopesJson(raw: string): ClientDeviceScope[] {
  try {
    const parsed = JSON.parse(raw);
    if (Array.isArray(parsed)) {
      const valid: ClientDeviceScope[] = [];
      for (const item of parsed) {
        const res = ClientDeviceScopeSchema.safeParse(item);
        if (res.success && !valid.includes(res.data)) {
          valid.push(res.data);
        }
      }
      if (valid.length > 0) return valid;
    }
  } catch {
    // Fallback
  }
  return ["full"];
}

function parsePushEventsJson(raw: string): MobilePushEventKind[] {
  try {
    const parsed = JSON.parse(raw);
    if (Array.isArray(parsed)) {
      const valid: MobilePushEventKind[] = [];
      for (const item of parsed) {
        const res = MobilePushEventKindSchema.safeParse(item);
        if (res.success && !valid.includes(res.data)) {
          valid.push(res.data);
        }
      }
      if (valid.length > 0) return valid;
    }
  } catch {
    // Fallback
  }
  return [...DEFAULT_MOBILE_PUSH_EVENTS];
}

function mapClientDeviceRow(row: ClientDeviceRow): ClientDeviceRecord {
  return {
    deviceId: row.device_id,
    label: row.label,
    platform: row.platform,
    publicKeyPem: row.public_key_pem,
    fingerprint: row.fingerprint,
    scopes: parseScopesJson(row.scopes_json),
    status: row.status,
    pairedAt: Number(row.paired_at),
    lastSeenAt: row.last_seen_at !== null ? Number(row.last_seen_at) : null,
    revokedAt: row.revoked_at !== null ? Number(row.revoked_at) : null,
  };
}

function maskDeviceKeyHint(secret: string | null): string | null {
  if (!secret || secret.length === 0) return null;
  if (secret.length <= 4) return "****";
  return `****${secret.slice(-4)}`;
}

function normalizeMutedSessionIds(rawList: readonly string[]): string[] {
  const deduped: string[] = [];
  const seen = new Set<string>();
  for (const raw of rawList) {
    const trimmed = typeof raw === "string" ? raw.trim() : "";
    if (!trimmed || seen.has(trimmed)) continue;
    seen.add(trimmed);
    deduped.push(trimmed);
  }
  if (deduped.length <= MAX_MUTED_PUSH_SESSIONS) return deduped;
  return deduped.slice(deduped.length - MAX_MUTED_PUSH_SESSIONS);
}

function parsePushPreferencesJson(raw: string | null | undefined): {
  quietHours: PushQuietHours | null;
  mutedSessionIds: string[];
} {
  if (!raw || !raw.trim()) {
    return { quietHours: null, mutedSessionIds: [] };
  }
  try {
    const parsed = JSON.parse(raw) as {
      quietHours?: unknown;
      mutedSessionIds?: unknown;
    };
    let quietHours: PushQuietHours | null = null;
    if (parsed && typeof parsed === "object" && parsed.quietHours !== undefined && parsed.quietHours !== null) {
      const qhRes = PushQuietHoursSchema.safeParse(parsed.quietHours);
      if (qhRes.success) {
        quietHours = qhRes.data;
      }
    }
    let mutedSessionIds: string[] = [];
    if (parsed && typeof parsed === "object" && Array.isArray(parsed.mutedSessionIds)) {
      mutedSessionIds = normalizeMutedSessionIds(
        parsed.mutedSessionIds.filter((s): s is string => typeof s === "string"),
      );
    }
    return { quietHours, mutedSessionIds };
  } catch {
    return { quietHours: null, mutedSessionIds: [] };
  }
}

function mapPushChannelSummary(row: DevicePushChannelRow): DevicePushChannelSummary {
  const hasKey = Boolean(row.device_key_or_token && row.device_key_or_token.length > 0);
  const hasEnc = Boolean(row.encryption_key_b64 && row.encryption_key_b64.length > 0);
  const prefs = parsePushPreferencesJson(row.preferences_json);
  return {
    deviceId: row.device_id,
    provider: row.provider,
    endpointUrl: row.endpoint_url ?? null,
    hasDeviceKeyOrToken: hasKey,
    deviceKeyHint: maskDeviceKeyHint(row.device_key_or_token),
    hasEncryptionKey: hasEnc,
    events: parsePushEventsJson(row.events_json),
    deepLinkScheme: row.deep_link_scheme || "nous",
    enabled: Boolean(row.enabled),
    quietHours: prefs.quietHours,
    mutedSessionIds: prefs.mutedSessionIds,
    updatedAt: Number(row.updated_at),
  };
}

function mapPushChannelInternal(row: DevicePushChannelRow): DevicePushChannelInternalRecord {
  const prefs = parsePushPreferencesJson(row.preferences_json);
  return {
    deviceId: row.device_id,
    provider: row.provider,
    endpointUrl: row.endpoint_url ?? null,
    deviceKeyOrToken: row.device_key_or_token ?? null,
    encryptionKeyB64: row.encryption_key_b64 ?? null,
    events: parsePushEventsJson(row.events_json),
    deepLinkScheme: row.deep_link_scheme || "nous",
    enabled: Boolean(row.enabled),
    quietHours: prefs.quietHours,
    mutedSessionIds: prefs.mutedSessionIds,
    updatedAt: Number(row.updated_at),
  };
}

/**
 * Persistence service for SQLite v23 tables:
 * - `client_devices`: QR-paired per-device credentials & revocation state
 * - `sync_changelog`: monotonic entity mutation ledger with bounded retention pruning
 * - `device_push_channels`: pluggable push notification configuration with secret redaction
 */
export class MobileDevicesSyncService {
  constructor(private readonly ctx: OrchestratorContext) {}

  // ---------- Client Devices ----------

  public registerClientDevice(params: RegisterClientDeviceParams): ClientDeviceRecord {
    const label = params.label.trim();
    const publicKeyPem = params.publicKeyPem.trim();
    const fingerprint = params.fingerprint.trim().toLowerCase();
    const tokenHash = params.tokenHash.trim().toLowerCase();
    const platform = ClientDevicePlatformSchema.parse(params.platform);
    const scopes: ClientDeviceScope[] =
      params.scopes && params.scopes.length > 0
        ? params.scopes.map((s) => ClientDeviceScopeSchema.parse(s))
        : ["full"];

    if (!label) {
      throw new GuardrailError("INVALID_DEVICE", "Device label is required");
    }
    if (!/^[a-f0-9]{64}$/.test(fingerprint)) {
      throw new GuardrailError("INVALID_DEVICE", "Device fingerprint must be 64-char hex SHA-256");
    }
    if (!/^[a-f0-9]{64}$/.test(tokenHash)) {
      throw new GuardrailError("INVALID_DEVICE", "Device tokenHash must be 64-char hex SHA-256");
    }

    const pairedAt = params.pairedAt ?? Date.now();
    const scopesJson = JSON.stringify(scopes);

    return this.ctx.coreDb.transaction(() => {
      const existingByFp = this.ctx.coreDb.db
        .prepare(
          `SELECT device_id, label, platform, public_key_pem, fingerprint, token_hash, scopes_json,
                  status, paired_at, last_seen_at, revoked_at
           FROM client_devices WHERE fingerprint = ?`,
        )
        .get(fingerprint) as ClientDeviceRow | undefined;

      if (existingByFp) {
        // Owner-authorized re-pairing of the same device keypair: rotate token_hash and reactivate cleanly
        this.ctx.coreDb.db
          .prepare(
            `UPDATE client_devices
             SET label = ?, platform = ?, public_key_pem = ?, token_hash = ?, scopes_json = ?,
                 status = 'active', paired_at = ?, revoked_at = NULL
             WHERE device_id = ?`,
          )
          .run(
            label,
            platform,
            publicKeyPem,
            tokenHash,
            scopesJson,
            pairedAt,
            existingByFp.device_id,
          );
        return {
          deviceId: existingByFp.device_id,
          label,
          platform,
          publicKeyPem,
          fingerprint,
          scopes,
          status: "active",
          pairedAt,
          lastSeenAt: existingByFp.last_seen_at !== null ? Number(existingByFp.last_seen_at) : null,
          revokedAt: null,
        };
      }

      const deviceId =
        params.deviceId?.trim() || `dev_${randomBytes(6).toString("hex")}`;
      this.ctx.coreDb.db
        .prepare(
          `INSERT INTO client_devices (
             device_id, label, platform, public_key_pem, fingerprint, token_hash,
             scopes_json, status, paired_at, last_seen_at, revoked_at
           ) VALUES (?, ?, ?, ?, ?, ?, ?, 'active', ?, NULL, NULL)`,
        )
        .run(deviceId, label, platform, publicKeyPem, fingerprint, tokenHash, scopesJson, pairedAt);

      return {
        deviceId,
        label,
        platform,
        publicKeyPem,
        fingerprint,
        scopes,
        status: "active",
        pairedAt,
        lastSeenAt: null,
        revokedAt: null,
      };
    });
  }

  public getClientDevice(deviceId: string): ClientDeviceRecord | null {
    const row = this.ctx.coreDb.db
      .prepare(
        `SELECT device_id, label, platform, public_key_pem, fingerprint, token_hash, scopes_json,
                status, paired_at, last_seen_at, revoked_at
         FROM client_devices WHERE device_id = ?`,
      )
      .get(deviceId) as ClientDeviceRow | undefined;
    return row ? mapClientDeviceRow(row) : null;
  }

  public getClientDeviceByFingerprint(fingerprint: string): ClientDeviceRecord | null {
    const row = this.ctx.coreDb.db
      .prepare(
        `SELECT device_id, label, platform, public_key_pem, fingerprint, token_hash, scopes_json,
                status, paired_at, last_seen_at, revoked_at
         FROM client_devices WHERE fingerprint = ?`,
      )
      .get(fingerprint.trim().toLowerCase()) as ClientDeviceRow | undefined;
    return row ? mapClientDeviceRow(row) : null;
  }

  public authenticateClientDeviceByTokenHash(tokenHash: string): ClientDeviceRecord | null {
    const row = this.ctx.coreDb.db
      .prepare(
        `SELECT device_id, label, platform, public_key_pem, fingerprint, token_hash, scopes_json,
                status, paired_at, last_seen_at, revoked_at
         FROM client_devices WHERE token_hash = ? AND status = 'active'`,
      )
      .get(tokenHash.trim().toLowerCase()) as ClientDeviceRow | undefined;
    return row ? mapClientDeviceRow(row) : null;
  }

  public listClientDevices(filter: ClientDeviceListFilter = {}): ClientDeviceRecord[] {
    const status = filter.status ?? "all";
    const rows =
      status === "all"
        ? (this.ctx.coreDb.db
            .prepare(
              `SELECT device_id, label, platform, public_key_pem, fingerprint, token_hash, scopes_json,
                      status, paired_at, last_seen_at, revoked_at
               FROM client_devices
               ORDER BY paired_at DESC, device_id ASC`,
            )
            .all() as unknown as ClientDeviceRow[])
        : (this.ctx.coreDb.db
            .prepare(
              `SELECT device_id, label, platform, public_key_pem, fingerprint, token_hash, scopes_json,
                      status, paired_at, last_seen_at, revoked_at
               FROM client_devices
               WHERE status = ?
               ORDER BY paired_at DESC, device_id ASC`,
            )
            .all(status) as unknown as ClientDeviceRow[]);
    return rows.map(mapClientDeviceRow);
  }

  public touchClientDeviceLastSeen(deviceId: string, now = Date.now()): boolean {
    const res = this.ctx.coreDb.db
      .prepare("UPDATE client_devices SET last_seen_at = ? WHERE device_id = ? AND status = 'active'")
      .run(now, deviceId);
    return Number(res.changes ?? 0) > 0;
  }

  public updateClientDevice(
    deviceId: string,
    patch: UpdateClientDeviceParams,
  ): ClientDeviceRecord | null {
    return this.ctx.coreDb.transaction(() => {
      const existing = this.getClientDevice(deviceId);
      if (!existing) return null;
      if (existing.status !== "active") {
        throw new GuardrailError(
          "DEVICE_REVOKED",
          `Cannot update revoked device: ${deviceId}`,
        );
      }
      const nextLabel =
        patch.label !== undefined ? patch.label.trim() : existing.label;
      if (!nextLabel) {
        throw new GuardrailError("INVALID_DEVICE", "Device label cannot be empty");
      }
      const nextScopes: ClientDeviceScope[] =
        patch.scopes !== undefined
          ? [...new Set(patch.scopes.map((s) => ClientDeviceScopeSchema.parse(s)))]
          : existing.scopes;
      if (nextScopes.length === 0) {
        throw new GuardrailError("INVALID_DEVICE", "Device scopes cannot be empty");
      }

      this.ctx.coreDb.db
        .prepare("UPDATE client_devices SET label = ?, scopes_json = ? WHERE device_id = ?")
        .run(nextLabel, JSON.stringify(nextScopes), deviceId);
      return {
        ...existing,
        label: nextLabel,
        scopes: nextScopes,
      };
    });
  }

  public rotateClientDeviceToken(
    deviceId: string,
    newTokenHash: string,
  ): ClientDeviceRecord | null {
    const normalizedHash = newTokenHash.trim().toLowerCase();
    if (!/^[a-f0-9]{64}$/.test(normalizedHash)) {
      throw new GuardrailError(
        "INVALID_DEVICE",
        "Device tokenHash must be 64-char hex SHA-256",
      );
    }

    return this.ctx.coreDb.transaction(() => {
      const existing = this.getClientDevice(deviceId);
      if (!existing) return null;
      if (existing.status !== "active") {
        throw new GuardrailError(
          "DEVICE_REVOKED",
          `Cannot rotate token on revoked device: ${deviceId}`,
        );
      }
      this.ctx.coreDb.db
        .prepare("UPDATE client_devices SET token_hash = ? WHERE device_id = ? AND status = 'active'")
        .run(normalizedHash, deviceId);
      return this.getClientDevice(deviceId);
    });
  }
  public revokeClientDevice(deviceId: string, now = Date.now()): ClientDeviceRecord | null {
    return this.ctx.coreDb.transaction(() => {
      const existing = this.getClientDevice(deviceId);
      if (!existing) return null;
      if (existing.status !== "revoked") {
        this.ctx.coreDb.db
          .prepare("UPDATE client_devices SET status = 'revoked', revoked_at = ? WHERE device_id = ?")
          .run(now, deviceId);
      }
      // Always disable push channel when device is revoked
      this.ctx.coreDb.db
        .prepare("UPDATE device_push_channels SET enabled = 0, updated_at = ? WHERE device_id = ?")
        .run(now, deviceId);

      return {
        ...existing,
        status: "revoked",
        revokedAt: existing.revokedAt ?? now,
      };
    });
  }

  // ---------- Sync Changelog ----------

  public recordSyncChange(
    entityType: SyncEntityType,
    entityId: string,
    op: SyncOp = "upsert",
    updatedAt = Date.now(),
  ): number {
    return this.ctx.recordSyncChangeInTx(entityType, entityId, op, updatedAt);
  }

  public pruneSyncChangelog(opts?: {
    maxRows?: number;
    maxAgeMs?: number;
    now?: number;
  }): number {
    return this.ctx.pruneSyncChangelogInTx(opts);
  }

  public getSyncWatermarks(): SyncWatermarks {
    const statsRow = this.ctx.coreDb.db
      .prepare(
        `SELECT MIN(sync_seq) AS min_seq, MAX(sync_seq) AS max_seq, COUNT(*) AS cnt
         FROM sync_changelog`,
      )
      .get() as { min_seq: number | null; max_seq: number | null; cnt: number } | undefined;

    let seqHigh = statsRow?.max_seq !== null && statsRow?.max_seq !== undefined ? Number(statsRow.max_seq) : 0;
    try {
      const seqRow = this.ctx.coreDb.db
        .prepare("SELECT seq FROM sqlite_sequence WHERE name = 'sync_changelog'")
        .get() as { seq: number } | undefined;
      if (seqRow && Number(seqRow.seq) > seqHigh) {
        seqHigh = Number(seqRow.seq);
      }
    } catch {
      // sqlite_sequence may not exist yet before first AUTOINCREMENT insert
    }

    return {
      latestSyncSeq: seqHigh,
      oldestRetainedSyncSeq:
        statsRow?.min_seq !== null && statsRow?.min_seq !== undefined ? Number(statsRow.min_seq) : null,
      totalCount: Number(statsRow?.cnt ?? 0),
    };
  }

  public listSyncChangesAfter(afterSyncSeq: number, limit = 200): SyncDeltaQueryResult {
    const watermarks = this.getSyncWatermarks();
    const boundedLimit = Math.min(500, Math.max(1, Math.trunc(limit)));

    if (!Number.isSafeInteger(afterSyncSeq) || afterSyncSeq < 0) {
      return {
        reset: true,
        latestSyncSeq: watermarks.latestSyncSeq,
        hasMore: false,
        entries: [],
      };
    }

    if (afterSyncSeq > watermarks.latestSyncSeq) {
      return {
        reset: true,
        latestSyncSeq: watermarks.latestSyncSeq,
        hasMore: false,
        entries: [],
      };
    }

    if (afterSyncSeq === watermarks.latestSyncSeq) {
      return {
        reset: false,
        latestSyncSeq: watermarks.latestSyncSeq,
        hasMore: false,
        entries: [],
      };
    }

    // Check whether any rows between afterSyncSeq+1 and latestSyncSeq were pruned away
    if (watermarks.oldestRetainedSyncSeq === null) {
      // Changelog was completely pruned while latestSyncSeq > afterSyncSeq
      return {
        reset: true,
        latestSyncSeq: watermarks.latestSyncSeq,
        hasMore: false,
        entries: [],
      };
    }
    if (afterSyncSeq < watermarks.oldestRetainedSyncSeq - 1) {
      return {
        reset: true,
        latestSyncSeq: watermarks.latestSyncSeq,
        hasMore: false,
        entries: [],
      };
    }

    const rows = this.ctx.coreDb.db
      .prepare(
        `SELECT sync_seq, entity_type, entity_id, op, updated_at
         FROM sync_changelog
         WHERE sync_seq > ?
         ORDER BY sync_seq ASC
         LIMIT ?`,
      )
      .all(afterSyncSeq, boundedLimit + 1) as unknown as SyncChangelogRow[];

    const hasMore = rows.length > boundedLimit;
    const sliced = hasMore ? rows.slice(0, boundedLimit) : rows;
    const entries: SyncChangelogEntry[] = sliced.map((r) => ({
      syncSeq: Number(r.sync_seq),
      entityType: r.entity_type,
      entityId: r.entity_id,
      op: r.op,
      updatedAt: Number(r.updated_at),
    }));

    const cursorSeq =
      hasMore && entries.length > 0
        ? entries[entries.length - 1]!.syncSeq
        : watermarks.latestSyncSeq;

    return {
      reset: false,
      latestSyncSeq: cursorSeq,
      hasMore,
      entries,
    };
  }

  // ---------- Device Push Channels ----------

  public upsertDevicePushChannel(
    deviceId: string,
    rawInput: UpsertDevicePushChannelInput,
    now = Date.now(),
  ): DevicePushChannelSummary {
    const input = UpsertDevicePushChannelInputSchema.parse(rawInput);
    const device = this.getClientDevice(deviceId);
    if (!device) {
      throw new GuardrailError("DEVICE_NOT_FOUND", `Unknown client device: ${deviceId}`);
    }
    if (device.status !== "active") {
      throw new GuardrailError(
        "DEVICE_REVOKED",
        `Cannot configure push channel on revoked device: ${deviceId}`,
      );
    }

    const existing = this.getDevicePushChannelInternal(deviceId);
    const provider = DevicePushProviderSchema.parse(input.provider);
    const endpointUrl =
      input.endpointUrl !== undefined ? input.endpointUrl : (existing?.endpointUrl ?? null);
    const deviceKeyOrToken =
      input.deviceKeyOrToken !== undefined
        ? input.deviceKeyOrToken
        : (existing?.deviceKeyOrToken ?? null);
    const shouldClearEncryptionKey =
      input.clearEncryptionKey === true ||
      input.encryptionKeyB64 === "" ||
      input.encryptionKeyB64 === null;
    const encryptionKeyB64 = shouldClearEncryptionKey
      ? null
      : input.encryptionKeyB64 !== undefined
        ? input.encryptionKeyB64
        : (existing?.encryptionKeyB64 ?? null);
    const events = input.events ?? existing?.events ?? [...DEFAULT_MOBILE_PUSH_EVENTS];
    const deepLinkScheme = input.deepLinkScheme ?? existing?.deepLinkScheme ?? "nous";
    const enabled = input.enabled ?? existing?.enabled ?? true;
    const quietHours =
      input.quietHours !== undefined
        ? input.quietHours
        : (existing?.quietHours ?? null);
    const mutedSessionIds =
      input.mutedSessionIds !== undefined
        ? normalizeMutedSessionIds(input.mutedSessionIds)
        : (existing?.mutedSessionIds ?? []);
    const preferencesJson = JSON.stringify({ quietHours, mutedSessionIds });

    this.ctx.coreDb.db
      .prepare(
        `INSERT INTO device_push_channels (
           device_id, provider, endpoint_url, device_key_or_token, encryption_key_b64,
           events_json, deep_link_scheme, enabled, preferences_json, updated_at
         ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
         ON CONFLICT(device_id) DO UPDATE SET
           provider = excluded.provider,
           endpoint_url = excluded.endpoint_url,
           device_key_or_token = excluded.device_key_or_token,
           encryption_key_b64 = excluded.encryption_key_b64,
           events_json = excluded.events_json,
           deep_link_scheme = excluded.deep_link_scheme,
           enabled = excluded.enabled,
           preferences_json = excluded.preferences_json,
           updated_at = excluded.updated_at`,
      )
      .run(
        deviceId,
        provider,
        endpointUrl,
        deviceKeyOrToken,
        encryptionKeyB64,
        JSON.stringify(events),
        deepLinkScheme,
        enabled ? 1 : 0,
        preferencesJson,
        now,
      );

    return this.getDevicePushChannelSummary(deviceId)!;
  }

  public setDevicePushSessionMuted(
    deviceId: string,
    sessionId: string,
    muted: boolean,
    now = Date.now(),
  ): DevicePushChannelSummary {
    const cleanSessionId = sessionId.trim();
    if (!cleanSessionId) {
      throw new GuardrailError("INVALID_SESSION_ID", "sessionId is required");
    }

    return this.ctx.coreDb.transaction(() => {
      const device = this.getClientDevice(deviceId);
      if (!device) {
        throw new GuardrailError("DEVICE_NOT_FOUND", `Unknown client device: ${deviceId}`);
      }
      if (device.status !== "active") {
        throw new GuardrailError(
          "DEVICE_REVOKED",
          `Cannot update push preferences on revoked device: ${deviceId}`,
        );
      }
      const existing = this.getDevicePushChannelInternal(deviceId);
      if (!existing) {
        throw new GuardrailError(
          "PUSH_CHANNEL_NOT_CONFIGURED",
          `Push channel is not configured for device: ${deviceId}`,
        );
      }

      const nextMuted = muted
        ? normalizeMutedSessionIds([...existing.mutedSessionIds, cleanSessionId])
        : existing.mutedSessionIds.filter((id) => id !== cleanSessionId);

      const preferencesJson = JSON.stringify({
        quietHours: existing.quietHours,
        mutedSessionIds: nextMuted,
      });

      this.ctx.coreDb.db
        .prepare(
          `UPDATE device_push_channels
           SET preferences_json = ?, updated_at = ?
           WHERE device_id = ?`,
        )
        .run(preferencesJson, now, deviceId);

      return this.getDevicePushChannelSummary(deviceId)!;
    });
  }

  public getDevicePushChannelSummary(deviceId: string): DevicePushChannelSummary | null {
    const row = this.ctx.coreDb.db
      .prepare(
        `SELECT device_id, provider, endpoint_url, device_key_or_token, encryption_key_b64,
                events_json, deep_link_scheme, enabled, preferences_json, updated_at
         FROM device_push_channels WHERE device_id = ?`,
      )
      .get(deviceId) as DevicePushChannelRow | undefined;
    return row ? mapPushChannelSummary(row) : null;
  }

  public getDevicePushChannelInternal(deviceId: string): DevicePushChannelInternalRecord | null {
    const row = this.ctx.coreDb.db
      .prepare(
        `SELECT device_id, provider, endpoint_url, device_key_or_token, encryption_key_b64,
                events_json, deep_link_scheme, enabled, preferences_json, updated_at
         FROM device_push_channels WHERE device_id = ?`,
      )
      .get(deviceId) as DevicePushChannelRow | undefined;
    return row ? mapPushChannelInternal(row) : null;
  }

  public listEnabledDevicePushChannelsForEvent(
    eventKind: MobilePushEventKind,
  ): DevicePushChannelInternalRecord[] {
    const rows = this.ctx.coreDb.db
      .prepare(
        `SELECT p.device_id, p.provider, p.endpoint_url, p.device_key_or_token, p.encryption_key_b64,
                p.events_json, p.deep_link_scheme, p.enabled, p.preferences_json, p.updated_at
         FROM device_push_channels p
         JOIN client_devices d ON d.device_id = p.device_id
         WHERE p.enabled = 1 AND d.status = 'active'`,
      )
      .all() as unknown as DevicePushChannelRow[];
    return rows
      .map(mapPushChannelInternal)
      .filter((ch) => ch.events.includes(eventKind));
  }
}
