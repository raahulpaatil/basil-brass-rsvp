import { describe, it, expect } from 'vitest';
import { handleReply, tickAll, tickRun, settleExpiredRuns, getRunView, drainOutbox, startRun } from '../lib/engine';
import { setup, at, cls, fb, emails, runRow, mkDb, rig, ev, guest, t0 } from './helpers';

async function withPendingReviews(n: number) {
  const s = await setup(n);
  for (let i = 1; i <= n; i++) {
    s.r.reading.set(`r${i}`, fb('coming', 0, 1));
    await handleReply(s.db, { runId: s.id, guestId: `G00${i}`, body: `r${i}` }, at(60 + i), s.deps);
  }
  s.r.reading.clear();
  s.r.classifyCalls.length = 0;
  for (let i = 1; i <= n; i++) s.r.reading.set(`r${i}`, cls('coming'));
  return s;
}

describe('defect 3: one shared deadline bounds all nested work', () => {
  it('tickAll stops model work when its budget is spent; the backlog stays queued for the next tick', async () => {
    const { db, r, id, deps } = await withPendingReviews(6);
    r.classifyDelayMs = 400;
    const t = Date.now();
    await tickAll(db, at(3600 - 1000), deps, { budgetMs: 2200 });
    expect(Date.now() - t).toBeLessThan(3500);
    expect(r.classifyCalls.length).toBeGreaterThan(0);
    expect(r.classifyCalls.length).toBeLessThan(6);
    for (const c of r.classifyCalls) expect(c.opts!.budgetMs).toBeLessThanOrEqual(2200);
    const left = (await emails(db, id, `AND status='needs_review'`)).length;
    expect(left).toBeGreaterThan(0);
    r.classifyDelayMs = 0;
    await tickAll(db, at(3600 - 900), deps, { budgetMs: 5000 });
    expect((await emails(db, id, `AND status='needs_review'`)).length).toBe(0);
  }, 30_000); // the deadline itself is asserted above (< 3.5 s); this only stops Vitest's 5 s default from cutting the second tick short

  it('every model call is given only the time that remains, and none is started with too little', async () => {
    const { db, r, deps } = await withPendingReviews(5);
    r.classifyDelayMs = 400;
    await tickAll(db, at(3000), deps, { budgetMs: 2200 });
    const budgets = r.classifyCalls.map((c) => c.opts!.budgetMs!);
    expect(budgets.length).toBeGreaterThan(0);
    for (let i = 1; i < budgets.length; i++) expect(budgets[i]).toBeLessThan(budgets[i - 1]);
    expect(Math.min(...budgets)).toBeGreaterThanOrEqual(0);
  });

  it('handleReply never gives the model more than the request deadline allows', async () => {
    const { db, r, id, deps } = await setup(1);
    r.reading.set('yes', cls('coming'));
    await handleReply(db, { runId: id, guestId: 'G001', body: 'yes' }, at(60), deps, { deadline: Date.now() + 3000 });
    expect(r.classifyCalls[0].opts!.budgetMs).toBeLessThanOrEqual(3000);
    expect(r.classifyCalls[0].opts!.budgetMs).toBeGreaterThan(0);
  });

  it('settleExpiredRuns (the homepage) does no model work: runs awaiting a second look are left for tick', async () => {
    const db = await mkDb();
    const r = rig(db);
    const a = await startRun(db, ev({ event_id: 'A', rsvp_window_minutes: 5 }), [guest(1)], t0, r.deps);
    const b = await startRun(db, ev({ event_id: 'B', rsvp_window_minutes: 5 }), [guest(1)], t0, r.deps);
    r.reading.set('yes', fb('coming', 0, 1));
    await handleReply(db, { runId: b, guestId: 'G001', body: 'yes' }, at(30), r.deps);
    r.classifyCalls.length = 0;
    const n = await settleExpiredRuns(db, at(6 * 60), r.deps);
    expect(r.classifyCalls).toHaveLength(0);
    expect(n).toBe(1);
    expect((await runRow(db, a)).status).toBe('closed');
    expect((await runRow(db, b)).status).toBe('open'); // closes on the next tick, after its last re-read
    await tickAll(db, at(7 * 60), r.deps);
    expect((await runRow(db, b)).status).toBe('closed');
  });

  it('settleExpiredRuns respects its own small deadline', async () => {
    const db = await mkDb();
    const r = rig(db);
    for (let i = 0; i < 4; i++) await startRun(db, ev({ event_id: `R${i}`, rsvp_window_minutes: 5 }), [guest(1)], t0, r.deps);
    const n = await settleExpiredRuns(db, at(6 * 60), r.deps, { limit: 5, deadline: Date.now() - 1 });
    expect(n).toBe(0);
  });

  it('a close that has no time left is postponed, not rushed: the run stays open for the next tick', async () => {
    const { db, deps, id } = await setup(1, { rsvp_window_minutes: 5 });
    await tickRun(db, await runRow(db, id), at(6 * 60), deps, { deadline: Date.now() + 200 });
    expect((await runRow(db, id)).status).toBe('open');
    await tickRun(db, await runRow(db, id), at(6 * 60), deps, { deadline: Date.now() + 20000 });
    expect((await runRow(db, id)).status).toBe('closed');
  });

  it('outbox delivery with no time left leaves everything queued', async () => {
    const { db, r, id } = await setup(2);
    await db.query(`UPDATE emails SET status='queued', attempts=0 WHERE run_id=$1`, [id]);
    const before = r.deliveries.length;
    await drainOutbox(db, r.deps, at(10), { deadline: Date.now() - 1 });
    expect(r.deliveries.length).toBe(before);
    expect((await emails(db, id, `AND status='queued'`)).length).toBe(2);
  });

  it('getRunView is bounded by its own budget even with a backlog of second looks', async () => {
    const { db, r, id, deps } = await withPendingReviews(6);
    r.classifyDelayMs = 400;
    const t = Date.now();
    await getRunView(db, id, at(3000), deps, { budgetMs: 2200 });
    expect(Date.now() - t).toBeLessThan(3500);
  });
});
