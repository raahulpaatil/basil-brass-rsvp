import { describe, it, expect } from 'vitest';
import { handleReply, reviewFlaggedReplies, drainOutbox, tickRun, closeRun } from '../lib/engine';
import { setup, at, cls, fb, emails, guestRow, runRow, deferred, until, mkDb, rig, ev, guest } from './helpers';
import { startRun } from '../lib/engine';

describe('defect 1: arrival order is reserved before the slow model call', () => {
  it('an older slow "yes" cannot override a newer fast "no"', async () => {
    const { db, r, id, deps } = await setup(1);
    const gate = deferred<ReturnType<typeof cls>>();
    r.deps.classify = async (text) => (text === 'old slow yes' ? gate.promise : cls('declined'));
    const slow = handleReply(db, { runId: id, guestId: 'G001', body: 'old slow yes' }, at(60), deps);
    await until(async () => (await emails(db, id, `AND direction='in'`)).length === 1); // arrival is recorded before the model answers
    await handleReply(db, { runId: id, guestId: 'G001', body: 'newer fast no' }, at(61), deps);
    expect((await guestRow(db, id, 'G001')).status).toBe('declined');
    gate.resolve(cls('coming', 2));
    await slow;
    expect(await guestRow(db, id, 'G001')).toMatchObject({ status: 'declined', plus_ones: 0 });
    const rows = await emails(db, id, `AND direction='in'`);
    expect(rows.map((x) => x.intent)).toEqual(['coming', 'declined']); // stored in arrival order
  });

  it('reserves a durable row (pending_read, no reading yet) before the model is called', async () => {
    const { db, r, id, deps } = await setup(1);
    let seen: any;
    r.deps.classify = async () => { seen = (await emails(db, id, `AND direction='in'`))[0]; return cls('coming'); };
    await handleReply(db, { runId: id, guestId: 'G001', body: 'yes' }, at(60), deps);
    expect(seen).toMatchObject({ status: 'pending_read', intent: null });
    expect(seen.received_at).toBeTruthy();
    expect((await emails(db, id, `AND direction='in'`))[0].status).toBe('received');
  });

  it('a crash during reading leaves recoverable pending work, picked up later (not before it is stale)', async () => {
    const { db, r, id, deps } = await setup(1);
    r.deps.classify = async () => { throw new Error('process died'); };
    await expect(handleReply(db, { runId: id, guestId: 'G001', body: 'yes bringing my wife' }, at(60), deps)).rejects.toThrow();
    expect((await emails(db, id, `AND direction='in'`))[0].status).toBe('pending_read');
    expect((await guestRow(db, id, 'G001')).status).toBe('pending');
    r.deps.classify = async () => cls('coming', 1);
    await reviewFlaggedReplies(db, at(70), deps); // too fresh: the original request may still be running
    expect((await guestRow(db, id, 'G001')).status).toBe('pending');
    await reviewFlaggedReplies(db, at(150), deps);
    expect(await guestRow(db, id, 'G001')).toMatchObject({ status: 'coming', plus_ones: 1 });
    expect((await emails(db, id, `AND direction='in'`))[0].status).toBe('received');
  });

  it('a recovered reply read only by fallback rules still counts, flagged for a second look', async () => {
    const { db, r, id, deps } = await setup(1);
    r.deps.classify = async () => { throw new Error('process died'); };
    await expect(handleReply(db, { runId: id, guestId: 'G001', body: 'yes' }, at(60), deps)).rejects.toThrow();
    r.deps.classify = async () => fb('coming', 0, 30);
    await reviewFlaggedReplies(db, at(150), deps);
    expect((await guestRow(db, id, 'G001')).status).toBe('coming');
    expect((await emails(db, id, `AND direction='in'`))[0].status).toBe('needs_review');
  });
});

describe('defect 4: stale reminders and clarifications are never sent', () => {
  it('a failed reminder is cancelled once the guest has replied with a clear answer', async () => {
    const { db, r, id, deps } = await setup(2);
    r.failing.on = (_to, subj) => /Reminder/.test(subj);
    await tickRun(db, await runRow(db, id), at(11 * 60), deps);
    expect((await emails(db, id, `AND kind='reminder' AND guest_id='G001'`))[0].status).toBe('failed');
    r.reading.set('yes', cls('coming'));
    await handleReply(db, { runId: id, guestId: 'G001', body: 'yes' }, at(12 * 60), deps);
    r.failing.on = () => false;
    const before = r.deliveries.length;
    await drainOutbox(db, deps, at(30 * 60));
    expect((await emails(db, id, `AND kind='reminder' AND guest_id='G001'`))[0]).toMatchObject({ status: 'cancelled' });
    expect(r.deliveries.slice(before).filter((d) => d.to === 'g1@example.com')).toHaveLength(0);
    expect(r.deliveries.slice(before).filter((d) => d.to === 'g2@example.com' && /Reminder/.test(d.subject))).toHaveLength(1); // still pending: its reminder goes
  });

  it('works for a decline too, and a reminder is also cancelled for unclear guests', async () => {
    const { db, r, id, deps } = await setup(2);
    r.failing.on = (_to, subj) => /Reminder/.test(subj);
    await tickRun(db, await runRow(db, id), at(11 * 60), deps);
    r.reading.set('no', cls('declined'));
    r.reading.set('maybe', cls('unclear'));
    await handleReply(db, { runId: id, guestId: 'G001', body: 'no' }, at(12 * 60), deps);
    await handleReply(db, { runId: id, guestId: 'G002', body: 'maybe' }, at(12 * 60 + 1), deps);
    r.failing.on = () => false;
    await drainOutbox(db, deps, at(30 * 60));
    expect((await emails(db, id, `AND kind='reminder'`)).map((x) => x.status)).toEqual(['cancelled', 'cancelled']);
  });

  it('a failed clarification is cancelled once a firm answer exists', async () => {
    const { db, r, id, deps } = await setup(1);
    r.failing.on = (_to, subj) => /Quick check/.test(subj);
    r.reading.set('maybe', cls('unclear'));
    r.reading.set('ok yes', cls('coming'));
    await handleReply(db, { runId: id, guestId: 'G001', body: 'maybe' }, at(60), deps);
    expect((await emails(db, id, `AND kind='clarify'`))[0].status).toBe('failed');
    await handleReply(db, { runId: id, guestId: 'G001', body: 'ok yes' }, at(90), deps);
    r.failing.on = () => false;
    await drainOutbox(db, deps, at(300));
    expect((await emails(db, id, `AND kind='clarify'`))[0].status).toBe('cancelled');
  });

  it('applicability is re-checked atomically at claim: a reply that lands between selection and claim stops the send', async () => {
    const { db, r, id } = await setup(1);
    r.failing.on = (_to, subj) => /Reminder/.test(subj);
    await tickRun(db, await runRow(db, id), at(11 * 60), r.deps);
    r.failing.on = () => false;
    // Make the guest answer exactly after the outbox selected the failed reminder and before it claims it.
    let fired = false;
    const racing = { query: async (t: string, p?: any[]) => {
      const out = await db.query(t, p);
      if (!fired && /FROM emails\s+WHERE direction='out' AND attempts/.test(t) && out.length) { fired = true; await db.query(`UPDATE guests SET status='coming' WHERE run_id=$1 AND guest_id='G001'`, [id]); }
      return out;
    } };
    const before = r.deliveries.length;
    await drainOutbox(racing, r.deps, at(30 * 60));
    expect(fired).toBe(true);
    expect(r.deliveries.length).toBe(before);
    expect((await emails(db, id, `AND kind='reminder'`))[0].status).toBe('cancelled');
  });
});

describe('defect 5: an opt-out is permanent, even if the row that established it is later revised', () => {
  it('a reply row that says opt_out is never re-read, and a later review cannot change the guest', async () => {
    const { db, r, id, deps } = await setup(1);
    r.reading.set('hmm ok yes', fb('coming', 0, 5));
    r.reading.set('no more mail please', cls('opt_out'));
    await handleReply(db, { runId: id, guestId: 'G001', body: 'hmm ok yes' }, at(60), deps);
    await handleReply(db, { runId: id, guestId: 'G001', body: 'no more mail please' }, at(90), deps);
    expect((await guestRow(db, id, 'G001')).status).toBe('optout');
    // simulate any path that revises the opt-out row itself
    await db.query(`UPDATE emails SET intent='unclear', status='needs_review', next_review_at=NULL WHERE run_id=$1 AND body='no more mail please'`, [id]);
    r.reading.set('no more mail please', cls('coming', 3));
    r.reading.set('hmm ok yes', cls('coming', 2));
    await reviewFlaggedReplies(db, at(400), deps);
    await reviewFlaggedReplies(db, at(900), deps);
    expect(await guestRow(db, id, 'G001')).toMatchObject({ status: 'optout', plus_ones: 0 });
    expect(await guestRow(db, id, 'G001')).toMatchObject({ final_status: null });
    await tickRun(db, await runRow(db, id), at(61 * 60), deps);
    expect((await emails(db, id, `AND kind='final'`))[0].body).toContain('G001 | DECLINED | 0');
  });

  it('a pending reading for an opted-out guest, applied late, cannot bring them back', async () => {
    const { db, r, id, deps } = await setup(1);
    const gate = deferred<ReturnType<typeof cls>>();
    r.deps.classify = async (text) => (text === 'slow yes' ? gate.promise : cls('opt_out'));
    const slow = handleReply(db, { runId: id, guestId: 'G001', body: 'slow yes' }, at(60), deps);
    await until(async () => (await emails(db, id, `AND direction='in'`)).length === 1);
    await handleReply(db, { runId: id, guestId: 'G001', body: 'stop' }, at(61), deps);
    gate.resolve(cls('coming', 4));
    await slow;
    expect((await guestRow(db, id, 'G001')).status).toBe('optout');
    expect((await guestRow(db, id, 'G001')).optout_at).toBeTruthy();
  });
});
void mkDb; void rig; void ev; void guest; void startRun;
