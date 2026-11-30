import { neon } from '@neondatabase/serverless';

export type Row = Record<string, any>;
export interface Db {
  query(text: string, params?: any[]): Promise<Row[]>;
}

let current: Db | null = null;

export function setDb(db: Db) {
  current = db;
}

export function getDb(): Db {
  if (current) return current;
  const url = process.env.DATABASE_URL;
  if (!url) throw new Error('DATABASE_URL is not set');
  const sql = neon(url);
  current = { query: async (text, params = []) => (await sql.query(text, params)) as Row[] };
  return current;
}

const SCHEMA = [
  `CREATE TABLE IF NOT EXISTS runs (
    id text PRIMARY KEY,
    event_id text NOT NULL,
    event_name text NOT NULL,
    capacity integer NOT NULL,
    host_email text NOT NULL,
    reminder_gap_minutes double precision NOT NULL,
    rsvp_window_minutes double precision NOT NULL,
    status text NOT NULL DEFAULT 'open',
    started_at timestamptz NOT NULL,
    closes_at timestamptz NOT NULL,
    closed_at timestamptz,
    created_at timestamptz NOT NULL DEFAULT now()
  )`,
  `CREATE TABLE IF NOT EXISTS guests (
    run_id text NOT NULL,
    guest_id text NOT NULL,
    position integer NOT NULL,
    name text NOT NULL,
    email text NOT NULL,
    vip boolean NOT NULL DEFAULT false,
    status text NOT NULL DEFAULT 'pending',
    plus_ones integer NOT NULL DEFAULT 0,
    dietary text NOT NULL DEFAULT '[]',
    replied_at timestamptz,
    first_email_at timestamptz,
    reminders_sent integer NOT NULL DEFAULT 0,
    clarifications_sent integer NOT NULL DEFAULT 0,
    final_status text,
    final_seats integer,
    PRIMARY KEY (run_id, guest_id)
  )`,
  `CREATE TABLE IF NOT EXISTS emails (
    id bigserial PRIMARY KEY,
    run_id text,
    guest_id text,
    direction text NOT NULL,
    kind text NOT NULL,
    to_addr text NOT NULL,
    subject text NOT NULL,
    body text NOT NULL,
    status text NOT NULL,
    error text,
    created_at timestamptz NOT NULL DEFAULT now()
  )`,
  `ALTER TABLE emails ADD COLUMN IF NOT EXISTS attempts integer NOT NULL DEFAULT 1`,
  `CREATE INDEX IF NOT EXISTS emails_run_idx ON emails (run_id, id)`,
  `CREATE INDEX IF NOT EXISTS runs_event_idx ON runs (event_id, created_at)`,
];

const ready = new WeakSet<Db>();
export async function ensureSchema(db: Db) {
  if (ready.has(db)) return;
  for (const stmt of SCHEMA) await db.query(stmt);
  ready.add(db);
}
