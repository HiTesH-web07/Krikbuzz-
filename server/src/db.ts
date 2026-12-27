import { mkdirSync } from 'node:fs';
import { join } from 'node:path';
import { PGlite } from '@electric-sql/pglite';
import pg from 'pg';
import type { Config } from './config';

type Row = Record<string, any>;
export interface Queryable {
  query<T extends Row = Row>(sql: string, params?: unknown[]): Promise<T[]>;
}
export interface Db extends Queryable {
  tx<T>(fn: (q: Queryable) => Promise<T>): Promise<T>;
  /**
   * Holds a named lock for as long as this process lives. Resolves to null if another
   * process has it. `onLost` fires if the connection holding it drops.
   */
  tryLock(key: number, onLost: () => void): Promise<{ release(): Promise<void> } | null>;
  close(): Promise<void>;
}

const SCHEMA = /* sql */ `
CREATE TABLE IF NOT EXISTS settings (key text PRIMARY KEY, value text NOT NULL);
CREATE TABLE IF NOT EXISTS users (
  id uuid PRIMARY KEY,
  email text NOT NULL UNIQUE,
  name text NOT NULL,
  password_hash text NOT NULL,
  role text NOT NULL DEFAULT 'fan' CHECK (role IN ('fan', 'admin')),
  created_at timestamptz NOT NULL DEFAULT now()
);
CREATE TABLE IF NOT EXISTS matches (
  id text PRIMARY KEY,
  title text NOT NULL,
  venue text NOT NULL,
  status text NOT NULL CHECK (status IN ('live', 'upcoming', 'completed')),
  last_seq integer NOT NULL DEFAULT 0,
  state jsonb NOT NULL,
  sort integer NOT NULL DEFAULT 0
);
CREATE TABLE IF NOT EXISTS balls (
  match_id text NOT NULL REFERENCES matches(id),
  seq integer NOT NULL,
  cycle integer NOT NULL,
  innings smallint NOT NULL,
  over_no smallint NOT NULL,
  payload jsonb NOT NULL,
  commentary text,
  commentary_source text,
  created_at timestamptz NOT NULL DEFAULT now(),
  PRIMARY KEY (match_id, seq)
);
CREATE INDEX IF NOT EXISTS balls_cycle ON balls (match_id, cycle);
CREATE TABLE IF NOT EXISTS predictions (
  user_id uuid NOT NULL REFERENCES users(id),
  match_id text NOT NULL REFERENCES matches(id),
  cycle integer NOT NULL,
  innings smallint NOT NULL,
  over_no smallint NOT NULL,
  bucket text NOT NULL CHECK (bucket IN ('0-5', '6-10', '11+')),
  status text NOT NULL DEFAULT 'pending' CHECK (status IN ('pending', 'scored', 'void')),
  points smallint,
  actual_runs smallint,
  created_at timestamptz NOT NULL DEFAULT now(),
  PRIMARY KEY (match_id, cycle, innings, over_no, user_id)
);
CREATE INDEX IF NOT EXISTS predictions_user ON predictions (match_id, user_id);
CREATE TABLE IF NOT EXISTS chat_messages (
  id bigint GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
  match_id text NOT NULL REFERENCES matches(id),
  user_id uuid NOT NULL REFERENCES users(id),
  name text NOT NULL,
  body text NOT NULL,
  created_at timestamptz NOT NULL DEFAULT now()
);
CREATE INDEX IF NOT EXISTS chat_recent ON chat_messages (match_id, id DESC);
CREATE TABLE IF NOT EXISTS summaries (
  match_id text NOT NULL REFERENCES matches(id),
  cycle integer NOT NULL,
  innings smallint NOT NULL,
  payload jsonb NOT NULL,
  PRIMARY KEY (match_id, cycle, innings)
);
CREATE TABLE IF NOT EXISTS push_subscriptions (
  endpoint text PRIMARY KEY,
  match_id text NOT NULL REFERENCES matches(id),
  keys jsonb NOT NULL,
  created_at timestamptz NOT NULL DEFAULT now()
);`;

export async function openDb(cfg: Pick<Config, 'DATABASE_URL' | 'DATABASE_SSL' | 'DATA_DIR'>): Promise<Db> {
  const db = cfg.DATABASE_URL ? openPostgres(cfg.DATABASE_URL, cfg.DATABASE_SSL) : await openEmbedded(cfg.DATA_DIR);
  await db.tx(async (q) => {
    // Two instances may boot together; take turns creating tables.
    await q.query('SELECT pg_advisory_xact_lock(724001)');
    for (const stmt of SCHEMA.split(/;\s*\n/)) if (stmt.trim()) await q.query(stmt);
  });
  return db;
}

function openPostgres(url: string, ssl: boolean): Db {
  const pool = new pg.Pool({
    connectionString: url, max: 15, statement_timeout: 5000, connectionTimeoutMillis: 5000,
    ssl: ssl ? { rejectUnauthorized: false } : undefined,
  });
  // An idle client can lose its connection; the pool replaces it.
  pool.on('error', () => {});
  return {
    query: async (sql, params) => (await pool.query(sql, params)).rows,
    async tx(fn) {
      const c = await pool.connect();
      try {
        await c.query('BEGIN');
        const out = await fn({ query: async (sql, params) => (await c.query(sql, params)).rows as any });
        await c.query('COMMIT');
        c.release();
        return out;
      } catch (e) {
        await c.query('ROLLBACK').then(() => c.release(), (err) => c.release(err));
        throw e;
      }
    },
    async tryLock(key, onLost) {
      const c = new pg.Client({ connectionString: url, ssl: ssl ? { rejectUnauthorized: false } : undefined, keepAlive: true });
      let held = false;
      const lost = () => { if (held) { held = false; onLost(); } };
      c.on('error', lost);
      c.on('end', lost);
      await c.connect();
      const { rows } = await c.query('SELECT pg_try_advisory_lock($1) AS ok', [key]);
      if (!rows[0].ok) { await c.end(); return null; }
      held = true;
      return { release: async () => { held = false; await c.end(); } };
    },
    close: () => pool.end(),
  };
}

async function openEmbedded(dir: string): Promise<Db> {
  const memory = dir === ':memory:';
  const path = join(dir, 'pg');
  if (!memory) mkdirSync(path, { recursive: true });
  const lite = await PGlite.create(memory ? undefined : path);
  return {
    query: async (sql, params) => (await lite.query(sql, params as any[])).rows as any,
    tx: (fn) => lite.transaction((t) => fn({ query: async (sql, params) => (await t.query(sql, params as any[])).rows as any })) as any,
    tryLock: async () => ({ release: async () => {} }),
    close: () => lite.close(),
  };
}

/** Reads a setting, creating it on first use. Safe when instances race. */
export async function setting(db: Queryable, key: string, create: () => string): Promise<string> {
  await db.query('INSERT INTO settings (key, value) VALUES ($1, $2) ON CONFLICT DO NOTHING', [key, create()]);
  return (await db.query('SELECT value FROM settings WHERE key = $1', [key]))[0].value;
}
