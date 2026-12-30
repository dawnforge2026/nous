import type { DatabaseSync } from "node:sqlite";

const MEMORY_CARD_STATS_V40_NEW_TABLE_SQL = `
CREATE TABLE memory_card_stats_v40_new (
  card_key         TEXT PRIMARY KEY,
  scope            TEXT NOT NULL CHECK(scope IN ('global', 'project', 'pack', 'bot')),
  scope_id         TEXT NOT NULL DEFAULT '',
  category         TEXT NOT NULL CHECK(category IN ('preference', 'env', 'map', 'pitfall')),
  key              TEXT NOT NULL,
  hit_count        INTEGER NOT NULL DEFAULT 0,
  last_hit_at      INTEGER,
  stale_flagged_at INTEGER,
  updated_at       INTEGER NOT NULL
);
`;

export interface MigrationV40Result {
  rebuiltMemoryCardStats: boolean;
}

function memoryCardStatsSupportsPack(db: DatabaseSync): boolean {
  const row = db
    .prepare("SELECT sql FROM sqlite_master WHERE type = 'table' AND name = 'memory_card_stats'")
    .get() as { sql?: string } | undefined;
  const sql = row?.sql ?? "";
  if (!sql) return false;
  return /CHECK\s*\(\s*scope\s+IN\s*\([^)]*'pack'[^)]*\)\s*\)/i.test(sql);
}

/**
 * Standalone, 100% idempotent SQLite migration v40 (Knowledge & Memory OS v2):
 * Rebuilds `memory_card_stats` when its `scope` CHECK constraint lacks `'pack'`,
 * preserving all existing rows, indexes, and verifying `PRAGMA foreign_key_check = 0`.
 */
export function applyMigrationV40(db: DatabaseSync): MigrationV40Result {
  const exists = Boolean(
    db
      .prepare("SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = 'memory_card_stats'")
      .get(),
  );
  if (!exists) {
    db.exec(`
      CREATE TABLE IF NOT EXISTS memory_card_stats (
        card_key         TEXT PRIMARY KEY,
        scope            TEXT NOT NULL CHECK(scope IN ('global', 'project', 'pack', 'bot')),
        scope_id         TEXT NOT NULL DEFAULT '',
        category         TEXT NOT NULL CHECK(category IN ('preference', 'env', 'map', 'pitfall')),
        key              TEXT NOT NULL,
        hit_count        INTEGER NOT NULL DEFAULT 0,
        last_hit_at      INTEGER,
        stale_flagged_at INTEGER,
        updated_at       INTEGER NOT NULL
      );
      CREATE INDEX IF NOT EXISTS idx_memory_card_stats_scope
        ON memory_card_stats(scope, scope_id, category);
    `);
    return { rebuiltMemoryCardStats: false };
  }

  if (memoryCardStatsSupportsPack(db)) {
    return { rebuiltMemoryCardStats: false };
  }

  const fkRow = db.prepare("PRAGMA foreign_keys").get() as { foreign_keys?: number } | undefined;
  const hadForeignKeys = fkRow?.foreign_keys !== 0;

  db.exec("PRAGMA foreign_keys = OFF;");
  try {
    db.exec("BEGIN IMMEDIATE;");
    try {
      db.exec("DROP TABLE IF EXISTS memory_card_stats_v40_new;");
      db.exec(MEMORY_CARD_STATS_V40_NEW_TABLE_SQL);
      db.exec(`
        INSERT INTO memory_card_stats_v40_new (
          card_key, scope, scope_id, category, key, hit_count, last_hit_at, stale_flagged_at, updated_at
        )
        SELECT card_key, scope, scope_id, category, key, hit_count, last_hit_at, stale_flagged_at, updated_at
        FROM memory_card_stats;
      `);
      db.exec("DROP TABLE memory_card_stats;");
      db.exec("ALTER TABLE memory_card_stats_v40_new RENAME TO memory_card_stats;");
      db.exec(
        "CREATE INDEX IF NOT EXISTS idx_memory_card_stats_scope ON memory_card_stats(scope, scope_id, category);",
      );

      const fkViolations = db.prepare("PRAGMA foreign_key_check").all();
      if (fkViolations.length > 0) {
        throw new Error(
          `SQLite v40 migration foreign_key_check failed with ${fkViolations.length} violation(s): ${JSON.stringify(fkViolations.slice(0, 5))}`,
        );
      }

      db.exec("COMMIT;");
    } catch (err) {
      db.exec("ROLLBACK;");
      throw err;
    }
  } finally {
    if (hadForeignKeys) {
      db.exec("PRAGMA foreign_keys = ON;");
    }
  }

  return { rebuiltMemoryCardStats: true };
}
