import {
  PLUGIN_KV_MAX_KEY_CHARS,
  PLUGIN_KV_MAX_VALUE_BYTES,
  PluginIdSchema,
  PluginSnapshotStatusSchema,
  PluginSummaryBadgeSchema,
  type PluginKvRecord,
  type PluginSnapshotRecord,
  type PluginSnapshotStatus,
  type PluginStateRecord,
  type PluginSummaryBadge,
} from "@nous/protocol";
import type { OrchestratorContext } from "./context.js";
import { GuardrailError } from "./types.js";

export interface UpsertPluginStateParams {
  pluginId: string;
  enabled?: boolean;
  approvedPermissionsHash?: string | null;
  config?: Record<string, unknown>;
  slotDefaults?: Record<string, string>;
  now?: number;
}

export interface UpsertPluginSnapshotParams {
  pluginId: string;
  sourceId: string;
  scopeKey?: string;
  status: PluginSnapshotStatus;
  payload?: unknown;
  summary?: PluginSummaryBadge[] | null;
  error?: string | null;
  fetchedAt?: number;
  expiresAt?: number | null;
  durationMs?: number | null;
}

function parseJsonObjectSafe(raw: unknown): Record<string, unknown> {
  if (typeof raw !== "string" || !raw.trim()) return {};
  try {
    const parsed = JSON.parse(raw) as unknown;
    return parsed && typeof parsed === "object" && !Array.isArray(parsed)
      ? (parsed as Record<string, unknown>)
      : {};
  } catch {
    return {};
  }
}

function parseStringRecordSafe(raw: unknown): Record<string, string> {
  const obj = parseJsonObjectSafe(raw);
  const out: Record<string, string> = {};
  for (const [k, v] of Object.entries(obj)) {
    if (typeof v === "string" && v.trim().length > 0) {
      out[k] = v;
    }
  }
  return out;
}

function parseJsonUnknownNullable(raw: unknown): unknown | null {
  if (typeof raw !== "string" || !raw.trim()) return null;
  try {
    return JSON.parse(raw) as unknown;
  } catch {
    return null;
  }
}

function parseSummaryBadgesNullable(raw: unknown): PluginSummaryBadge[] | null {
  const parsed = parseJsonUnknownNullable(raw);
  if (!Array.isArray(parsed)) return null;
  const out: PluginSummaryBadge[] = [];
  for (const item of parsed) {
    const checked = PluginSummaryBadgeSchema.safeParse(item);
    if (checked.success) {
      out.push(checked.data);
    }
  }
  return out;
}

function mapPluginStateRow(row: Record<string, unknown>): PluginStateRecord {
  return {
    pluginId: String(row.plugin_id),
    enabled: Number(row.enabled) === 1,
    approvedPermissionsHash:
      typeof row.approved_permissions_hash === "string" && row.approved_permissions_hash.length > 0
        ? row.approved_permissions_hash
        : null,
    config: parseJsonObjectSafe(row.config_json),
    slotDefaults: parseStringRecordSafe(row.slot_defaults_json),
    installedAt: Number(row.installed_at),
    updatedAt: Number(row.updated_at),
  };
}

function mapPluginSnapshotRow(row: Record<string, unknown>): PluginSnapshotRecord {
  const statusParsed = PluginSnapshotStatusSchema.safeParse(row.status);
  return {
    pluginId: String(row.plugin_id),
    sourceId: String(row.source_id),
    scopeKey: typeof row.scope_key === "string" ? row.scope_key : "",
    status: statusParsed.success ? statusParsed.data : "error",
    payload: parseJsonUnknownNullable(row.payload_json),
    summary: parseSummaryBadgesNullable(row.summary_json),
    error: typeof row.error === "string" ? row.error : null,
    fetchedAt: Number(row.fetched_at),
    expiresAt:
      row.expires_at !== null && row.expires_at !== undefined ? Number(row.expires_at) : null,
    durationMs:
      row.duration_ms !== null && row.duration_ms !== undefined ? Number(row.duration_ms) : null,
  };
}

function mapPluginKvRow(row: Record<string, unknown>): PluginKvRecord {
  return {
    pluginId: String(row.plugin_id),
    key: String(row.key),
    value: parseJsonUnknownNullable(row.value_json),
    updatedAt: Number(row.updated_at),
  };
}

function assertValidPluginId(pluginId: string): string {
  const parsed = PluginIdSchema.safeParse(pluginId);
  if (!parsed.success) {
    throw new GuardrailError(
      "INVALID_PLUGIN_ID",
      `Invalid pluginId "${pluginId}": ${parsed.error.issues[0]?.message ?? "invalid slug"}`,
    );
  }
  return parsed.data;
}

function assertValidKvKey(key: string): string {
  const trimmed = key.trim();
  if (!trimmed || trimmed.length > PLUGIN_KV_MAX_KEY_CHARS) {
    throw new GuardrailError(
      "INVALID_PLUGIN_KV_KEY",
      `Plugin KV key must be 1..${PLUGIN_KV_MAX_KEY_CHARS} characters`,
    );
  }
  if (/[\x00-\x1f\x7f]/.test(trimmed)) {
    throw new GuardrailError(
      "INVALID_PLUGIN_KV_KEY",
      "Plugin KV key must not contain control characters",
    );
  }
  return trimmed;
}

/**
 * Pure SQLite CRUD store for generic Plugin states, SWR snapshots, and plugin-private KV.
 * Strictly platform-agnostic (zero OS or channel conditionals).
 */
export class PluginStoreService {
  constructor(private readonly ctx: OrchestratorContext) {}

  // ---------- plugin_states ----------

  public getPluginState(pluginId: string): PluginStateRecord | null {
    const id = assertValidPluginId(pluginId);
    const row = this.ctx.coreDb.db
      .prepare(
        `SELECT plugin_id, enabled, approved_permissions_hash, config_json, slot_defaults_json, installed_at, updated_at
         FROM plugin_states
         WHERE plugin_id = ?`,
      )
      .get(id) as Record<string, unknown> | undefined;
    return row ? mapPluginStateRow(row) : null;
  }

  public listPluginStates(): PluginStateRecord[] {
    const rows = this.ctx.coreDb.db
      .prepare(
        `SELECT plugin_id, enabled, approved_permissions_hash, config_json, slot_defaults_json, installed_at, updated_at
         FROM plugin_states
         ORDER BY plugin_id ASC`,
      )
      .all() as Array<Record<string, unknown>>;
    return rows.map(mapPluginStateRow);
  }

  public upsertPluginState(params: UpsertPluginStateParams): PluginStateRecord {
    const id = assertValidPluginId(params.pluginId);
    const now = params.now ?? Date.now();
    const existing = this.getPluginState(id);

    const enabled = params.enabled !== undefined ? params.enabled : (existing?.enabled ?? false);
    const approvedPermissionsHash =
      params.approvedPermissionsHash !== undefined
        ? params.approvedPermissionsHash
        : (existing?.approvedPermissionsHash ?? null);
    const config = params.config !== undefined ? params.config : (existing?.config ?? {});
    const slotDefaults =
      params.slotDefaults !== undefined ? params.slotDefaults : (existing?.slotDefaults ?? {});
    const installedAt = existing?.installedAt ?? now;

    const configJson = JSON.stringify(config);
    const slotDefaultsJson = JSON.stringify(slotDefaults);

    this.ctx.coreDb.db
      .prepare(
        `INSERT INTO plugin_states (
          plugin_id, enabled, approved_permissions_hash, config_json, slot_defaults_json, installed_at, updated_at
        ) VALUES (?, ?, ?, ?, ?, ?, ?)
        ON CONFLICT(plugin_id) DO UPDATE SET
          enabled = excluded.enabled,
          approved_permissions_hash = excluded.approved_permissions_hash,
          config_json = excluded.config_json,
          slot_defaults_json = excluded.slot_defaults_json,
          updated_at = excluded.updated_at`,
      )
      .run(
        id,
        enabled ? 1 : 0,
        approvedPermissionsHash,
        configJson,
        slotDefaultsJson,
        installedAt,
        now,
      );

    return {
      pluginId: id,
      enabled,
      approvedPermissionsHash,
      config,
      slotDefaults,
      installedAt,
      updatedAt: now,
    };
  }

  public deletePluginState(pluginId: string): boolean {
    const id = assertValidPluginId(pluginId);
    const info = this.ctx.coreDb.db
      .prepare("DELETE FROM plugin_states WHERE plugin_id = ?")
      .run(id);
    return Number(info.changes ?? 0) > 0;
  }

  // ---------- plugin_snapshots ----------

  public getPluginSnapshot(
    pluginId: string,
    sourceId: string,
    scopeKey = "",
  ): PluginSnapshotRecord | null {
    const id = assertValidPluginId(pluginId);
    const srcId = assertValidPluginId(sourceId);
    const row = this.ctx.coreDb.db
      .prepare(
        `SELECT plugin_id, source_id, scope_key, status, payload_json, summary_json, error, fetched_at, expires_at, duration_ms
         FROM plugin_snapshots
         WHERE plugin_id = ? AND source_id = ? AND scope_key = ?`,
      )
      .get(id, srcId, scopeKey) as Record<string, unknown> | undefined;
    return row ? mapPluginSnapshotRow(row) : null;
  }

  public listPluginSnapshots(pluginId?: string): PluginSnapshotRecord[] {
    const rows = pluginId
      ? (this.ctx.coreDb.db
          .prepare(
            `SELECT plugin_id, source_id, scope_key, status, payload_json, summary_json, error, fetched_at, expires_at, duration_ms
             FROM plugin_snapshots
             WHERE plugin_id = ?
             ORDER BY source_id ASC, scope_key ASC`,
          )
          .all(assertValidPluginId(pluginId)) as Array<Record<string, unknown>>)
      : (this.ctx.coreDb.db
          .prepare(
            `SELECT plugin_id, source_id, scope_key, status, payload_json, summary_json, error, fetched_at, expires_at, duration_ms
             FROM plugin_snapshots
             ORDER BY plugin_id ASC, source_id ASC, scope_key ASC`,
          )
          .all() as Array<Record<string, unknown>>);
    return rows.map(mapPluginSnapshotRow);
  }

  public upsertPluginSnapshot(params: UpsertPluginSnapshotParams): PluginSnapshotRecord {
    const pluginId = assertValidPluginId(params.pluginId);
    const sourceId = assertValidPluginId(params.sourceId);
    const scopeKey = typeof params.scopeKey === "string" ? params.scopeKey.slice(0, 128) : "";
    const status = PluginSnapshotStatusSchema.parse(params.status);
    const fetchedAt = params.fetchedAt ?? Date.now();
    const expiresAt = params.expiresAt ?? null;
    const durationMs =
      params.durationMs !== undefined && params.durationMs !== null
        ? Math.max(0, Math.trunc(params.durationMs))
        : null;

    const payloadJson =
      params.payload !== undefined && params.payload !== null
        ? JSON.stringify(params.payload)
        : null;
    const summaryJson =
      params.summary !== undefined && params.summary !== null
        ? JSON.stringify(params.summary)
        : null;
    const error = params.error ?? null;

    this.ctx.coreDb.db
      .prepare(
        `INSERT INTO plugin_snapshots (
          plugin_id, source_id, scope_key, status, payload_json, summary_json, error, fetched_at, expires_at, duration_ms
        ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
        ON CONFLICT(plugin_id, source_id, scope_key) DO UPDATE SET
          status = excluded.status,
          payload_json = excluded.payload_json,
          summary_json = excluded.summary_json,
          error = excluded.error,
          fetched_at = excluded.fetched_at,
          expires_at = excluded.expires_at,
          duration_ms = excluded.duration_ms`,
      )
      .run(
        pluginId,
        sourceId,
        scopeKey,
        status,
        payloadJson,
        summaryJson,
        error,
        fetchedAt,
        expiresAt,
        durationMs,
      );

    return {
      pluginId,
      sourceId,
      scopeKey,
      status,
      payload: params.payload ?? null,
      summary: params.summary ?? null,
      error,
      fetchedAt,
      expiresAt,
      durationMs,
    };
  }

  public deletePluginSnapshots(pluginId: string): number {
    const id = assertValidPluginId(pluginId);
    const info = this.ctx.coreDb.db
      .prepare("DELETE FROM plugin_snapshots WHERE plugin_id = ?")
      .run(id);
    return Number(info.changes ?? 0);
  }

  // ---------- plugin_kv ----------

  public getPluginKv(pluginId: string, key: string): PluginKvRecord | null {
    const id = assertValidPluginId(pluginId);
    const safeKey = assertValidKvKey(key);
    const row = this.ctx.coreDb.db
      .prepare(
        `SELECT plugin_id, key, value_json, updated_at
         FROM plugin_kv
         WHERE plugin_id = ? AND key = ?`,
      )
      .get(id, safeKey) as Record<string, unknown> | undefined;
    return row ? mapPluginKvRow(row) : null;
  }

  public listPluginKv(pluginId: string): PluginKvRecord[] {
    const id = assertValidPluginId(pluginId);
    const rows = this.ctx.coreDb.db
      .prepare(
        `SELECT plugin_id, key, value_json, updated_at
         FROM plugin_kv
         WHERE plugin_id = ?
         ORDER BY key ASC`,
      )
      .all(id) as Array<Record<string, unknown>>;
    return rows.map(mapPluginKvRow);
  }

  public setPluginKv(
    pluginId: string,
    key: string,
    value: unknown,
    now = Date.now(),
  ): PluginKvRecord {
    const id = assertValidPluginId(pluginId);
    const safeKey = assertValidKvKey(key);
    const serialized = JSON.stringify(value === undefined ? null : value);
    if (Buffer.byteLength(serialized, "utf-8") > PLUGIN_KV_MAX_VALUE_BYTES) {
      throw new GuardrailError(
        "PLUGIN_KV_VALUE_TOO_LARGE",
        `Plugin KV value exceeds maximum size of ${PLUGIN_KV_MAX_VALUE_BYTES} bytes`,
      );
    }

    this.ctx.coreDb.db
      .prepare(
        `INSERT INTO plugin_kv (plugin_id, key, value_json, updated_at)
         VALUES (?, ?, ?, ?)
         ON CONFLICT(plugin_id, key) DO UPDATE SET
           value_json = excluded.value_json,
           updated_at = excluded.updated_at`,
      )
      .run(id, safeKey, serialized, now);

    return {
      pluginId: id,
      key: safeKey,
      value: JSON.parse(serialized) as unknown,
      updatedAt: now,
    };
  }

  public deletePluginKv(pluginId: string, key: string): boolean {
    const id = assertValidPluginId(pluginId);
    const safeKey = assertValidKvKey(key);
    const info = this.ctx.coreDb.db
      .prepare("DELETE FROM plugin_kv WHERE plugin_id = ? AND key = ?")
      .run(id, safeKey);
    return Number(info.changes ?? 0) > 0;
  }
}
