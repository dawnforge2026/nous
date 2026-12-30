import type { DatabaseSync } from "node:sqlite";

const MEMORY_CARD_STATS_V42_NEW_TABLE_SQL = `
CREATE TABLE memory_card_stats_v42_new (
  card_key         TEXT PRIMARY KEY,
  scope            TEXT NOT NULL CHECK(scope IN ('global', 'project', 'pack', 'bot')),
  scope_id         TEXT NOT NULL DEFAULT '',
  category         TEXT NOT NULL CHECK(category IN ('preference', 'env', 'map', 'pitfall', 'decision')),
  key              TEXT NOT NULL,
  hit_count        INTEGER NOT NULL DEFAULT 0,
  last_hit_at      INTEGER,
  stale_flagged_at INTEGER,
  updated_at       INTEGER NOT NULL
);
`;

export interface MigrationV42Result {
  rebuiltMemoryCardStats: boolean;
}

function memoryCardStatsSupportsDecisionAndPack(db: DatabaseSync): boolean {
  const row = db
    .prepare("SELECT sql FROM sqlite_master WHERE type = 'table' AND name = 'memory_card_stats'")
    .get() as { sql?: string } | undefined;
  const sql = row?.sql ?? "";
  if (!sql) return false;
  const hasPack = /CHECK\s*\(\s*scope\s+IN\s*\([^)]*'pack'[^)]*\)\s*\)/i.test(sql);
  const hasDecision = /CHECK\s*\(\s*category\s+IN\s*\([^)]*'decision'[^)]*\)\s*\)/i.test(sql);
  return hasPack && hasDecision;
}

/**
 * Standalone, 100% idempotent SQLite migration v42 (Knowledge & Memory OS v2 — Phase 2):
 * 1. Rebuilds `memory_card_stats` when its `category` CHECK constraint lacks `'decision'`
 *    (or `scope` lacks `'pack'`), preserving all existing rows & indexes and verifying `PRAGMA foreign_key_check`.
 * 2. Creates materialized hybrid index tables (`knowledge_chunks`, `knowledge_chunks_fts`, `knowledge_embeddings`).
 * 3. Creates volatile `live_state_boards` table with TTL expiry index.
 * 4. Creates `skill_seeds` table for post-turn reusable procedure capture.
 */
export function applyMigrationV42(db: DatabaseSync): MigrationV42Result {
  let rebuiltMemoryCardStats = false;
  const statsExists = Boolean(
    db
      .prepare("SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = 'memory_card_stats'")
      .get(),
  );

  if (!statsExists) {
    db.exec(`
      CREATE TABLE IF NOT EXISTS memory_card_stats (
        card_key         TEXT PRIMARY KEY,
        scope            TEXT NOT NULL CHECK(scope IN ('global', 'project', 'pack', 'bot')),
        scope_id         TEXT NOT NULL DEFAULT '',
        category         TEXT NOT NULL CHECK(category IN ('preference', 'env', 'map', 'pitfall', 'decision')),
        key              TEXT NOT NULL,
        hit_count        INTEGER NOT NULL DEFAULT 0,
        last_hit_at      INTEGER,
        stale_flagged_at INTEGER,
        updated_at       INTEGER NOT NULL
      );
      CREATE INDEX IF NOT EXISTS idx_memory_card_stats_scope
        ON memory_card_stats(scope, scope_id, category);
    `);
  } else if (!memoryCardStatsSupportsDecisionAndPack(db)) {
    const fkRow = db.prepare("PRAGMA foreign_keys").get() as { foreign_keys?: number } | undefined;
    const hadForeignKeys = fkRow?.foreign_keys !== 0;

    db.exec("PRAGMA foreign_keys = OFF;");
    try {
      db.exec("BEGIN IMMEDIATE;");
      try {
        db.exec("DROP TABLE IF EXISTS memory_card_stats_v42_new;");
        db.exec(MEMORY_CARD_STATS_V42_NEW_TABLE_SQL);
        db.exec(`
          INSERT INTO memory_card_stats_v42_new (
            card_key, scope, scope_id, category, key, hit_count, last_hit_at, stale_flagged_at, updated_at
          )
          SELECT card_key, scope, scope_id, category, key, hit_count, last_hit_at, stale_flagged_at, updated_at
          FROM memory_card_stats;
        `);
        db.exec("DROP TABLE memory_card_stats;");
        db.exec("ALTER TABLE memory_card_stats_v42_new RENAME TO memory_card_stats;");
        db.exec(
          "CREATE INDEX IF NOT EXISTS idx_memory_card_stats_scope ON memory_card_stats(scope, scope_id, category);",
        );

        const fkViolations = db.prepare("PRAGMA foreign_key_check").all();
        if (fkViolations.length > 0) {
          throw new Error(
            `SQLite v42 migration foreign_key_check failed with ${fkViolations.length} violation(s): ${JSON.stringify(fkViolations.slice(0, 5))}`,
          );
        }

        db.exec("COMMIT;");
        rebuiltMemoryCardStats = true;
      } catch (err) {
        db.exec("ROLLBACK;");
        throw err;
      }
    } finally {
      if (hadForeignKeys) {
        db.exec("PRAGMA foreign_keys = ON;");
      }
    }
  }

  db.exec(`
    CREATE TABLE IF NOT EXISTS knowledge_chunks (
      chunk_id      TEXT PRIMARY KEY,
      doc_kind      TEXT NOT NULL CHECK(doc_kind IN ('memory','skill','skill_ref','invariant')),
      scope         TEXT NOT NULL,
      scope_id      TEXT NOT NULL DEFAULT '',
      name          TEXT NOT NULL,
      ref_path      TEXT NOT NULL DEFAULT '',
      section_title TEXT NOT NULL DEFAULT '',
      summary       TEXT NOT NULL DEFAULT '',
      content       TEXT NOT NULL,
      entities_json TEXT NOT NULL DEFAULT '[]',
      content_hash  TEXT NOT NULL,
      updated_at    INTEGER NOT NULL
    );
    CREATE INDEX IF NOT EXISTS idx_knowledge_chunks_kind_scope
      ON knowledge_chunks(doc_kind, scope, scope_id);
    CREATE INDEX IF NOT EXISTS idx_knowledge_chunks_name
      ON knowledge_chunks(name);

    CREATE VIRTUAL TABLE IF NOT EXISTS knowledge_chunks_fts USING fts5(
      chunk_id UNINDEXED,
      name,
      section_title,
      summary,
      content,
      entities_text,
      tokenize = 'trigram'
    );

    CREATE TABLE IF NOT EXISTS knowledge_embeddings (
      chunk_id     TEXT PRIMARY KEY,
      model_id     TEXT NOT NULL,
      dim          INTEGER NOT NULL,
      vec_blob     BLOB NOT NULL,
      content_hash TEXT NOT NULL,
      updated_at   INTEGER NOT NULL
    );

    CREATE TABLE IF NOT EXISTS live_state_boards (
      id             TEXT PRIMARY KEY,
      scope          TEXT NOT NULL CHECK(scope IN ('global','project','pack','bot')),
      scope_id       TEXT NOT NULL DEFAULT '',
      key            TEXT NOT NULL,
      summary        TEXT NOT NULL,
      content        TEXT NOT NULL,
      ttl_days       INTEGER NOT NULL DEFAULT 14,
      expires_at     INTEGER NOT NULL,
      source_session TEXT,
      updated_at     INTEGER NOT NULL,
      UNIQUE(scope, scope_id, key)
    );
    CREATE INDEX IF NOT EXISTS idx_live_state_boards_scope
      ON live_state_boards(scope, scope_id);
    CREATE INDEX IF NOT EXISTS idx_live_state_boards_expires
      ON live_state_boards(expires_at);

    CREATE TABLE IF NOT EXISTS skill_seeds (
      id               TEXT PRIMARY KEY,
      bot_id           TEXT,
      project_id       TEXT,
      scope            TEXT NOT NULL DEFAULT 'bot',
      domain_tags_json TEXT NOT NULL DEFAULT '[]',
      title            TEXT NOT NULL,
      problem          TEXT NOT NULL,
      steps_json       TEXT NOT NULL,
      verification     TEXT NOT NULL DEFAULT '',
      source_session   TEXT NOT NULL,
      turn_index       INTEGER,
      status           TEXT NOT NULL DEFAULT 'open' CHECK(status IN ('open','clustered','synthesized','dismissed')),
      cluster_id       TEXT,
      created_at       INTEGER NOT NULL,
      updated_at       INTEGER NOT NULL
    );
    CREATE INDEX IF NOT EXISTS idx_skill_seeds_status_created
      ON skill_seeds(status, created_at DESC);
    CREATE INDEX IF NOT EXISTS idx_skill_seeds_bot_project
      ON skill_seeds(bot_id, project_id);
  `);

  return { rebuiltMemoryCardStats };
}
