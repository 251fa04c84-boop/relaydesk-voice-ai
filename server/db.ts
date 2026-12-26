import fs from 'node:fs';
import path from 'node:path';
import { DatabaseSync } from 'node:sqlite';

export interface DatabaseHandle {
  db: DatabaseSync;
  dbPath: string;
  close: () => void;
}

export function resolveDefaultDbPath(): string {
  if (process.env.DATABASE_PATH && process.env.DATABASE_PATH.trim()) {
    return path.resolve(process.env.DATABASE_PATH.trim());
  }
  const baseDir = process.env.DATA_DIR && process.env.DATA_DIR.trim()
    ? path.resolve(process.env.DATA_DIR.trim())
    : path.resolve(process.cwd(), 'data');
  return path.join(baseDir, 'relaydesk.sqlite');
}

export function openDatabase(dbPath: string = resolveDefaultDbPath()): DatabaseHandle {
  if (dbPath !== ':memory:') {
    const dir = path.dirname(dbPath);
    fs.mkdirSync(dir, { recursive: true });
  }

  const db = new DatabaseSync(dbPath);
  db.exec('PRAGMA foreign_keys = ON;');
  if (dbPath !== ':memory:') {
    db.exec('PRAGMA journal_mode = WAL;');
    db.exec('PRAGMA synchronous = FULL;');
  }

  db.exec(`
    CREATE TABLE IF NOT EXISTS meta (
      key TEXT PRIMARY KEY,
      value TEXT NOT NULL,
      updated_at TEXT NOT NULL
    );

    CREATE TABLE IF NOT EXISTS sessions (
      token_hash TEXT PRIMARY KEY,
      operator_label TEXT NOT NULL,
      created_at INTEGER NOT NULL,
      expires_at INTEGER NOT NULL
    );

    CREATE TABLE IF NOT EXISTS agents (
      id TEXT PRIMARY KEY,
      name TEXT NOT NULL,
      role TEXT NOT NULL,
      track TEXT NOT NULL,
      track_label TEXT NOT NULL,
      description TEXT NOT NULL,
      greeting TEXT NOT NULL,
      system_prompt TEXT NOT NULL,
      voice TEXT NOT NULL,
      tts_model TEXT NOT NULL,
      twilio_voice TEXT NOT NULL,
      language TEXT NOT NULL,
      voice_style TEXT NOT NULL,
      avatar_url TEXT NOT NULL,
      phone_label TEXT NOT NULL,
      starter_prompts_json TEXT NOT NULL,
      tool_names_json TEXT NOT NULL,
      is_custom INTEGER NOT NULL DEFAULT 0,
      sort_order INTEGER NOT NULL DEFAULT 100
    );

    CREATE TABLE IF NOT EXISTS calls (
      id TEXT PRIMARY KEY,
      agent_id TEXT NOT NULL,
      agent_name TEXT NOT NULL,
      source TEXT NOT NULL,
      status TEXT NOT NULL,
      from_number TEXT,
      twilio_call_sid TEXT,
      started_at TEXT NOT NULL,
      ended_at TEXT,
      duration_sec INTEGER NOT NULL DEFAULT 0,
      avg_latency_ms INTEGER,
      tool_call_count INTEGER NOT NULL DEFAULT 0
    );

    CREATE TABLE IF NOT EXISTS messages (
      id TEXT PRIMARY KEY,
      call_id TEXT NOT NULL,
      seq INTEGER NOT NULL,
      speaker TEXT NOT NULL,
      text TEXT NOT NULL,
      timestamp TEXT NOT NULL,
      latency_ms INTEGER,
      tool_name TEXT,
      tool_args_json TEXT,
      tool_result_json TEXT,
      FOREIGN KEY (call_id) REFERENCES calls(id) ON DELETE CASCADE
    );
    CREATE INDEX IF NOT EXISTS idx_messages_call_seq ON messages(call_id, seq);

    CREATE TABLE IF NOT EXISTS tickets (
      id TEXT PRIMARY KEY,
      code TEXT NOT NULL,
      call_id TEXT NOT NULL,
      caller_issue TEXT NOT NULL,
      location TEXT NOT NULL,
      vehicle_or_unit TEXT NOT NULL,
      severity TEXT NOT NULL,
      assigned_unit TEXT NOT NULL,
      eta_minutes INTEGER NOT NULL,
      status TEXT NOT NULL,
      created_at TEXT NOT NULL,
      execution_mode TEXT NOT NULL DEFAULT 'simulated'
    );

    CREATE TABLE IF NOT EXISTS reservations (
      id TEXT PRIMARY KEY,
      confirmation_code TEXT NOT NULL,
      call_id TEXT NOT NULL,
      guest_name TEXT NOT NULL,
      room_type TEXT NOT NULL,
      check_in_date TEXT NOT NULL,
      nights INTEGER NOT NULL,
      special_request TEXT NOT NULL,
      nightly_rate_usd INTEGER NOT NULL,
      status TEXT NOT NULL,
      created_at TEXT NOT NULL
    );

    CREATE TABLE IF NOT EXISTS lighthouse_logs (
      id TEXT PRIMARY KEY,
      call_id TEXT NOT NULL,
      category TEXT NOT NULL,
      title TEXT NOT NULL,
      detail TEXT NOT NULL,
      created_at TEXT NOT NULL
    );
  `);

  // Add provenance to existing ticket tables without removing existing records.
  const ticketColumns = db.prepare('PRAGMA table_info(tickets)').all() as Array<{ name: string }>;
  if (!ticketColumns.some((column) => column.name === 'execution_mode')) {
    db.exec("ALTER TABLE tickets ADD COLUMN execution_mode TEXT NOT NULL DEFAULT 'simulated'");
  }

  // Preserve one original dispatch record per call, even if its ticket is later deleted.
  db.exec(`
    CREATE TABLE IF NOT EXISTS dispatch_idempotency (
      call_id TEXT PRIMARY KEY,
      ticket_id TEXT NOT NULL,
      confirmation_code TEXT NOT NULL,
      created_at TEXT NOT NULL
    );

    INSERT OR IGNORE INTO dispatch_idempotency (
      call_id, ticket_id, confirmation_code, created_at
    )
    SELECT t.call_id, t.id, t.code, t.created_at
    FROM tickets AS t
    WHERE t.id = (
      SELECT t2.id
      FROM tickets AS t2
      WHERE t2.call_id = t.call_id
      ORDER BY t2.created_at DESC, t2.rowid DESC
      LIMIT 1
    );
  `);

  return {
    db,
    dbPath,
    close: () => {
      try {
        db.close();
      } catch {
        // Already closed
      }
    },
  };
}
