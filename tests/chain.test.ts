import { describe, it, expect } from 'vitest';
import { logTick, recentTicks, needsChain, claimChainSlot, tickIsStale, runChainLoop } from '../lib/chain';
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

  it('a long-lived hop ticks on its own every interval until its time is up, then hands over once; it stops early when no work is due', async () => {
    const db = await mkDb(); const r = rig(db);
    await startRun(db, ev({ rsvp_window_minutes: 30 }), [guest(1)], t0, r.deps);
    let clock = t0.getTime(); const ticks: number[] = []; let handovers = 0;
    const env = { now: () => new Date(clock), sleep: async (ms: number) => { clock += ms; }, tick: async () => { ticks.push(clock); return 1; }, handover: async () => { handovers++; } };
    await runChainLoop(db, env, { startedAt: t0.getTime(), intervalMs: 30_000, durationMs: 150_000 });
    expect(ticks.map((t) => (t - t0.getTime()) / 1000)).toEqual([30, 60, 90, 120]);   // 4 local ticks, then time is up
    expect(handovers).toBe(1);                                                           // exactly one request to start the next hop
    const quiet = await mkDb(); ticks.length = 0; handovers = 0; clock = t0.getTime();
    await runChainLoop(quiet, env, { startedAt: t0.getTime(), intervalMs: 30_000, durationMs: 150_000 });
    expect(ticks).toHaveLength(0); expect(handovers).toBe(0);                            // nothing needs attention: no ticks, no handover
  });
});
