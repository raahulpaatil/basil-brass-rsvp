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
  // v2: outbox + reply history. Every inbound reply keeps its reading so guest state can be recomputed from history.
  `CREATE SEQUENCE IF NOT EXISTS email_rev_seq`,
  `ALTER TABLE emails ADD COLUMN IF NOT EXISTS claimed_at timestamptz`,
  `ALTER TABLE emails ADD COLUMN IF NOT EXISTS intent text`,
  `ALTER TABLE emails ADD COLUMN IF NOT EXISTS plus_ones integer NOT NULL DEFAULT 0`,
  `ALTER TABLE emails ADD COLUMN IF NOT EXISTS dietary text NOT NULL DEFAULT '[]'`,
  `ALTER TABLE emails ADD COLUMN IF NOT EXISTS source text`,
  `ALTER TABLE emails ADD COLUMN IF NOT EXISTS model text`,
  `ALTER TABLE emails ADD COLUMN IF NOT EXISTS note text`,
  `ALTER TABLE emails ADD COLUMN IF NOT EXISTS received_at timestamptz`,
  `ALTER TABLE emails ADD COLUMN IF NOT EXISTS rev bigint NOT NULL DEFAULT nextval('email_rev_seq')`,
  `ALTER TABLE emails ADD COLUMN IF NOT EXISTS review_attempts integer NOT NULL DEFAULT 0`,
  `ALTER TABLE emails ADD COLUMN IF NOT EXISTS next_review_at timestamptz`,
  `ALTER TABLE guests ADD COLUMN IF NOT EXISTS applied_rev bigint NOT NULL DEFAULT 0`,
  // Upgrade support: the guest state that existed before reply history was kept per reply (see MIGRATIONS below).
  `ALTER TABLE guests ADD COLUMN IF NOT EXISTS baseline_status text`,
  `ALTER TABLE guests ADD COLUMN IF NOT EXISTS baseline_plus_ones integer`,
  `ALTER TABLE guests ADD COLUMN IF NOT EXISTS baseline_dietary text`,
  `ALTER TABLE guests ADD COLUMN IF NOT EXISTS baseline_replied_at timestamptz`,
  `ALTER TABLE guests ADD COLUMN IF NOT EXISTS optout_at timestamptz`,
  `CREATE TABLE IF NOT EXISTS traces (
    id bigserial PRIMARY KEY,
    run_id text,
    email_id bigint,
    name text NOT NULL,
    status text NOT NULL,
    http_status integer,
    error text,
    created_at timestamptz NOT NULL DEFAULT now()
  )`,
  // Real-email mode: every inbox message is claimed once (so a message is never processed twice), and the poll is rate limited.
  `CREATE TABLE IF NOT EXISTS inbox_seen (
    message_id text PRIMARY KEY,
    status text NOT NULL,
    detail text,
    run_id text,
    claimed_at timestamptz NOT NULL DEFAULT now()
  )`,
  `CREATE TABLE IF NOT EXISTS poll_state (
    id text PRIMARY KEY,
    last_at timestamptz NOT NULL,
    last_error text,
    last_ok_at timestamptz
  )`,
  // Who is driving the clock? Every tick is logged with its source (pinger, chain, upload, page...), so it can be proven.
  `CREATE TABLE IF NOT EXISTS tick_log (
    id bigserial PRIMARY KEY,
    at timestamptz NOT NULL,
    source text NOT NULL,
    open_runs integer NOT NULL DEFAULT 0
  )`,
  `ALTER TABLE tick_log ADD COLUMN IF NOT EXISTS note text`,
  `ALTER TABLE emails ADD COLUMN IF NOT EXISTS ack_for bigint`,
  `CREATE INDEX IF NOT EXISTS emails_run_idx ON emails (run_id, id)`,
  `CREATE INDEX IF NOT EXISTS runs_event_idx ON runs (event_id, created_at)`,
];

// Explicit, idempotent data migration for a database written by the v1 app. It copies STATE that v1 already decided;
// it never infers anything from the text of old emails.
//  1. Guests never touched by v2 (applied_rev = 0) keep their current status, plus-ones, dietary and reply time as the
//     BASELINE that v2 replies build on. A new "maybe" therefore cannot erase an accepted "yes".
//  2. Opt-outs decided by v1 become permanent (optout_at).
//  3. v1 replies still waiting for a second look are retired and shown as such: their reading was already applied by v1
//     and cannot be undone safely, so they are not re-read.
const MIGRATIONS = [
  `UPDATE guests SET baseline_status=status, baseline_plus_ones=plus_ones, baseline_dietary=dietary, baseline_replied_at=replied_at WHERE baseline_status IS NULL AND applied_rev = 0`,
  `UPDATE guests SET optout_at = COALESCE(optout_at, now()) WHERE status='optout' AND optout_at IS NULL`,
  // Messages skipped by an earlier, too-broad automatic-mail rule are re-read once (accepted ones are never touched, so nothing double counts).
  `DELETE FROM inbox_seen WHERE status='ignored' AND detail='automatic reply'`,
  `UPDATE emails SET status='review_expired', note='recorded before v2: reading kept, not re-read' WHERE direction='in' AND status='needs_review' AND intent IS NULL AND received_at IS NULL`,
];

// Exactly-once guard for emails that must never be duplicated. Created separately so a pre-existing duplicate can never take the app down.
const ONCE_INDEX = `CREATE UNIQUE INDEX IF NOT EXISTS emails_once_idx ON emails (run_id, (coalesce(guest_id, '')), kind) WHERE direction = 'out' AND kind IN ('clarify','waitlist','escalation','final')`;

// Per-guest outcome emails of live events. A separate index (the one above already exists in deployed databases).
const ONCE_INDEX2 = `CREATE UNIQUE INDEX IF NOT EXISTS emails_once_idx2 ON emails (run_id, (coalesce(guest_id, '')), kind) WHERE direction = 'out' AND kind IN ('confirmed','not_attending')`;

// One immediate acknowledgement per accepted reply (live events), keyed by the reply it answers.
const ONCE_INDEX3 = `CREATE UNIQUE INDEX IF NOT EXISTS emails_ack_idx ON emails (run_id, ack_for) WHERE kind = 'ack'`;

const ONCE_INDEX4 = `CREATE UNIQUE INDEX IF NOT EXISTS emails_late_idx ON emails (run_id, (coalesce(guest_id, '')), kind) WHERE direction = 'out' AND kind = 'late'`;

const ready = new WeakSet<Db>();
export async function ensureSchema(db: Db) {
  if (ready.has(db)) return;
  for (const stmt of SCHEMA) await db.query(stmt);
  for (const stmt of MIGRATIONS) await db.query(stmt);
  try { await db.query(ONCE_INDEX); } catch (e) { console.error('once-index not created', String(e).slice(0, 120)); }
  try { await db.query(ONCE_INDEX2); } catch (e) { console.error('once-index2 not created', String(e).slice(0, 120)); }
  try { await db.query(ONCE_INDEX3); } catch (e) { console.error('ack-index not created', String(e).slice(0, 120)); }
  try { await db.query(ONCE_INDEX4); } catch (e) { console.error('late-index not created', String(e).slice(0, 120)); }
  ready.add(db);
}
