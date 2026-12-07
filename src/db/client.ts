import Database from 'better-sqlite3';
import { mkdirSync } from 'node:fs';
import { dirname } from 'node:path';
import { getEnv } from '../config/env.js';
import logger from '../config/logger.js';

export type TenantStatus = 'pending' | 'approved' | 'rejected' | 'suspended';
export type SessionStatus = 'none' | 'qr_pending' | 'active' | 'expired' | 'error';
export type FilterMode = 'all' | 'keywords';
export type JobStatus = 'pending' | 'running' | 'done' | 'failed';

export type TenantRow = {
  id: number;
  zalo_bot_user_id: string;
  display_name: string | null;
  status: TenantStatus;
  relay_enabled: number;
  created_at: string;
  updated_at: string;
};

export type SessionRow = {
  tenant_id: number;
  session_path: string | null;
  zalo_own_id: string | null;
  status: SessionStatus;
  last_error: string | null;
  updated_at: string;
};

export type ForwardRuleRow = {
  id: number;
  tenant_id: number;
  source_group_id: string;
  filter_mode: FilterMode;
  enabled: number;
  include_updates: number;
  created_at: string;
  updated_at: string;
};

let db: Database.Database | null = null;

const SCHEMA_VERSION = 11;

export function getDb(): Database.Database {
  if (db) return db;
  const path = getEnv().DATABASE_PATH;
  mkdirSync(dirname(path), { recursive: true });
  db = new Database(path);
  db.pragma('journal_mode = WAL');
  db.pragma('foreign_keys = ON');
  migrate(db);
  return db;
}

function migrate(database: Database.Database): void {
  database.exec(`
    CREATE TABLE IF NOT EXISTS schema_meta (
      key TEXT PRIMARY KEY,
      value TEXT NOT NULL
    );
  `);

  const row = database
    .prepare(`SELECT value FROM schema_meta WHERE key = 'version'`)
    .get() as { value: string } | undefined;
  const version = row ? Number(row.value) : 0;

  if (version < 1) {
    database.exec(`
      CREATE TABLE IF NOT EXISTS tenants (
        id INTEGER PRIMARY KEY AUTOINCREMENT,
        zalo_bot_user_id TEXT NOT NULL UNIQUE,
        display_name TEXT,
        status TEXT NOT NULL DEFAULT 'pending'
          CHECK (status IN ('pending','approved','rejected','suspended')),
        relay_enabled INTEGER NOT NULL DEFAULT 1,
        created_at TEXT NOT NULL DEFAULT (datetime('now')),
        updated_at TEXT NOT NULL DEFAULT (datetime('now'))
      );

      CREATE TABLE IF NOT EXISTS sessions (
        tenant_id INTEGER PRIMARY KEY REFERENCES tenants(id) ON DELETE CASCADE,
        session_path TEXT,
        zalo_own_id TEXT,
        status TEXT NOT NULL DEFAULT 'none'
          CHECK (status IN ('none','qr_pending','active','expired','error')),
        last_error TEXT,
        updated_at TEXT NOT NULL DEFAULT (datetime('now'))
      );

      CREATE TABLE IF NOT EXISTS groups_cache (
        tenant_id INTEGER NOT NULL REFERENCES tenants(id) ON DELETE CASCADE,
        group_id TEXT NOT NULL,
        name TEXT,
        last_seen_at INTEGER NOT NULL DEFAULT 0,
        PRIMARY KEY (tenant_id, group_id)
      );

      CREATE TABLE IF NOT EXISTS forward_rules (
        id INTEGER PRIMARY KEY AUTOINCREMENT,
        tenant_id INTEGER NOT NULL REFERENCES tenants(id) ON DELETE CASCADE,
        source_group_id TEXT NOT NULL,
        filter_mode TEXT NOT NULL DEFAULT 'all'
          CHECK (filter_mode IN ('all','keywords')),
        enabled INTEGER NOT NULL DEFAULT 1,
        include_updates INTEGER NOT NULL DEFAULT 0,
        created_at TEXT NOT NULL DEFAULT (datetime('now')),
        updated_at TEXT NOT NULL DEFAULT (datetime('now'))
      );

      CREATE INDEX IF NOT EXISTS idx_rules_tenant_source
        ON forward_rules(tenant_id, source_group_id, enabled);

      CREATE TABLE IF NOT EXISTS rule_targets (
        rule_id INTEGER NOT NULL REFERENCES forward_rules(id) ON DELETE CASCADE,
        dest_group_id TEXT NOT NULL,
        PRIMARY KEY (rule_id, dest_group_id)
      );

      CREATE TABLE IF NOT EXISTS rule_keywords (
        rule_id INTEGER NOT NULL REFERENCES forward_rules(id) ON DELETE CASCADE,
        keyword TEXT NOT NULL,
        PRIMARY KEY (rule_id, keyword)
      );

      CREATE TABLE IF NOT EXISTS processed_messages (
        tenant_id INTEGER NOT NULL,
        message_id TEXT NOT NULL,
        processed_at TEXT NOT NULL DEFAULT (datetime('now')),
        PRIMARY KEY (tenant_id, message_id)
      );

      CREATE TABLE IF NOT EXISTS forward_jobs (
        id INTEGER PRIMARY KEY AUTOINCREMENT,
        tenant_id INTEGER NOT NULL,
        type TEXT NOT NULL DEFAULT 'forward_item',
        status TEXT NOT NULL DEFAULT 'pending'
          CHECK (status IN ('pending','running','done','failed')),
        payload TEXT NOT NULL,
        attempts INTEGER NOT NULL DEFAULT 0,
        max_attempts INTEGER NOT NULL DEFAULT 3,
        last_error TEXT,
        next_run_at TEXT NOT NULL DEFAULT (datetime('now')),
        created_at TEXT NOT NULL DEFAULT (datetime('now')),
        updated_at TEXT NOT NULL DEFAULT (datetime('now'))
      );

      CREATE INDEX IF NOT EXISTS idx_jobs_status_next
        ON forward_jobs(status, next_run_at);

      CREATE TABLE IF NOT EXISTS bot_conversations (
        zalo_bot_user_id TEXT PRIMARY KEY,
        state TEXT NOT NULL DEFAULT 'idle',
        data TEXT NOT NULL DEFAULT '{}',
        updated_at TEXT NOT NULL DEFAULT (datetime('now'))
      );
    `);

    database
      .prepare(
        `INSERT INTO schema_meta(key, value) VALUES('version', ?)
         ON CONFLICT(key) DO UPDATE SET value = excluded.value`,
      )
      .run('1');
    logger.info({ version: 1 }, 'DB migrated');
  }

  const rowAfter = database
    .prepare(`SELECT value FROM schema_meta WHERE key = 'version'`)
    .get() as { value: string } | undefined;
  const current = rowAfter ? Number(rowAfter.value) : 0;

  if (current < 2) {
    database.exec(`
      CREATE TABLE IF NOT EXISTS admins (
        zalo_bot_user_id TEXT PRIMARY KEY,
        display_name TEXT,
        created_at TEXT NOT NULL DEFAULT (datetime('now'))
      );
    `);
    database
      .prepare(
        `INSERT INTO schema_meta(key, value) VALUES('version', ?)
         ON CONFLICT(key) DO UPDATE SET value = excluded.value`,
      )
      .run('2');
    logger.info({ version: 2 }, 'DB migrated');
  }

  const after2 = database
    .prepare(`SELECT value FROM schema_meta WHERE key = 'version'`)
    .get() as { value: string } | undefined;
  const ver2 = after2 ? Number(after2.value) : 0;

  if (ver2 < 3) {
    database.exec(`
      CREATE TABLE IF NOT EXISTS signal_order_msgs (
        tenant_id INTEGER NOT NULL,
        dest_group_id TEXT NOT NULL,
        order_key TEXT NOT NULL,
        kind TEXT NOT NULL CHECK (kind IN ('pending','filled')),
        msg_id TEXT NOT NULL,
        cli_msg_id TEXT NOT NULL DEFAULT '',
        uid_from TEXT NOT NULL,
        content TEXT NOT NULL,
        msg_type TEXT NOT NULL DEFAULT 'webchat',
        ts TEXT NOT NULL,
        ttl INTEGER NOT NULL DEFAULT 0,
        updated_at TEXT NOT NULL DEFAULT (datetime('now')),
        PRIMARY KEY (tenant_id, dest_group_id, order_key)
      );
      CREATE INDEX IF NOT EXISTS idx_signal_order_msg_id
        ON signal_order_msgs(tenant_id, dest_group_id, msg_id);
    `);
    database
      .prepare(
        `INSERT INTO schema_meta(key, value) VALUES('version', ?)
         ON CONFLICT(key) DO UPDATE SET value = excluded.value`,
      )
      .run('3');
    logger.info({ version: 3 }, 'DB migrated');
  }

  const after3 = database
    .prepare(`SELECT value FROM schema_meta WHERE key = 'version'`)
    .get() as { value: string } | undefined;
  const ver3 = after3 ? Number(after3.value) : 0;

  if (ver3 < 4) {
    database.exec(`
      CREATE TABLE IF NOT EXISTS signal_events (
        id INTEGER PRIMARY KEY AUTOINCREMENT,
        tenant_id INTEGER NOT NULL,
        source_group_id TEXT NOT NULL,
        source_message_id TEXT NOT NULL,
        source_ts INTEGER,
        dest_group_id TEXT NOT NULL,
        dest_message_id TEXT,
        sender_name TEXT,
        kind TEXT NOT NULL DEFAULT 'other',
        code TEXT,
        ticket TEXT,
        side TEXT,
        product TEXT,
        order_key TEXT,
        entry_price TEXT,
        sl_price TEXT,
        tp_price TEXT,
        hit_price TEXT,
        pnl_usd TEXT,
        tp_level TEXT,
        signal_time TEXT,
        raw_text TEXT NOT NULL,
        forwarded_text TEXT NOT NULL,
        reformatted INTEGER NOT NULL DEFAULT 0,
        parsed_json TEXT,
        created_at TEXT NOT NULL DEFAULT (datetime('now')),
        UNIQUE (tenant_id, source_message_id, dest_group_id)
      );
      CREATE INDEX IF NOT EXISTS idx_signal_events_code
        ON signal_events(tenant_id, code, id);
      CREATE INDEX IF NOT EXISTS idx_signal_events_order
        ON signal_events(tenant_id, order_key, id);
      CREATE INDEX IF NOT EXISTS idx_signal_events_kind
        ON signal_events(tenant_id, kind, id);
    `);
    database
      .prepare(
        `INSERT INTO schema_meta(key, value) VALUES('version', ?)
         ON CONFLICT(key) DO UPDATE SET value = excluded.value`,
      )
      .run('4');
    logger.info({ version: 4 }, 'DB migrated');
  }

  const after4 = database
    .prepare(`SELECT value FROM schema_meta WHERE key = 'version'`)
    .get() as { value: string } | undefined;
  const ver4 = after4 ? Number(after4.value) : 0;

  if (ver4 < 5) {
    database.exec(`
      CREATE TABLE IF NOT EXISTS telegram_topics (
        telegram_topic_id INTEGER PRIMARY KEY,
        tenant_id INTEGER NOT NULL REFERENCES tenants(id) ON DELETE CASCADE,
        rule_id INTEGER REFERENCES forward_rules(id) ON DELETE SET NULL,
        source_group_id TEXT NOT NULL,
        telegram_chat_id TEXT NOT NULL,
        topic_title TEXT,
        inbound_only INTEGER NOT NULL DEFAULT 0,
        topic_missing INTEGER NOT NULL DEFAULT 0,
        created_at TEXT NOT NULL DEFAULT (datetime('now')),
        UNIQUE (tenant_id, source_group_id, telegram_chat_id)
      );
      CREATE INDEX IF NOT EXISTS idx_telegram_topics_rule
        ON telegram_topics(rule_id);
      CREATE INDEX IF NOT EXISTS idx_telegram_topics_tenant
        ON telegram_topics(tenant_id);
    `);
    database
      .prepare(
        `INSERT INTO schema_meta(key, value) VALUES('version', ?)
         ON CONFLICT(key) DO UPDATE SET value = excluded.value`,
      )
      .run('5');
    logger.info({ version: 5 }, 'DB migrated');
  }

  const after5 = database
    .prepare(`SELECT value FROM schema_meta WHERE key = 'version'`)
    .get() as { value: string } | undefined;
  const ver5 = after5 ? Number(after5.value) : 0;

  if (ver5 < 6) {
    database.exec(`
      CREATE TABLE IF NOT EXISTS tenant_telegram (
        tenant_id INTEGER PRIMARY KEY REFERENCES tenants(id) ON DELETE CASCADE,
        forum_group_id TEXT NOT NULL UNIQUE,
        admin_ids TEXT NOT NULL DEFAULT '',
        enabled INTEGER NOT NULL DEFAULT 1,
        updated_at TEXT NOT NULL DEFAULT (datetime('now'))
      );
      CREATE INDEX IF NOT EXISTS idx_tenant_telegram_forum
        ON tenant_telegram(forum_group_id);
    `);
    database
      .prepare(
        `INSERT INTO schema_meta(key, value) VALUES('version', ?)
         ON CONFLICT(key) DO UPDATE SET value = excluded.value`,
      )
      .run('6');
    logger.info({ version: 6 }, 'DB migrated');
  }

  const after6 = database
    .prepare(`SELECT value FROM schema_meta WHERE key = 'version'`)
    .get() as { value: string } | undefined;
  const ver6 = after6 ? Number(after6.value) : 0;

  if (ver6 < 7) {
    database.exec(`
      ALTER TABLE telegram_topics
        ADD COLUMN thread_kind TEXT NOT NULL DEFAULT 'group';
    `);
    database
      .prepare(
        `INSERT INTO schema_meta(key, value) VALUES('version', ?)
         ON CONFLICT(key) DO UPDATE SET value = excluded.value`,
      )
      .run('7');
    logger.info({ version: 7 }, 'DB migrated');
  }

  const after7 = database
    .prepare(`SELECT value FROM schema_meta WHERE key = 'version'`)
    .get() as { value: string } | undefined;
  const ver7 = after7 ? Number(after7.value) : 0;

  if (ver7 < 8) {
    database.exec(`
      CREATE TABLE IF NOT EXISTS message_links (
        id INTEGER PRIMARY KEY AUTOINCREMENT,
        tenant_id INTEGER NOT NULL REFERENCES tenants(id) ON DELETE CASCADE,
        direction TEXT NOT NULL,
        zalo_msg_id TEXT NOT NULL,
        zalo_cli_msg_id TEXT,
        zalo_uid_from TEXT,
        zalo_thread_id TEXT NOT NULL,
        thread_kind TEXT NOT NULL DEFAULT 'group',
        telegram_chat_id TEXT NOT NULL,
        telegram_message_id INTEGER NOT NULL,
        telegram_topic_id INTEGER,
        body_text TEXT,
        created_at TEXT NOT NULL DEFAULT (datetime('now'))
      );
      CREATE UNIQUE INDEX IF NOT EXISTS idx_message_links_zalo
        ON message_links(tenant_id, zalo_msg_id);
      CREATE UNIQUE INDEX IF NOT EXISTS idx_message_links_tg
        ON message_links(tenant_id, telegram_chat_id, telegram_message_id);
      CREATE INDEX IF NOT EXISTS idx_message_links_topic
        ON message_links(telegram_topic_id);
    `);
    database
      .prepare(
        `INSERT INTO schema_meta(key, value) VALUES('version', ?)
         ON CONFLICT(key) DO UPDATE SET value = excluded.value`,
      )
      .run('8');
    logger.info({ version: 8 }, 'DB migrated');
  }

  const after8 = database
    .prepare(`SELECT value FROM schema_meta WHERE key = 'version'`)
    .get() as { value: string } | undefined;
  const ver8 = after8 ? Number(after8.value) : 0;

  if (ver8 < 9) {
    database.exec(`
      CREATE TABLE IF NOT EXISTS friends_cache (
        tenant_id INTEGER NOT NULL REFERENCES tenants(id) ON DELETE CASCADE,
        user_id TEXT NOT NULL,
        name TEXT,
        last_seen_at INTEGER NOT NULL DEFAULT 0,
        PRIMARY KEY (tenant_id, user_id)
      );
      CREATE INDEX IF NOT EXISTS idx_friends_cache_recent
        ON friends_cache(tenant_id, last_seen_at DESC);
    `);
    database
      .prepare(
        `INSERT INTO schema_meta(key, value) VALUES('version', ?)
         ON CONFLICT(key) DO UPDATE SET value = excluded.value`,
      )
      .run('9');
    logger.info({ version: 9 }, 'DB migrated');
  }

  const after9 = database
    .prepare(`SELECT value FROM schema_meta WHERE key = 'version'`)
    .get() as { value: string } | undefined;
  const ver9 = after9 ? Number(after9.value) : 0;

  if (ver9 < 10) {
    database.exec(`
      ALTER TABLE tenant_telegram ADD COLUMN dm_inbox_topic_id INTEGER;
      ALTER TABLE tenant_telegram ADD COLUMN dm_inbox_enabled INTEGER NOT NULL DEFAULT 0;
    `);
    database
      .prepare(
        `INSERT INTO schema_meta(key, value) VALUES('version', ?)
         ON CONFLICT(key) DO UPDATE SET value = excluded.value`,
      )
      .run('10');
    logger.info({ version: 10 }, 'DB migrated');
  }

  const after10 = database
    .prepare(`SELECT value FROM schema_meta WHERE key = 'version'`)
    .get() as { value: string } | undefined;
  const ver10 = after10 ? Number(after10.value) : 0;

  if (ver10 < 11) {
    database.exec(`
      ALTER TABLE tenant_telegram ADD COLUMN group_inbox_topic_id INTEGER;
      ALTER TABLE tenant_telegram ADD COLUMN group_inbox_enabled INTEGER NOT NULL DEFAULT 0;
    `);
    database
      .prepare(
        `INSERT INTO schema_meta(key, value) VALUES('version', ?)
         ON CONFLICT(key) DO UPDATE SET value = excluded.value`,
      )
      .run(String(SCHEMA_VERSION));
    logger.info({ version: SCHEMA_VERSION }, 'DB migrated');
  }
}

/** Test helper — close and clear singleton */
export function closeDb(): void {
  if (db) {
    db.close();
    db = null;
  }
}
