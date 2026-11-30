import { describe, it, expect } from 'vitest';
import { PGlite } from '@electric-sql/pglite';
import { allocate } from '../lib/allocate';
import { classifyRules } from '../lib/classify';
import { startRun, handleReply, tickRun, getRunView } from '../lib/engine';
import { classifyRules as rules } from '../lib/classify';
import type { Db } from '../lib/db';

async function mkDb(): Promise<Db> {
  const p = new PGlite();
  return { query: async (t, params = []) => (await p.query(t, params)).rows as any[] };
}
const deps = () => ({ mailer: { send: async (db: Db, m: any) => { await db.query(`INSERT INTO emails(run_id,guest_id,direction,kind,to_addr,subject,body,status) VALUES($1,$2,'out',$3,$4,$5,$6,'logged')`, [m.runId, m.guestId ?? null, m.kind, m.to, m.subject, m.body]); } }, classify: async (t: string) => rules(t) });
const ev = { event_id: 'EV-01', event_name: 'Test', venue_capacity: 3, host_email: 'host@example.com', reminder_gap_minutes: 10, rsvp_window_minutes: 60 };
const gs = [
  { guest_id: 'G001', name: 'A', email: 'a@example.com', vip: false },
  { guest_id: 'G002', name: 'B', email: 'b@example.com', vip: true },
  { guest_id: 'G003', name: 'C', email: 'c@example.com', vip: false },
];

describe('classifier', () => {
  it('reads plain replies', () => {
    expect(classifyRules('Yes, I will be there').intent).toBe('coming');
    expect(classifyRules('Sorry, cannot make it').intent).toBe('declined');
    expect(classifyRules('Please unsubscribe me').intent).toBe('opt_out');
  });
});

describe('allocation', () => {
  it('seats VIP first, then reply order, waitlists whole parties', () => {
    const t = (m: number) => new Date(2026, 0, 1, 0, m);
    const out = allocate([
      { guest_id: 'G001', position: 1, vip: false, status: 'coming', plus_ones: 0, replied_at: t(1) },
      { guest_id: 'G002', position: 2, vip: true, status: 'coming', plus_ones: 1, replied_at: t(5) },
      { guest_id: 'G003', position: 3, vip: false, status: 'coming', plus_ones: 0, replied_at: t(2) },
    ], 3);
    const m = Object.fromEntries(out.map((o) => [o.guest_id, o]));
    expect(m.G002).toMatchObject({ status: 'ATTENDING', seats: 2 });
    expect(m.G001).toMatchObject({ status: 'ATTENDING', seats: 1 });
    expect(m.G003.status).toBe('WAITLISTED');
  });
});

describe('engine flow', () => {
  it('runs reminders, replies and a final report', async () => {
    const db = await mkDb();
    const d = deps();
    const t0 = new Date('2026-01-01T00:00:00Z');
    const id = await startRun(db, ev, gs, t0, d);
    let rows = await db.query(`SELECT * FROM emails WHERE run_id=$1 AND direction='out'`, [id]);
    expect(rows.length).toBe(3);
    const r1 = await handleReply(db, { runId: id, guestId: 'G001', body: 'Yes, coming with my wife' }, new Date(t0.getTime() + 60_000), d);
    expect(r1.ok).toBe(true);
    await handleReply(db, { runId: id, guestId: 'G002', body: 'Count me in' }, new Date(t0.getTime() + 120_000), d);
    // reminder after gap
    let run = (await db.query(`SELECT * FROM runs WHERE id=$1`, [id]))[0];
    await tickRun(db, run, new Date(t0.getTime() + 11 * 60_000), d);
    rows = await db.query(`SELECT * FROM emails WHERE run_id=$1 AND kind='reminder'`, [id]);
    expect(rows.length).toBe(1); // only G003 is pending
    // idempotent
    run = (await db.query(`SELECT * FROM runs WHERE id=$1`, [id]))[0];
    await tickRun(db, run, new Date(t0.getTime() + 11 * 60_000 + 1000), d);
    expect((await db.query(`SELECT * FROM emails WHERE run_id=$1 AND kind='reminder'`, [id])).length).toBe(1);
    // close window
    run = (await db.query(`SELECT * FROM runs WHERE id=$1`, [id]))[0];
    await tickRun(db, run, new Date(t0.getTime() + 61 * 60_000), d);
    const v = await getRunView(db, id, new Date(t0.getTime() + 62 * 60_000), d);
    expect(v!.run.status).not.toBe('open');
    const fin = v!.emails.find((e: any) => e.kind === 'final')!;
    expect(fin.subject).toBe('[EV-01] Final headcount');
    expect(fin.body).toContain('G002 | ATTENDING | 1');
    expect(fin.body).toContain('G003 | NO_REPLY | 0');
    // late reply rejected
    const late = await handleReply(db, { runId: id, guestId: 'G003', body: 'yes' }, new Date(t0.getTime() + 70 * 60_000), d);
    expect((late as any).accepted).toBe(false);
  });
});
