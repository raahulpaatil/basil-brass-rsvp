import type { Db } from './db';
import { ensureSchema } from './db';

/**
 * The app drives its own clock so reminders and window-closes never depend on one external pinger:
 *  - every tick, if work is still due soon, schedules ONE next tick about a minute later (see app/api/tick),
 *  - an external pinger (GitHub Actions) restarts the chain if it ever breaks,
 *  - an upload starts it immediately, and a page view of an open event also checks that event.
 * A single database "slot" makes sure only one chain survives.
 */
const KEEP = 300;
const SLOT_GAP_S = 40;
const HORIZON_H = 6;

export async function logTick(db: Db, source: string, openRuns: number, now: Date = new Date(), note: string | null = null): Promise<number> {
  await ensureSchema(db);
  const r = await db.query(`INSERT INTO tick_log (at, source, open_runs, note) VALUES ($1::timestamptz, $2, $3, $4) RETURNING id`, [now.toISOString(), source.slice(0, 40), openRuns, note]);
  await db.query(`DELETE FROM tick_log WHERE id <= (SELECT max(id) FROM tick_log) - $1`, [KEEP]);
  return Number(r[0]?.id ?? 0);
}

/** Record what the tick decided about scheduling its successor (diagnostics for the status view). */
export async function noteTick(db: Db, id: number, note: string) {
  await db.query(`UPDATE tick_log SET note = $2 WHERE id = $1`, [id, note.slice(0, 120)]);
}

export async function recentTicks(db: Db, n = 15) {
  await ensureSchema(db);
  return db.query(`SELECT at, source, open_runs, note FROM tick_log ORDER BY id DESC LIMIT $1`, [n]);
}

/** Is there work that should be checked every minute? Open events closing within six hours, or a closed event whose report is still owed. */
export async function needsChain(db: Db, now: Date): Promise<boolean> {
  await ensureSchema(db);
  const iso = now.toISOString();
  const r = await db.query(
    `SELECT 1 FROM runs r WHERE (r.status='open' AND r.closes_at <= $1::timestamptz + make_interval(hours => $2))
        OR (r.status='closed' AND r.closed_at > $1::timestamptz - interval '1 day' AND NOT EXISTS (SELECT 1 FROM emails e WHERE e.run_id=r.id AND e.kind='final')) LIMIT 1`,
    [iso, HORIZON_H],
  );
  return r.length > 0;
}

/** Exactly one caller wins per ~40 s window and may schedule the next hop; a duplicate chain therefore dies out. */
export async function claimChainSlot(db: Db, now: Date): Promise<boolean> {
  await ensureSchema(db);
  const iso = now.toISOString();
  const r = await db.query(
    `INSERT INTO poll_state (id, last_at) VALUES ('chain', $1::timestamptz)
     ON CONFLICT (id) DO UPDATE SET last_at = $1::timestamptz WHERE poll_state.last_at <= $1::timestamptz - make_interval(secs => $2) RETURNING id`,
    [iso, SLOT_GAP_S],
  );
  return r.length > 0;
}

/** True when no tick has run for `seconds` (used so page views and API hits can drive the clock too). */
export async function tickIsStale(db: Db, now: Date, seconds: number): Promise<boolean> {
  await ensureSchema(db);
  const r = await db.query(`SELECT 1 FROM tick_log WHERE at > $1::timestamptz - make_interval(secs => $2) LIMIT 1`, [now.toISOString(), seconds]);
  return r.length === 0;
}
