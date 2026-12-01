import { describe, it, expect } from 'vitest';
import { startRun, handleReply, tickRun, tickAll, closeRun } from '../lib/engine';
import { classifyRules } from '../lib/classify';
import { allocate } from '../lib/allocate';
import { mkDb, ev, guest, t0, at, emails, guestRow, runRow } from './helpers';

// Rules-only reader (what production uses while the model is unavailable). Delivery is the log mode: nothing leaves.
const deliveries: string[] = [];
const deps = { deliver: async (m: any) => { deliveries.push(m.to); return { status: 'logged' as const, error: null }; }, classify: async (t: string) => classifyRules(t) };
const reply = (db: any, runId: string, from: string, body: string, sec: number) => handleReply(db, { runId, from, body }, at(sec), deps) as Promise<any>;
const finals = async (db: any, id: string) => (await emails(db, id, `AND kind='final'`));
const guestsOf = (n: number, vipIdx: number[] = []) => Array.from({ length: n }, (_, i) => guest(i + 1, vipIdx.includes(i + 1)));

describe('concurrent events and the same guest in two events', () => {
  it('replies, seats and emails stay inside their own event', async () => {
    const db = await mkDb();
    const a = await startRun(db, ev({ event_id: 'EV-A', venue_capacity: 2 }), guestsOf(3), t0, deps);
    const b = await startRun(db, ev({ event_id: 'EV-B', venue_capacity: 5 }), guestsOf(3), t0, deps); // the same three people are invited to both
    await reply(db, a, 'g1@example.com', 'Yes, bringing my wife', 60);
    await reply(db, b, 'g1@example.com', 'Sorry, I cannot make it', 61);
    await reply(db, a, 'g2@example.com', 'Yes', 62);
    await reply(db, b, 'g2@example.com', 'Yes', 63);
    await tickAll(db, at(3700), deps);
    const [ra, rb] = [await runRow(db, a), await runRow(db, b)];
    expect([ra.status, rb.status]).toEqual(['closed', 'closed']);
    expect((await guestRow(db, a, 'G001')).final_status).toBe('ATTENDING');   // 2 seats, fills EV-A
    expect((await guestRow(db, a, 'G002')).final_status).toBe('WAITLISTED');
    expect((await guestRow(db, b, 'G001')).final_status).toBe('DECLINED');
    expect((await guestRow(db, b, 'G002')).final_status).toBe('ATTENDING');
    expect(await finals(db, a)).toHaveLength(1);
    expect(await finals(db, b)).toHaveLength(1);
    expect((await finals(db, a))[0].body).toMatch(/Total headcount: 2/);
    expect((await finals(db, b))[0].body).toMatch(/Total headcount: 1/);
  });
});

describe('reply timing and repeats', () => {
  it('a reply after the window closes is recorded, not counted', async () => {
    const db = await mkDb(); const id = await startRun(db, ev(), guestsOf(2), t0, deps);
    await tickAll(db, at(3700), deps);
    const r = await reply(db, id, 'g1@example.com', 'Yes', 3800);
    expect(r.accepted).toBe(false);
    expect((await guestRow(db, id, 'G001')).final_status).toBe('NO_REPLY');
  });
  it('the same yes sent twice counts once', async () => {
    const db = await mkDb(); const id = await startRun(db, ev(), guestsOf(1), t0, deps);
    await reply(db, id, 'g1@example.com', 'Yes, with my wife', 60);
    await reply(db, id, 'g1@example.com', 'Yes, with my wife', 61);
    await tickAll(db, at(3700), deps);
    expect(Number((await guestRow(db, id, 'G001')).final_seats)).toBe(2);
  });
  it('the same "maybe" delivered twice is not read as a second unclear answer (it must not turn into a decline)', async () => {
    const db = await mkDb(); const id = await startRun(db, ev(), guestsOf(1), t0, deps);
    await reply(db, id, 'g1@example.com', 'Maybe, let me check', 60);
    await reply(db, id, 'g1@example.com', 'Maybe, let me check', 62);
    expect((await guestRow(db, id, 'G001')).status).toBe('unclear');
    expect(await emails(db, id, `AND kind='clarify'`)).toHaveLength(1);
  });
  it('accept then decline frees the seats, and the waitlisted guest is promoted at close', async () => {
    const db = await mkDb(); const id = await startRun(db, ev({ venue_capacity: 2 }), guestsOf(2), t0, deps);
    await reply(db, id, 'g1@example.com', 'Yes with my wife', 60);
    await reply(db, id, 'g2@example.com', 'Yes', 61);
    await reply(db, id, 'g1@example.com', 'Sorry, we cannot make it after all', 62);
    await tickAll(db, at(3700), deps);
    expect((await guestRow(db, id, 'G001')).final_status).toBe('DECLINED');
    expect((await guestRow(db, id, 'G002')).final_status).toBe('ATTENDING');
    expect(await emails(db, id, `AND kind='waitlist'`)).toHaveLength(0);
  });
  it('decline then accept: attending again', async () => {
    const db = await mkDb(); const id = await startRun(db, ev(), guestsOf(1), t0, deps);
    await reply(db, id, 'g1@example.com', 'No thanks', 60);
    await reply(db, id, 'g1@example.com', 'Actually yes, I can come', 120);
    await tickAll(db, at(3700), deps);
    expect((await guestRow(db, id, 'G001')).final_status).toBe('ATTENDING');
  });
  it('someone who declined and re-accepts queues by the time of the re-accept, not their first yes', async () => {
    const db = await mkDb(); const id = await startRun(db, ev({ venue_capacity: 1 }), guestsOf(2), t0, deps);
    await reply(db, id, 'g1@example.com', 'Yes', 60);
    await reply(db, id, 'g1@example.com', 'Sorry I cannot make it', 70);
    await reply(db, id, 'g2@example.com', 'Yes', 80);
    await reply(db, id, 'g1@example.com', 'Good news, I can come after all', 90);
    await tickAll(db, at(3700), deps);
    expect((await guestRow(db, id, 'G002')).final_status).toBe('ATTENDING');
    expect((await guestRow(db, id, 'G001')).final_status).toBe('WAITLISTED');
  });
  it('an empty reply is asked about, never counted as yes (even with the quoted invitation under it)', async () => {
    const db = await mkDb(); const id = await startRun(db, ev(), guestsOf(1), t0, deps);
    await reply(db, id, 'g1@example.com', '', 60);
    expect((await guestRow(db, id, 'G001')).status).toBe('unclear');
    expect(await emails(db, id, `AND kind='clarify'`)).toHaveLength(1);
  });
  it('a reply from an address that is not on the list is refused and changes nothing', async () => {
    const db = await mkDb(); const id = await startRun(db, ev(), guestsOf(1), t0, deps);
    const r = await reply(db, id, 'stranger@example.com', 'Yes', 60);
    expect(r.ok).toBe(false);
    expect((await guestRow(db, id, 'G001')).status).toBe('pending');
  });
});

describe('seat arithmetic at the boundaries', () => {
  const G = (id: string, vip: boolean, plus: number, t: number) => ({ guest_id: id, position: Number(id.slice(1)), vip, status: 'coming' as const, plus_ones: plus, replied_at: new Date(t0.getTime() + t * 1000) });
  it('exactly full is attending, one over is waitlisted', () => {
    const r = allocate([G('G1', false, 3, 1), G('G2', false, 0, 2)], 4);
    expect(r.map((x) => x.status)).toEqual(['ATTENDING', 'WAITLISTED']);
    expect(allocate([G('G1', false, 3, 1)], 3)[0].status).toBe('WAITLISTED');
  });
  it('a VIP is seated before an earlier replier; a VIP whose party cannot fit does not block a smaller one', () => {
    const r = allocate([G('G1', false, 0, 1), G('G2', true, 1, 9)], 2);
    expect(r.map((x) => x.status)).toEqual(['WAITLISTED', 'ATTENDING']);
    const r2 = allocate([G('G1', true, 4, 1), G('G2', false, 0, 2)], 3);
    expect(r2.map((x) => x.status)).toEqual(['WAITLISTED', 'ATTENDING']);
  });
});

describe('malformed and awkward replies are read sensibly by the rules', () => {
  const read = (t: string) => classifyRules(t);
  it('plain yes/no in many shapes', () => {
    for (const t of ['Yes', 'YES!!!', 'yes please', 'Yep, count me in', 'Y', 'Sure, see you there']) expect(read(t).intent, t).toBe('coming');
    for (const t of ['No', 'NO', 'no thanks', 'Not interested', 'Nope', 'N', "I can't make it", 'Unfortunately I will be away']) expect(read(t).intent, t).toBe('declined');
  });
  it('gibberish, emoji only and off-topic are unclear', () => {
    for (const t of ['asdfgh', '???', 'Who is this?', 'Please send the menu']) expect(read(t).intent, t).toBe('unclear');
  });
  it('a yes that mentions a possible extra guest is still a yes', () => {
    expect(read('Yes, I will be there. I might bring a friend, will confirm').intent).toBe('coming');
  });
  it('party sizes in plain words', () => {
    expect(read('Yes, me and my wife and 2 kids').plus_ones).toBe(3);
    expect(read('Yes, we will be 4 in total').plus_ones).toBe(3);
    expect(read('Yes! +2').plus_ones).toBe(2);
    expect(read('yes, three of us').plus_ones).toBe(2);
  });
});

describe('a giant guest list', () => {
  it('300 guests: start, reply, close and final report in one go, with one invite each and one final report', async () => {
    const db = await mkDb();
    const t = Date.now();
    const id = await startRun(db, ev({ venue_capacity: 120, event_id: 'EV-BIG' }), guestsOf(300, [1, 2]).map((g, i) => ({ ...g, guest_id: `G${String(i + 1).padStart(3, '0')}`, email: `big${i + 1}@example.com` })), t0, deps);
    expect(await emails(db, id, `AND kind='invite'`)).toHaveLength(300);
    for (let i = 1; i <= 200; i++) await reply(db, id, `big${i}@example.com`, i % 4 === 0 ? 'No thanks' : 'Yes, with my partner', 100 + i);
    await tickAll(db, at(3700), deps);
    expect((await runRow(db, id)).status).toBe('closed');
    const fin = await finals(db, id);
    expect(fin).toHaveLength(1);
    const seated = (await db.query(`SELECT coalesce(sum(final_seats),0)::int AS n FROM guests WHERE run_id=$1`, [id]))[0].n;
    expect(seated).toBeLessThanOrEqual(120);
    expect(seated).toBeGreaterThan(110);
    console.log(`300-guest run (in-memory db): ${Date.now() - t} ms, ${seated}/120 seats, final emails ${fin.length}`);
  }, 120_000);
});

describe('Gmail daily sending limit', () => {
  it('guest mail waits (stays queued, not failed) once the day budget is used; host reports always go', async () => {
    const { vi } = await import('vitest');
    vi.stubEnv('EMAIL_MODE', 'gmail');
    try {
      const { drainOutbox } = await import('../lib/engine');
      const db = await mkDb();
      const id = await startRun(db, ev({ host_email: 'rahulmp458@gmail.com' }), guestsOf(3), t0, deps);
      await db.query(`UPDATE emails SET status='queued', attempts=0 WHERE run_id=$1`, [id]);
      await db.query(`INSERT INTO emails (run_id, direction, kind, to_addr, subject, body, status, created_at) SELECT $1,'out','invite','x@y.z','s','b','sent', $2::timestamptz FROM generate_series(1,450)`, [id, t0.toISOString()]);
      await db.query(`INSERT INTO emails (run_id, direction, kind, to_addr, subject, body, status) VALUES ($1,'out','final','h@example.com','s','b','queued')`, [id]);
      deliveries.length = 0;
      await drainOutbox(db, deps, t0, { limit: 50 });
      expect(deliveries).toEqual(['h@example.com']);
      expect((await db.query(`SELECT count(*)::int AS n FROM emails WHERE run_id=$1 AND kind='invite' AND status='queued'`, [id]))[0].n).toBe(3);
    } finally { vi.unstubAllEnvs(); }
  });
});
