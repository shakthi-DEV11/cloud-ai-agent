// Migration: persistent cloud agent sessions (OpenCode, PicoClaw, Nanobot)
// Created: 2026-12-13
//
// DOWN: reversible (DROP INDEX, DROP TABLE)

import type { Db } from '../types.js';

export function up(db: Db): void {
  db.exec(`
    CREATE TABLE IF NOT EXISTS agent_sessions (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      agent TEXT NOT NULL,
      session_key TEXT NOT NULL UNIQUE,
      external_session_id TEXT,
      title TEXT NOT NULL DEFAULT '',
      model TEXT,
      messages_json TEXT NOT NULL DEFAULT '[]',
      memory_summary TEXT,
      created_at_ms INTEGER NOT NULL,
      updated_at_ms INTEGER NOT NULL
    );

    CREATE INDEX IF NOT EXISTS idx_agent_sessions_agent_updated
      ON agent_sessions (agent, updated_at_ms DESC);
  `);
}

export function down(db: Db): void {
  db.exec(`
    DROP INDEX IF EXISTS idx_agent_sessions_agent_updated;
    DROP TABLE IF EXISTS agent_sessions;
  `);
}
