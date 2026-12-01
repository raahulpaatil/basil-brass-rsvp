import { describe, it, expect } from 'vitest';
import { PGlite } from '@electric-sql/pglite';
import type { Db } from '../lib/db';
import { ensureSchema } from '../lib/db';
import { handleReply, tickRun, getRunView, reviewFlaggedReplies } from '../lib/engine';
import { LEGACY_SCHEMA } from './fixtures/legacy-schema';
import { rig, cls, at, t0, emails, guestRow, runRow } from './helpers';

/** A database exactly as the deployed v1 app left it: replies already counted, some awaiting a second look. */
async function legacyDb() {
  const p = new PGlite();
  const db: Db = { query: async (t, params = []) => (await p.query(t, params)).rows as any[] };
  for (const s of LEGACY_SCHEMA) await db.query(s);
  const run = 'run_legacy000001';
  await db.query(`INSERT INTO runs (id,event_id,event_name,capacity,host_email,reminder_gap_minutes,rsvp_window_minutes,status,started_at,closes_at) VALUES ($1,'EV-L','Legacy',10,'host@example.com',10,60,'open',$2,$3)`, [run, t0.toISOString(), at(3600).toISOString()]);
  const g = (id: string, n: number, status: string, plus: number, diet: string, repliedSec: number | null, extra = '') =>
    db.query(`INSERT INTO guests (run_id,guest_id,position,name,email,vip,status,plus_ones,dietary,replied_at,first_email_at,clarifications_sent) VALUES ($1,$2,$3,$4,$5,false,$6,$7,$8,$9,$10,${extra || 0})`,
      [run, id, n, `Guest ${n}`, `g${n}@example.com`, status, plus, diet, repliedSec === null ? null : at(repliedSec).toISOString(), t0.toISOString()]);
  await g('G001', 0, 'coming', 1, '["vegan"]', 60);
  await g('G002', 1, 'declined', 0, '[]', null);
  await g('G003', 2, 'pending', 0, '[]', null);
  await g('G004', 3, 'unclear', 0, '[]', null, '1');
  await g('G005', 4, 'coming', 0, '[]', 100); // accepted by the old rules while Gemini was down
  await g('G006', 5, 'optout', 0, '[]', null);
  const mail = (guest: string, dir: string, kind: string, status: string, body: string, attempts = 1) =>
    db.query(`INSERT INTO emails (run_id,guest_id,direction,kind,to_addr,subject,body,status,attempts) VALUES ($1,$2,$3,$4,'x@example.com','s',$5,$6,$7)`, [run, guest, dir, kind, body, status, attempts]);
  await mail('G001', 'in', 'reply', 'received', 'Yes, bringing my wife. She is vegan.');
  await mail('G002', 'in', 'reply', 'received', 'Sorry, cannot make it');
  await mail('G004', 'out', 'clarify', 'logged', 'clarify body');
  await mail('G004', 'in', 'reply', 'received', 'maybe');
  await mail('G005', 'in', 'reply', 'needs_review', 'we would love to come along', 1);
  await mail('G006', 'in', 'reply', 'received', 'please stop emailing me');
  return { db, run };
}
const fresh = (db: Db): Db => ({ query: (t, p) => db.query(t, p) }); // a new object = a cold start that has not run ensureSchema yet

describe('defect 2: upgrading a live v1 database keeps accepted state', () => {
  it('upgrade preserves every guest as a baseline and does not guess history from raw email text', async () => {
    const { db, run } = await legacyDb();
    await ensureSchema(db);
    const g = (id: string) => guestRow(db, run, id);
    expect(await g('G001')).toMatchObject({ status: 'coming', plus_ones: 1, dietary: '["vegan"]', baseline_status: 'coming', baseline_plus_ones: 1 });
    expect(await g('G002')).toMatchObject({ status: 'declined', baseline_status: 'declined' });
    expect(await g('G004')).toMatchObject({ status: 'unclear', baseline_status: 'unclear' });
    expect(await g('G006')).toMatchObject({ status: 'optout', baseline_status: 'optout' });
    expect((await g('G006')).optout_at).toBeTruthy();
    const rows = await emails(db, run, `AND direction='in'`);
    expect(rows.every((x) => x.intent === null)).toBe(true); // nothing was inferred from the raw text
  });

  it('pre-v2 replies waiting for a second look are retired and visible, not re-read against a guess that cannot be undone', async () => {
    const { db, run } = await legacyDb();
    await ensureSchema(db);
    const r = rig(db);
    r.reading.set('we would love to come along', cls('declined'));
    await reviewFlaggedReplies(db, at(500), r.deps);
    expect(r.classifyCalls).toHaveLength(0);
    const row = (await emails(db, run, `AND guest_id='G005' AND direction='in'`))[0];
    expect(row.status).toBe('review_expired');
    expect(row.note).toMatch(/before v2/i);
    expect((await guestRow(db, run, 'G005')).status).toBe('coming');
  });

  it('tells the host about pre-upgrade replies kept as read (open run), without any model call', async () => {
    const { db, run } = await legacyDb();
    await ensureSchema(db);
    const r = rig(db);
    const v = await getRunView(db, run, at(500), r.deps, { budgetMs: 5000 });
    expect(r.classifyCalls).toHaveLength(0);
    expect(v!.attention.replies_kept_from_before_v2).toBe(1);
    expect((await guestRow(db, run, 'G005')).status).toBe('coming');
  });

  it('a new unclear reply does NOT erase an accepted yes from before the upgrade', async () => {
    const { db, run } = await legacyDb();
    await ensureSchema(db);
    const r = rig(db);
    r.reading.set('maybe not', cls('unclear'));
    await handleReply(db, { runId: run, guestId: 'G001', body: 'maybe not' }, at(600), r.deps);
    expect(await guestRow(db, run, 'G001')).toMatchObject({ status: 'coming', plus_ones: 1, dietary: '["vegan"]' });
    expect((await guestRow(db, run, 'G001')).replied_at).toBeTruthy();
  });

  it('new replies build on the baseline: decline then yes, unclear twice, and an opt-out stays out', async () => {
    const { db, run } = await legacyDb();
    await ensureSchema(db);
    const r = rig(db);
    r.reading.set('yes please', cls('coming', 2, ['halal']));
    r.reading.set('still maybe', cls('unclear'));
    r.reading.set('no thanks', cls('declined'));
    await handleReply(db, { runId: run, guestId: 'G002', body: 'yes please' }, at(600), r.deps); // declined -> coming
    await handleReply(db, { runId: run, guestId: 'G004', body: 'still maybe' }, at(601), r.deps); // legacy unclear + unclear -> final
    await handleReply(db, { runId: run, guestId: 'G001', body: 'no thanks' }, at(602), r.deps); // coming -> declined
    const blocked: any = await handleReply(db, { runId: run, guestId: 'G006', body: 'yes please' }, at(603), r.deps);
    expect(await guestRow(db, run, 'G002')).toMatchObject({ status: 'coming', plus_ones: 2, dietary: '["halal"]' });
    expect((await guestRow(db, run, 'G004')).status).toBe('unclear_final');
    expect((await guestRow(db, run, 'G001')).status).toBe('declined');
    expect(blocked.accepted).toBe(false);
    expect((await guestRow(db, run, 'G006')).status).toBe('optout');
    expect(await emails(db, run, `AND kind='clarify'`)).toHaveLength(1); // the legacy clarification is not sent again
  });

  it('the upgraded run closes with the preserved state in the final report', async () => {
    const { db, run } = await legacyDb();
    await ensureSchema(db);
    const r = rig(db);
    await tickRun(db, await runRow(db, run), at(61 * 60), r.deps);
    const fin = (await emails(db, run, `AND kind='final'`))[0].body;
    expect(fin).toContain('G001 | ATTENDING | 2');
    expect(fin).toContain('G002 | DECLINED | 0');
    expect(fin).toContain('G003 | NO_REPLY | 0');
    expect(fin).toContain('G004 | DECLINED | 0');
    expect(fin).toContain('G005 | ATTENDING | 1');
    expect(fin).toContain('G006 | DECLINED | 0');
    expect(fin).toContain('vegan: 1');
  });

  it('running the migration again (a later cold start) never re-baselines a guest that has since moved', async () => {
    const { db, run } = await legacyDb();
    await ensureSchema(db);
    const r = rig(db);
    r.reading.set('no thanks', cls('declined'));
    await handleReply(db, { runId: run, guestId: 'G001', body: 'no thanks' }, at(600), r.deps);
    const baseline = (await guestRow(db, run, 'G001')).baseline_status;
    const db2 = fresh(db);
    await ensureSchema(db2);
    await ensureSchema(fresh(db));
    expect(await guestRow(db, run, 'G001')).toMatchObject({ status: 'declined', baseline_status: baseline });
    const v: any = await getRunView(db2, run, at(700), r.deps);
    expect(v.guests.find((x: any) => x.guest_id === 'G001').status).toBe('declined');
  });
});
