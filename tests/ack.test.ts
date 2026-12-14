import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';
import { startRun, handleReply, tickRun, tickAll, reviewFlaggedReplies } from '../lib/engine';
import { mkDb, rig, ev, guest, t0, at, emails, runRow, fb } from './helpers';

const HOST = 'rahulmp458@gmail.com';
beforeEach(() => { vi.stubEnv('EMAIL_MODE', 'gmail'); vi.stubEnv('REAL_EMAIL_HOSTS', ''); vi.stubEnv('GMAIL_ADDRESS', ''); });
afterEach(() => vi.unstubAllEnvs());

const live = (o: Record<string, unknown> = {}) => ev({ event_id: 'EV-D1', host_email: HOST, venue_capacity: 10, rsvp_window_minutes: 60, reminder_gap_minutes: 20, ...o });
const acks = (db: any, id: string) => emails(db, id, `AND direction='out' AND kind='ack'`);

describe('regression EV-D1: an accepted reply is acknowledged at once, even when the second look keeps failing', () => {
  it('rules-read yes (+1, lactose) whose second look failed for good still gets exactly one acknowledgement and one confirmation', async () => {
    const db = await mkDb(); const r = rig(db);
    const id = await startRun(db, live(), [guest(1)], t0, r.deps);
    const text = "Yes I am coming with my partner. I'm lactose intolerant";
    r.reading.set(text, { ...fb('coming', 1), dietary: ['lactose-free'] }); // model unavailable: the rules read it, flagged for a second look
    const res: any = await handleReply(db, { runId: id, from: 'g1@example.com', body: text }, at(600), r.deps);
    expect(res.accepted).toBe(true);
    for (let i = 0; i < 6; i++) await reviewFlaggedReplies(db, at(700 + i * 400), r.deps, { runId: id, force: true }); // the model never recovers
    const reply = (await emails(db, id, `AND direction='in'`))[0];
    expect(reply.status).toBe('review_failed');
    const a = await acks(db, id);
    expect(a).toHaveLength(1);
    expect(a[0].to_addr).toBe('g1@example.com');
    expect(a[0].subject).toBe('[EV-D1] Got your RSVP: Test');
    expect(a[0].body).toMatch(/you and 1 guest, 2 seats in all/);
    expect(a[0].body).toMatch(/lactose-free/);
    await tickRun(db, await runRow(db, id), at(900), r.deps);
    await tickRun(db, await runRow(db, id), at(1000), r.deps);
    expect(await acks(db, id)).toHaveLength(1); // ticking never duplicates it
    await tickRun(db, await runRow(db, id), at(3700), r.deps); // close
    const conf = await emails(db, id, `AND kind='confirmed'`);
    expect(conf).toHaveLength(1);
    expect(conf[0].body).toMatch(/2 seats/);
    const fin = await emails(db, id, `AND kind='final'`);
    expect(fin).toHaveLength(1);
    expect(fin[0].body).toMatch(/Total headcount: 2/);
  });

  it('a reply counted before this fix is acknowledged by the next tick (backfill), once', async () => {
    const db = await mkDb(); const r = rig(db);
    const id = await startRun(db, live(), [guest(1)], t0, r.deps);
    await handleReply(db, { runId: id, from: 'g1@example.com', body: 'x' }, at(60), r.deps);
    await db.query(`UPDATE emails SET status='review_failed', intent='coming', plus_ones=1, dietary='["lactose-free"]' WHERE run_id=$1 AND direction='in'`, [id]);
    await db.query(`UPDATE guests SET status='coming', plus_ones=1, dietary='["lactose-free"]' WHERE run_id=$1`, [id]);
    await db.query(`DELETE FROM emails WHERE run_id=$1 AND kind IN ('ack','clarify')`, [id]);
    await tickAll(db, at(120), r.deps);
    await tickAll(db, at(180), r.deps);
    expect(await acks(db, id)).toHaveLength(1);
  });

  it('a yes is acknowledged; a later decline is not written to; unclear gets the clarification, not an ack', async () => {
    const db = await mkDb(); const r = rig(db);
    const id = await startRun(db, live(), [guest(1), guest(2)], t0, r.deps);
    r.reading.set('yes', { intent: 'coming', plus_ones: 0, dietary: [], source: 'gemini' });
    r.reading.set('no sorry', { intent: 'declined', plus_ones: 0, dietary: [], source: 'gemini' });
    await handleReply(db, { runId: id, from: 'g1@example.com', body: 'yes' }, at(60), r.deps);
    await handleReply(db, { runId: id, from: 'g1@example.com', body: 'no sorry' }, at(120), r.deps);
    await handleReply(db, { runId: id, from: 'g2@example.com', body: 'hmm' }, at(130), r.deps);
    const a = await acks(db, id);
    expect(a).toHaveLength(1);                              // the yes; the decline that followed gets nothing (a decliner is never emailed again)
    expect(a[0].body).toMatch(/one seat for you/);
    expect(await emails(db, id, `AND kind='clarify' AND guest_id='G002'`)).toHaveLength(1);
    expect(a.filter((x: any) => x.guest_id === 'G002')).toHaveLength(0);
  });

  it('simulated (non-live) events never get acknowledgements', async () => {
    const db = await mkDb(); const r = rig(db);
    const id = await startRun(db, ev({ host_email: 'host@example.com' }), [guest(1)], t0, r.deps);
    r.reading.set('yes', { intent: 'coming', plus_ones: 0, dietary: [], source: 'gemini' });
    await handleReply(db, { runId: id, from: 'g1@example.com', body: 'yes' }, at(60), r.deps);
    expect(await acks(db, id)).toHaveLength(0);
  });
});

describe('a live guest who replies after close', () => {
  it('is told once that replies had closed and pointed to the host; nothing changes for the seat', async () => {
    const db = await mkDb(); const r = rig(db);
    const id = await startRun(db, live({ rsvp_window_minutes: 10 }), [guest(1)], t0, r.deps);
    r.reading.set('yes', { intent: 'coming', plus_ones: 0, dietary: [], source: 'gemini' });
    await tickRun(db, await runRow(db, id), at(700), r.deps);
    const a: any = await handleReply(db, { runId: id, from: 'g1@example.com', body: 'yes' }, at(800), r.deps);
    await handleReply(db, { runId: id, from: 'g1@example.com', body: 'yes please' }, at(900), r.deps);
    expect(a.accepted).toBe(false);
    const late = await emails(db, id, `AND kind='late'`);
    expect(late).toHaveLength(1);
    expect(late[0].body).toMatch(/Replies had already closed/);
    expect(late[0].body).toMatch(/host@example\.com|rahulmp458@gmail\.com/);
  });
});
