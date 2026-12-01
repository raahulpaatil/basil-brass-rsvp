import { describe, it, expect } from 'vitest';
import { logTick, recentTicks, needsChain, claimChainSlot, tickIsStale } from '../lib/chain';
import { driveIfStale } from '../lib/drive';
import { startRun } from '../lib/engine';
import { ensureSchema } from '../lib/db';
import { mkDb, rig, ev, guest, t0, at, runRow } from './helpers';

describe('self-driving tick chain', () => {
  it('records every tick with its source, newest first, and keeps the log short', async () => {
    const db = await mkDb(); await ensureSchema(db);
    for (let i = 0; i < 320; i++) await logTick(db, i % 2 ? 'chain' : 'github-actions', i, new Date(t0.getTime() + i * 1000));
    const rows = await recentTicks(db, 5);
    expect(rows).toHaveLength(5);
    expect(rows.map((r) => r.source)).toEqual(['chain', 'github-actions', 'chain', 'github-actions', 'chain']);
    const total = await db.query(`SELECT count(*)::int AS n FROM tick_log`);
    expect(Number(total[0].n)).toBeLessThanOrEqual(300);
  });

  it('needs another hop only while an event is open and closes within six hours, or a closed event still lacks its report', async () => {
    const db = await mkDb(); const r = rig(db);
    expect(await needsChain(db, t0)).toBe(false);                       // nothing at all
    const id = await startRun(db, ev({ rsvp_window_minutes: 30 }), [guest(1)], t0, r.deps);
    expect(await needsChain(db, at(60))).toBe(true);                    // open, closes soon
    const far = await startRun(db, ev({ event_id: 'EV-FAR', rsvp_window_minutes: 60 * 24 * 3 }), [guest(2)], t0, r.deps);
    await db.query(`UPDATE runs SET status='closed', closed_at=$2::timestamptz WHERE id=$1`, [id, at(1900).toISOString()]);
    await db.query(`INSERT INTO emails (run_id, direction, kind, to_addr, subject, body, status) VALUES ($1,'out','final','h@example.com','s','b','logged')`, [id]);
    expect(await needsChain(db, at(2000))).toBe(false);                 // first closed and reported; the 3-day event is far away (pinger covers it)
    await db.query(`DELETE FROM emails WHERE run_id=$1 AND kind='final'`, [id]);
    expect(await needsChain(db, at(2000))).toBe(true);                  // closed but report still owed
    void far; void runRow;
  });

  it('lets exactly one caller schedule the next hop, so chains cannot multiply', async () => {
    const db = await mkDb(); await ensureSchema(db);
    expect(await claimChainSlot(db, at(0))).toBe(true);
    expect(await claimChainSlot(db, at(10))).toBe(false);               // a second chain starting too soon dies out
    expect(await claimChainSlot(db, at(45))).toBe(true);                // the next hop (about a minute later) continues
  });

  it('any page view or API hit also drives the clock, but only when no tick ran for a minute and work is due', async () => {
    const db = await mkDb(); const r = rig(db);
    await startRun(db, ev({ rsvp_window_minutes: 30 }), [guest(1)], t0, r.deps);
    expect(await tickIsStale(db, at(5), 60)).toBe(true);                 // nothing ever ticked
    expect(await driveIfStale(db, at(5), r.deps)).toBe(true);            // ran one
    expect(await driveIfStale(db, at(30), r.deps)).toBe(false);          // a tick ran 25 s ago: skip
    expect((await recentTicks(db, 5)).map((x: any) => x.source)).toEqual(['page']);
    expect(await driveIfStale(db, at(80), r.deps)).toBe(true);           // stale again
    const idle = await mkDb();
    expect(await driveIfStale(idle, at(5), r.deps)).toBe(false);         // no event needs attention: nothing to do
  });
});
