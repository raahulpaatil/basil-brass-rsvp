import { describe, it, expect } from 'vitest';
import { handleReply, tickRun, closeRun } from '../lib/engine';
import { allocate } from '../lib/allocate';
import { setup, at, cls, emails, runRow, deferred, until } from './helpers';

/**
 * Delegated product decisions (see docs/superpowers/specs/2026-12-01-v2-reliability-design.md, section 5).
 *  1. A reply that ARRIVED before the window closed counts, even if the reader is still busy at the deadline.
 *  2. A party is seated whole or waitlisted whole; smaller parties may still fill seats a bigger party could not use.
 *  3. (migration.test.ts) An upgrade never changes an accepted state; pre-upgrade replies are kept as read and shown to the host.
 */
describe('decision 1: arrival time counts, reading time does not', () => {
  const body = 'yes count me in';

  it('closing waits for a reply that arrived in time and is still being read, then counts it', async () => {
    const { db, r, id, deps } = await setup(1, { rsvp_window_minutes: 5 });
    const gate = deferred<ReturnType<typeof cls>>();
    r.deps.classify = async () => gate.promise;
    const p = handleReply(db, { runId: id, guestId: 'G001', body }, at(4 * 60 + 59), deps);
    await until(async () => (await emails(db, id, `AND direction='in'`)).length === 1);
    await tickRun(db, await runRow(db, id), at(5 * 60 + 2), deps); // past the deadline, reader still busy
    expect((await runRow(db, id)).status).toBe('open');
    expect(await emails(db, id, `AND kind='final'`)).toHaveLength(0);
    gate.resolve(cls('coming', 1));
    expect(await p).toMatchObject({ ok: true, accepted: true, interpreted_as: 'coming' });
    await tickRun(db, await runRow(db, id), at(5 * 60 + 3), deps);
    expect((await runRow(db, id)).status).toBe('closed');
    expect((await emails(db, id, `AND kind='final'`))[0].body).toContain('G001 | ATTENDING | 2');
  });

  it('the close claim itself refuses while an on-time reply is in flight', async () => {
    const { db, r, id, deps } = await setup(1, { rsvp_window_minutes: 5 });
    const gate = deferred<ReturnType<typeof cls>>();
    r.deps.classify = async () => gate.promise;
    const p = handleReply(db, { runId: id, guestId: 'G001', body }, at(4 * 60 + 59), deps);
    await until(async () => (await emails(db, id, `AND direction='in'`)).length === 1);
    expect(await closeRun(db, await runRow(db, id), at(5 * 60 + 1), deps)).toBe(false);
    expect((await runRow(db, id)).status).toBe('open');
    gate.resolve(cls('coming'));
    await p;
  });

  it('a read that never finishes is still counted at close, by the fallback rules, never silently dropped', async () => {
    const { db, r, id, deps } = await setup(1, { rsvp_window_minutes: 5 });
    r.deps.classify = async () => { throw new Error('request died'); };
    await expect(handleReply(db, { runId: id, guestId: 'G001', body }, at(4 * 60 + 59), deps)).rejects.toThrow();
    r.classifyCalls.length = 0;
    // no time left for a model call at close: rules decide
    await tickRun(db, await runRow(db, id), at(7 * 60), deps, { deadline: Date.now() + 3000 });
    expect((await runRow(db, id)).status).toBe('closed');
    const row = (await emails(db, id, `AND direction='in'`))[0];
    expect(row.status).toBe('received');
    expect(row).toMatchObject({ source: 'rules', intent: 'coming' });
    expect(row.note).toMatch(/window closed|did not answer/i);
    expect((await emails(db, id, `AND kind='final'`))[0].body).toContain('G001 | ATTENDING | 1');
  });

  it('a reply that arrives after the deadline is still rejected', async () => {
    const { db, id, deps } = await setup(1, { rsvp_window_minutes: 5 });
    const res: any = await handleReply(db, { runId: id, guestId: 'G001', body }, at(5 * 60 + 1), deps);
    expect(res.accepted).toBe(false);
    expect((await emails(db, id, `AND direction='in'`))[0].status).toBe('ignored_window_closed');
  });
});

describe('decision 2: whole parties, leftover seats may be backfilled by smaller parties', () => {
  const g = (id: string, plus: number, min: number, vip = false) => ({ guest_id: id, position: Number(id.slice(1)), vip, status: 'coming' as const, plus_ones: plus, replied_at: new Date(2026, 0, 1, 0, min) });

  it('a party that does not fit is waitlisted whole; a later smaller party takes the seats left over', () => {
    const out = Object.fromEntries(allocate([g('G1', 2, 1), g('G2', 3, 2), g('G3', 1, 3), g('G4', 0, 4)], 5).map((o) => [o.guest_id, o]));
    expect(out.G1).toMatchObject({ status: 'ATTENDING', seats: 3 });
    expect(out.G2).toMatchObject({ status: 'WAITLISTED', seats: 0 }); // 4 do not fit in the 2 left: never split
    expect(out.G3).toMatchObject({ status: 'ATTENDING', seats: 2 });
    expect(out.G4).toMatchObject({ status: 'WAITLISTED' });
  });

  it('a VIP whose party does not fit is waitlisted too: VIP priority is order, not an override of capacity', () => {
    const out = Object.fromEntries(allocate([g('G1', 0, 1), g('G2', 5, 9, true)], 3).map((o) => [o.guest_id, o]));
    expect(out.G2.status).toBe('WAITLISTED');
    expect(out.G1.status).toBe('ATTENDING');
  });

  it('waitlisted guests are ranked in priority order and told the rule', async () => {
    const { db, r, id, deps } = await setup(4, { venue_capacity: 3, rsvp_window_minutes: 5 });
    r.reading.set('a', cls('coming', 2)); r.reading.set('b', cls('coming', 1)); r.reading.set('c', cls('coming', 3));
    await handleReply(db, { runId: id, guestId: 'G001', body: 'a' }, at(10), deps);
    await handleReply(db, { runId: id, guestId: 'G002', body: 'b' }, at(20), deps);
    await handleReply(db, { runId: id, guestId: 'G003', body: 'c' }, at(30), deps);
    await tickRun(db, await runRow(db, id), at(6 * 60), deps);
    const w = await emails(db, id, `AND kind='waitlist'`);
    expect(w.map((x) => x.subject)).toEqual(['[EV-01] You are on the waitlist', '[EV-01] You are on the waitlist']);
    const byGuest = Object.fromEntries(w.map((x) => [x.guest_id, x.body]));
    expect(byGuest.G002).toMatch(/number 1 on the waitlist/);
    expect(byGuest.G003).toMatch(/number 2 on the waitlist/);
    expect(byGuest.G002).toMatch(/party together|whole party/i);
  });
});
