import { describe, it, expect } from 'vitest';
import { PGlite } from '@electric-sql/pglite';
import type { Db } from '../lib/db';
import type { Classification } from '../lib/classify';
import {
  startRun, handleReply, tickRun, tickAll, drainOutbox, reviewFlaggedReplies, closeRun, settleExpiredRuns, getRunView, type Deps,
} from '../lib/engine';

const t0 = new Date('2026-01-01T00:00:00Z');
const at = (sec: number) => new Date(t0.getTime() + sec * 1000);

async function mkDb(): Promise<Db> {
  const p = new PGlite();
  return { query: async (t, params = []) => (await p.query(t, params)).rows as any[] };
}

const cls = (intent: Classification['intent'], plus_ones = 0, dietary: string[] = []): Classification => ({ intent, plus_ones, dietary, source: 'gemini', model: 'test-model' });
/** A reading produced when the language model was unavailable and the rules took over. */
const fb = (intent: Classification['intent'], plus_ones = 0, retry_after_s?: number): Classification => ({ intent, plus_ones, dietary: [], source: 'rules', note: 'gemini: 429 rate limited', ...(retry_after_s ? { retry_after_s } : {}) });

interface Rig {
  db: Db;
  deps: Deps;
  /** reading to return for a given reply text */
  reading: Map<string, Classification>;
  deliveries: { id: number; to: string; subject: string }[];
  failing: { on: (to: string, subject: string) => boolean };
  classifyCalls: string[];
}
function rig(db: Db): Rig {
  const r: Rig = { db, reading: new Map(), deliveries: [], failing: { on: () => false }, classifyCalls: [], deps: null as any };
  r.deps = {
    deliver: async (m) => {
      r.deliveries.push({ id: m.id, to: m.to, subject: m.subject });
      return r.failing.on(m.to, m.subject) ? { status: 'failed', error: 'smtp down' } : { status: 'logged', error: null };
    },
    classify: async (text) => { r.classifyCalls.push(text); return r.reading.get(text) ?? cls('unclear'); },
  };
  return r;
}
const ev = (over: Record<string, unknown> = {}) => ({ event_id: 'EV-01', event_name: 'Test', venue_capacity: 10, host_email: 'host@example.com', reminder_gap_minutes: 10, rsvp_window_minutes: 60, ...over });
const guest = (n: number, vip = false) => ({ guest_id: `G00${n}`, name: `Guest ${n}`, email: `g${n}@example.com`, vip });
async function setup(n = 3, evOver: Record<string, unknown> = {}, vipIdx: number[] = []) {
  const db = await mkDb();
  const r = rig(db);
  const guests = Array.from({ length: n }, (_, i) => guest(i + 1, vipIdx.includes(i + 1)));
  const id = await startRun(db, ev(evOver), guests, t0, r.deps);
  return { db, r, id, deps: r.deps };
}
const emails = (db: Db, id: string, where = '') => db.query(`SELECT * FROM emails WHERE run_id=$1 ${where} ORDER BY id`, [id]);
const guestRow = async (db: Db, id: string, g: string) => (await db.query(`SELECT * FROM guests WHERE run_id=$1 AND guest_id=$2`, [id, g]))[0];
const runRow = async (db: Db, id: string) => (await db.query(`SELECT * FROM runs WHERE id=$1`, [id]))[0];

describe('outbox: every email is queued, delivered with bounded retries, and cancelled when stale', () => {
  it('delivers all invitations and records them as logged', async () => {
    const { db, r, id } = await setup(3);
    const rows = await emails(db, id, `AND kind='invite'`);
    expect(rows).toHaveLength(3);
    expect(rows.every((x) => x.status === 'logged')).toBe(true);
    expect(r.deliveries).toHaveLength(3);
  });

  it('retries a failed email, succeeds on the third attempt, and never exceeds 3 attempts', async () => {
    const db = await mkDb();
    const r = rig(db);
    let calls = 0;
    r.failing.on = (to) => to === 'g1@example.com' && ++calls < 3;
    const id = await startRun(db, ev(), [guest(1)], t0, r.deps);
    expect((await emails(db, id))[0]).toMatchObject({ status: 'failed', attempts: 1 });
    await drainOutbox(db, r.deps, at(60));
    expect((await emails(db, id))[0]).toMatchObject({ status: 'failed', attempts: 2 });
    await drainOutbox(db, r.deps, at(300));
    expect((await emails(db, id))[0]).toMatchObject({ status: 'logged', attempts: 3 });
    const before = r.deliveries.length;
    await drainOutbox(db, r.deps, at(900));
    expect(r.deliveries.length).toBe(before);
  });

  it('gives up after 3 failed attempts and leaves a visible failed row', async () => {
    const db = await mkDb();
    const r = rig(db);
    r.failing.on = () => true;
    const id = await startRun(db, ev(), [guest(1)], t0, r.deps);
    for (const s of [60, 300, 900, 1800]) await drainOutbox(db, r.deps, at(s));
    const row = (await emails(db, id))[0];
    expect(row).toMatchObject({ status: 'failed', attempts: 3 });
    expect(r.deliveries).toHaveLength(3);
  });

  it('does not retry fast: a failed email waits before its next attempt', async () => {
    const db = await mkDb();
    const r = rig(db);
    r.failing.on = () => true;
    const id = await startRun(db, ev(), [guest(1)], t0, r.deps);
    await drainOutbox(db, r.deps, at(1));
    await drainOutbox(db, r.deps, at(2));
    expect(r.deliveries).toHaveLength(1);
    expect((await emails(db, id))[0].attempts).toBe(1);
  });

  it('cancels a queued reminder or clarification to a guest who opted out, instead of sending it', async () => {
    const { db, r, id, deps } = await setup(2);
    r.failing.on = (to, subj) => to === 'g1@example.com' && /Reminder/.test(subj);
    await tickRun(db, await runRow(db, id), at(11 * 60), deps); // reminder to both; g1's fails
    expect((await emails(db, id, `AND kind='reminder' AND to_addr='g1@example.com'`))[0].status).toBe('failed');
    r.reading.set('stop emailing me', cls('opt_out'));
    await handleReply(db, { runId: id, guestId: 'G001', body: 'stop emailing me' }, at(12 * 60), deps);
    r.failing.on = () => false;
    const before = r.deliveries.filter((d) => d.to === 'g1@example.com').length;
    await drainOutbox(db, deps, at(30 * 60));
    expect(r.deliveries.filter((d) => d.to === 'g1@example.com').length).toBe(before);
    expect((await emails(db, id, `AND kind='reminder' AND to_addr='g1@example.com'`))[0].status).toBe('cancelled');
  });

  it('cancels stale reminders after the run closes but still retries the final report to the host', async () => {
    const { db, r, id, deps } = await setup(2, { reminder_gap_minutes: 10 });
    r.failing.on = (to, subj) => /Reminder|Final headcount/.test(subj) && to !== '';
    await tickRun(db, await runRow(db, id), at(11 * 60), deps);
    await tickRun(db, await runRow(db, id), at(61 * 60), deps); // closes; final fails
    expect((await emails(db, id, `AND kind='final'`))[0].status).toBe('failed');
    r.failing.on = () => false;
    await drainOutbox(db, deps, at(70 * 60));
    expect((await emails(db, id, `AND kind='final'`))[0].status).toBe('logged');
    expect((await emails(db, id, `AND kind='reminder'`)).every((x) => x.status === 'cancelled')).toBe(true);
  });

  it('reclaims an email stuck in "sending" after a crash and sends it once', async () => {
    const { db, r, id, deps } = await setup(1);
    await db.query(`UPDATE emails SET status='sending', claimed_at=$2::timestamptz WHERE run_id=$1 AND kind='invite'`, [id, at(0).toISOString()]);
    const before = r.deliveries.length;
    await drainOutbox(db, deps, at(30)); // too soon: another worker may still be sending
    expect(r.deliveries.length).toBe(before);
    await drainOutbox(db, deps, at(300));
    expect(r.deliveries.length).toBe(before + 1);
    expect((await emails(db, id, `AND kind='invite'`))[0].status).toBe('logged');
  });
});

describe('reply reading and the second-look loop', () => {
  it('stores how each reply was read and flags fallback readings for review', async () => {
    const { db, r, id, deps } = await setup(2);
    r.reading.set('yes!', fb('coming', 1, 30));
    r.reading.set('count me in', cls('coming'));
    const a: any = await handleReply(db, { runId: id, guestId: 'G001', body: 'yes!' }, at(60), deps);
    const b: any = await handleReply(db, { runId: id, guestId: 'G002', body: 'count me in' }, at(61), deps);
    expect(a).toMatchObject({ ok: true, accepted: true, source: 'rules', review: 'pending' });
    expect(b).toMatchObject({ source: 'gemini' });
    expect(b.review).toBeUndefined();
    const rows = await emails(db, id, `AND direction='in'`);
    expect(rows[0]).toMatchObject({ status: 'needs_review', intent: 'coming', source: 'rules' });
    expect(rows[1]).toMatchObject({ status: 'received', intent: 'coming', source: 'gemini', model: 'test-model' });
    expect(new Date(rows[0].next_review_at).getTime()).toBeGreaterThanOrEqual(at(60 + 30).getTime());
  });

  it('does not re-read before the backoff time (no retry burst), then re-reads and corrects the guest', async () => {
    const { db, r, id, deps } = await setup(1);
    r.reading.set('we are delighted to accept', fb('unclear', 0, 40));
    await handleReply(db, { runId: id, guestId: 'G001', body: 'we are delighted to accept' }, at(60), deps);
    expect((await guestRow(db, id, 'G001')).status).toBe('unclear');
    r.classifyCalls.length = 0;
    r.reading.set('we are delighted to accept', cls('coming', 1, ['vegan']));
    await reviewFlaggedReplies(db, at(70), deps);
    expect(r.classifyCalls).toHaveLength(0); // too early
    await reviewFlaggedReplies(db, at(120), deps);
    expect(r.classifyCalls).toHaveLength(1);
    expect(await guestRow(db, id, 'G001')).toMatchObject({ status: 'coming', plus_ones: 1, dietary: '["vegan"]' });
    expect((await emails(db, id, `AND direction='in'`))[0]).toMatchObject({ status: 'reviewed', source: 'gemini' });
  });

  it('a fallback "coming" that Gemini re-reads as unclear moves the guest to unclear and queues exactly one clarification', async () => {
    const { db, r, id, deps } = await setup(1);
    r.reading.set('hmm sounds good I guess', fb('coming', 0, 5));
    await handleReply(db, { runId: id, guestId: 'G001', body: 'hmm sounds good I guess' }, at(60), deps);
    expect((await guestRow(db, id, 'G001')).status).toBe('coming');
    expect(await emails(db, id, `AND kind='clarify'`)).toHaveLength(0);
    r.reading.set('hmm sounds good I guess', cls('unclear'));
    await reviewFlaggedReplies(db, at(200), deps);
    await reviewFlaggedReplies(db, at(400), deps);
    expect((await guestRow(db, id, 'G001')).status).toBe('unclear');
    const clar = await emails(db, id, `AND kind='clarify'`);
    expect(clar).toHaveLength(1);
    expect(clar[0].status).toBe('logged');
  });

  it('a late re-read of an older reply cannot override a newer reply', async () => {
    const { db, r, id, deps } = await setup(1);
    r.reading.set('yes', fb('coming', 0, 5));
    r.reading.set('sorry, cannot make it', cls('declined'));
    await handleReply(db, { runId: id, guestId: 'G001', body: 'yes' }, at(60), deps);
    await handleReply(db, { runId: id, guestId: 'G001', body: 'sorry, cannot make it' }, at(90), deps);
    r.reading.set('yes', cls('coming', 3));
    await reviewFlaggedReplies(db, at(300), deps);
    expect(await guestRow(db, id, 'G001')).toMatchObject({ status: 'declined', plus_ones: 0 });
  });

  it('a late re-read can never un-opt-out a guest', async () => {
    const { db, r, id, deps } = await setup(1);
    r.reading.set('ok then yes', fb('coming', 0, 5));
    r.reading.set('please stop emailing me', cls('opt_out'));
    await handleReply(db, { runId: id, guestId: 'G001', body: 'ok then yes' }, at(60), deps);
    await handleReply(db, { runId: id, guestId: 'G001', body: 'please stop emailing me' }, at(90), deps);
    r.reading.set('ok then yes', cls('coming', 2));
    await reviewFlaggedReplies(db, at(300), deps);
    expect((await guestRow(db, id, 'G001')).status).toBe('optout');
  });

  it('a stale review cannot change a closed run, and leftover reviews are marked expired not left pending', async () => {
    const { db, r, id, deps } = await setup(2);
    r.reading.set('yes', fb('coming', 0, 5));
    await handleReply(db, { runId: id, guestId: 'G001', body: 'yes' }, at(60), deps);
    // model is still unavailable at close: the last pass keeps the fallback reading
    await tickRun(db, await runRow(db, id), at(61 * 60), deps);
    expect((await runRow(db, id)).status).toBe('closed');
    const finalBefore = (await emails(db, id, `AND kind='final'`))[0].body;
    r.reading.set('yes', cls('declined'));
    await reviewFlaggedReplies(db, at(70 * 60), deps);
    expect((await guestRow(db, id, 'G001')).status).toBe('coming');
    expect((await guestRow(db, id, 'G001')).final_status).toBe('ATTENDING');
    expect((await emails(db, id, `AND kind='final'`))[0].body).toBe(finalBefore);
    expect((await emails(db, id, `AND direction='in'`))[0].status).toBe('review_expired');
  });

  it('the close itself makes one last bounded re-read, so a recovered model decides the seat', async () => {
    const { db, r, id, deps } = await setup(1);
    r.reading.set('count us in', fb('declined', 0, 5));
    await handleReply(db, { runId: id, guestId: 'G001', body: 'count us in' }, at(60), deps);
    r.reading.set('count us in', cls('coming', 1));
    await tickRun(db, await runRow(db, id), at(61 * 60), deps);
    expect((await emails(db, id, `AND kind='final'`))[0].body).toContain('G001 | ATTENDING | 2');
  });

  it('replies after close or after opt-out are recorded but ignored', async () => {
    const { db, r, id, deps } = await setup(2, { rsvp_window_minutes: 5 });
    r.reading.set('stop', cls('opt_out'));
    await handleReply(db, { runId: id, guestId: 'G001', body: 'stop' }, at(30), deps);
    const a: any = await handleReply(db, { runId: id, guestId: 'G001', body: 'actually yes' }, at(40), deps);
    expect(a.accepted).toBe(false);
    await tickRun(db, await runRow(db, id), at(6 * 60), deps);
    const b: any = await handleReply(db, { runId: id, guestId: 'G002', body: 'yes' }, at(7 * 60), deps);
    expect(b.accepted).toBe(false);
    expect((await emails(db, id, `AND direction='in'`)).map((x) => x.status)).toEqual(['received', 'ignored_opted_out', 'ignored_window_closed']);
  });
});

describe('clarification: asked once, never lost, never repeated', () => {
  it('unclear, then unclear again: one clarify email, then counted as declined', async () => {
    const { db, r, id, deps } = await setup(1);
    r.reading.set('maybe', cls('unclear'));
    r.reading.set('still thinking', cls('unclear'));
    await handleReply(db, { runId: id, guestId: 'G001', body: 'maybe' }, at(60), deps);
    await handleReply(db, { runId: id, guestId: 'G001', body: 'still thinking' }, at(90), deps);
    expect(await emails(db, id, `AND kind='clarify'`)).toHaveLength(1);
    expect((await guestRow(db, id, 'G001')).status).toBe('unclear_final');
    await tickRun(db, await runRow(db, id), at(61 * 60), deps);
    expect((await emails(db, id, `AND kind='final'`))[0].body).toContain('G001 | DECLINED | 0');
  });

  it('unclear, then a clear yes, is attending', async () => {
    const { db, r, id, deps } = await setup(1);
    r.reading.set('maybe', cls('unclear'));
    r.reading.set('yes with one friend', cls('coming', 1));
    await handleReply(db, { runId: id, guestId: 'G001', body: 'maybe' }, at(60), deps);
    await handleReply(db, { runId: id, guestId: 'G001', body: 'yes with one friend' }, at(90), deps);
    await tickRun(db, await runRow(db, id), at(61 * 60), deps);
    expect((await emails(db, id, `AND kind='final'`))[0].body).toContain('G001 | ATTENDING | 2');
    expect(await emails(db, id, `AND kind='clarify'`)).toHaveLength(1);
  });

  it('a failed clarification is retried, not lost', async () => {
    const { db, r, id, deps } = await setup(1);
    r.failing.on = (_to, subj) => /Quick check/.test(subj);
    r.reading.set('maybe', cls('unclear'));
    await handleReply(db, { runId: id, guestId: 'G001', body: 'maybe' }, at(60), deps);
    expect((await emails(db, id, `AND kind='clarify'`))[0].status).toBe('failed');
    r.failing.on = () => false;
    await drainOutbox(db, deps, at(200));
    expect((await emails(db, id, `AND kind='clarify'`))[0].status).toBe('logged');
  });
});

describe('reminders and closing are crash-safe and bounded', () => {
  it('sends at most 2 reminders, only to guests who have not replied, however often it ticks', async () => {
    const { db, r, id, deps } = await setup(2, { reminder_gap_minutes: 10, rsvp_window_minutes: 60 });
    r.reading.set('yes', cls('coming'));
    await handleReply(db, { runId: id, guestId: 'G001', body: 'yes' }, at(30), deps);
    for (const m of [5, 11, 11.1, 15, 21, 22, 31, 45, 50]) await tickRun(db, await runRow(db, id), at(m * 60), deps);
    expect(await emails(db, id, `AND kind='reminder' AND guest_id='G002'`)).toHaveLength(2);
    expect(await emails(db, id, `AND kind='reminder' AND guest_id='G001'`)).toHaveLength(0);
  });

  it('closing twice never duplicates the final report, waitlist or escalation emails', async () => {
    const { db, r, id, deps } = await setup(3, { venue_capacity: 1 }, [3]);
    r.reading.set('yes', cls('coming'));
    await handleReply(db, { runId: id, guestId: 'G001', body: 'yes' }, at(30), deps);
    await handleReply(db, { runId: id, guestId: 'G002', body: 'yes' }, at(31), deps);
    const run = await runRow(db, id);
    await tickRun(db, run, at(61 * 60), deps);
    await tickRun(db, run, at(62 * 60), deps);
    await closeRun(db, run, at(63 * 60), deps);
    await tickAll(db, at(64 * 60), deps);
    expect(await emails(db, id, `AND kind='final'`)).toHaveLength(1);
    expect(await emails(db, id, `AND kind='waitlist'`)).toHaveLength(1);
    expect(await emails(db, id, `AND kind='escalation'`)).toHaveLength(1);
  });

  it('a run that was closed but never got its final report is finished by the next tick, once', async () => {
    const { db, r, id, deps } = await setup(2);
    r.reading.set('yes', cls('coming'));
    await handleReply(db, { runId: id, guestId: 'G001', body: 'yes' }, at(30), deps);
    await db.query(`UPDATE runs SET status='closed', closed_at=$2::timestamptz WHERE id=$1`, [id, at(61 * 60).toISOString()]); // crash right after the claim
    expect(await emails(db, id, `AND kind='final'`)).toHaveLength(0);
    await tickAll(db, at(62 * 60), deps);
    await tickAll(db, at(63 * 60), deps);
    const fin = await emails(db, id, `AND kind='final'`);
    expect(fin).toHaveLength(1);
    expect(fin[0].body).toContain('G001 | ATTENDING | 1');
    expect(fin[0].body).toContain('G002 | NO_REPLY | 0');
  });

  it('a VIP who never replied is escalated to the host and not counted; non-VIPs are not escalated', async () => {
    const { db, r, id, deps } = await setup(2, {}, [1]);
    r.reading.set('yes', cls('coming'));
    await handleReply(db, { runId: id, guestId: 'G002', body: 'yes' }, at(30), deps);
    await tickRun(db, await runRow(db, id), at(61 * 60), deps);
    const esc = await emails(db, id, `AND kind='escalation'`);
    expect(esc).toHaveLength(1);
    expect(esc[0]).toMatchObject({ to_addr: 'host@example.com', subject: '[EV-01] ESCALATION [G001]' });
    expect((await emails(db, id, `AND kind='final'`))[0].body).toContain('G001 | NO_REPLY | 0');
  });

  it('final report has the exact required format', async () => {
    const { db, r, id, deps } = await setup(3);
    r.reading.set('a', cls('coming', 1, ['Vegetarian']));
    r.reading.set('b', cls('coming', 0, ['gluten-free']));
    r.reading.set('c', cls('declined'));
    await handleReply(db, { runId: id, guestId: 'G001', body: 'a' }, at(30), deps);
    await handleReply(db, { runId: id, guestId: 'G002', body: 'b' }, at(31), deps);
    await handleReply(db, { runId: id, guestId: 'G003', body: 'c' }, at(32), deps);
    await tickRun(db, await runRow(db, id), at(61 * 60), deps);
    const fin = (await emails(db, id, `AND kind='final'`))[0];
    expect(fin.to_addr).toBe('host@example.com');
    expect(fin.subject).toBe('[EV-01] Final headcount');
    expect(fin.body).toBe(['G001 | ATTENDING | 2', 'G002 | ATTENDING | 1', 'G003 | DECLINED | 0', '', 'Total headcount: 3', '', 'Dietary requirements:', 'gluten-free: 1', 'vegetarian: 1'].join('\n'));
  });
});

describe('time-driven state is correct without anyone opening the run page', () => {
  it('settleExpiredRuns closes runs whose window has passed', async () => {
    const { db, id, deps } = await setup(1, { rsvp_window_minutes: 5 });
    expect((await runRow(db, id)).status).toBe('open');
    const n = await settleExpiredRuns(db, at(6 * 60), deps);
    expect(n).toBe(1);
    expect((await runRow(db, id)).status).toBe('closed');
    expect(await emails(db, id, `AND kind='final'`)).toHaveLength(1);
    expect(await settleExpiredRuns(db, at(7 * 60), deps)).toBe(0);
  });

  it('the run view reports what needs attention', async () => {
    const db = await mkDb();
    const r = rig(db);
    r.failing.on = (to) => to === 'g2@example.com';
    const id = await startRun(db, ev(), [guest(1, true), guest(2)], t0, r.deps);
    r.reading.set('yes', fb('coming', 0, 600));
    await handleReply(db, { runId: id, guestId: 'G002', body: 'yes' }, at(30), r.deps);
    const v: any = await getRunView(db, id, at(40), r.deps);
    expect(v.attention).toMatchObject({ failed_emails: 1, replies_awaiting_second_look: 1, vip_without_reply: ['G001'] });
    expect(v.projected.total_headcount).toBe(1);
    expect(v.email_mode).toBe('log');
  });
});
