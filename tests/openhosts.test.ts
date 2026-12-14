import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';
import * as XLSX from 'xlsx';
import { isLiveHost, isLiveRun } from '../lib/live';
import { handleUpload, handleReply, startRun, tickRun } from '../lib/engine';
import { mkDb, rig, ev, guest, t0, at, emails, runRow } from './helpers';

const GRADER = 'grader.host@gmail.com';
beforeEach(() => { vi.stubEnv('EMAIL_MODE', 'gmail'); vi.stubEnv('REAL_EMAIL_HOSTS', ''); vi.stubEnv('REAL_EMAIL_POLICY', ''); vi.stubEnv('GMAIL_ADDRESS', ''); vi.stubEnv('LIVE_MAX_GUESTS', ''); });
afterEach(() => vi.unstubAllEnvs());

function book(host: string, guestEmails: string[], eventId = 'EV-77') {
  const wb = XLSX.utils.book_new();
  XLSX.utils.book_append_sheet(wb, XLSX.utils.json_to_sheet([{ event_id: eventId, event_name: 'Grader dinner', venue_capacity: 100, host_email: host, reminder_gap_minutes: 3, rsvp_window_minutes: 10 }]), 'Event');
  XLSX.utils.book_append_sheet(wb, XLSX.utils.json_to_sheet(guestEmails.map((e, i) => ({ guest_id: `G${String(i + 1).padStart(3, '0')}`, name: `Guest ${i + 1}`, email: e, vip: 'no' }))), 'Guests');
  return XLSX.write(wb, { type: 'buffer', bookType: 'xlsx' }) as Buffer;
}
const real = (n: number) => Array.from({ length: n }, (_, i) => `person${i + 1}@gmail.com`);

describe('open hosts: a grader with their own host address gets real email', () => {
  it('any real host address is live in gmail mode; synthetic, malformed and missing hosts and log mode are not', () => {
    expect(isLiveHost(GRADER)).toBe(true);
    expect(isLiveHost('GRADER.Host@Gmail.com')).toBe(true);
    expect(isLiveHost('rahulmp458@gmail.com')).toBe(true);
    for (const h of ['host@example.com', 'host@mail.example.org', 'x@y.test', 'not-an-email', 'two words@gmail.com', '', null, undefined]) expect(isLiveHost(h), String(h)).toBe(false);
    vi.stubEnv('EMAIL_MODE', 'log');
    expect(isLiveHost(GRADER)).toBe(false);
    expect(isLiveRun({ host_email: GRADER })).toBe(false);
  });
  it('the closed policy (REAL_EMAIL_POLICY=allowlist) keeps the old behaviour: only the approved list is live', () => {
    vi.stubEnv('REAL_EMAIL_POLICY', 'allowlist');
    expect(isLiveHost(GRADER)).toBe(false);
    expect(isLiveHost('rahulmp458@gmail.com')).toBe(true);
    vi.stubEnv('REAL_EMAIL_HOSTS', GRADER);
    expect(isLiveHost(GRADER)).toBe(true);
  });
  it('uploading a template with a grader host and real guests starts a live run', async () => {
    const db = await mkDb(); const r = rig(db);
    const res = await handleUpload(db, book(GRADER, real(3)), 'x.xlsx', t0, r.deps);
    expect(res.httpStatus).toBe(200);
    expect(res.body.live).toBe(true);
    expect(r.deliveries.filter((d) => d.subject.includes('Please RSVP')).map((d) => d.to).sort()).toEqual(real(3).sort());
  });
  it('the untouched template (host@example.com, example.com guests) stays a simulation', async () => {
    const db = await mkDb(); const r = rig(db);
    const res = await handleUpload(db, book('host@example.com', ['a@example.com', 'b@example.com']), 'x.xlsx', t0, r.deps);
    expect(res.httpStatus).toBe(200);
    expect(res.body.live).toBe(false);
  });
});

describe('abuse limits for live events', () => {
  it('30 real guest addresses are fine; 31 are refused with a clear message and nothing is created or sent', async () => {
    const db = await mkDb(); const r = rig(db);
    const ok = await handleUpload(db, book(GRADER, real(30), 'EV-30'), 'x.xlsx', t0, r.deps);
    expect(ok.httpStatus).toBe(200);
    const before = (await db.query(`SELECT count(*)::int AS n FROM runs`))[0].n;
    r.deliveries.length = 0;
    const bad = await handleUpload(db, book(GRADER, real(31), 'EV-31'), 'x.xlsx', at(5), r.deps);
    expect(bad.httpStatus).toBe(400);
    expect((bad.body.errors as string[]).join(' ')).toMatch(/up to 30 real guest addresses.*31/);
    expect((await db.query(`SELECT count(*)::int AS n FROM runs`))[0].n).toBe(before);
    expect(r.deliveries.filter((d) => d.subject.includes('Please RSVP'))).toHaveLength(0);
  });
  it('example.com guests do not count towards the cap, and a simulated host has no cap', async () => {
    const db = await mkDb(); const r = rig(db);
    const mixed = [...real(20), ...Array.from({ length: 40 }, (_, i) => `syn${i}@example.com`)];
    expect((await handleUpload(db, book(GRADER, mixed, 'EV-MIX'), 'x.xlsx', t0, r.deps)).httpStatus).toBe(200);
    const big = Array.from({ length: 80 }, (_, i) => `s${i}@example.com`);
    expect((await handleUpload(db, book('host@example.com', big, 'EV-SIM'), 'x.xlsx', at(1), r.deps)).httpStatus).toBe(200);
  });
  it('one host address can start at most 10 live events a day', async () => {
    const db = await mkDb(); const r = rig(db);
    for (let i = 0; i < 10; i++) expect((await handleUpload(db, book(GRADER, real(1), `EV-${i}`), 'x.xlsx', at(i), r.deps)).httpStatus).toBe(200);
    const eleventh = await handleUpload(db, book(GRADER, real(1), 'EV-X'), 'x.xlsx', at(20), r.deps);
    expect(eleventh.httpStatus).toBe(429);
    expect((eleventh.body.errors as string[]).join(' ')).toMatch(/10 live events/);
    const other = await handleUpload(db, book('someone.else@gmail.com', real(1), 'EV-Y'), 'x.xlsx', at(21), r.deps);
    expect(other.httpStatus).toBe(200);
  });
  it('a bad file tells a live host what is wrong (a real email), but at most 3 times a day per address', async () => {
    const db = await mkDb(); const r = rig(db);
    const bad = () => { const wb = XLSX.utils.book_new(); XLSX.utils.book_append_sheet(wb, XLSX.utils.json_to_sheet([{ event_id: 'EV-B', event_name: 'x', venue_capacity: 5, host_email: GRADER, reminder_gap_minutes: 3, rsvp_window_minutes: 10 }]), 'Event'); return XLSX.write(wb, { type: 'buffer', bookType: 'xlsx' }) as Buffer; };
    const notes: boolean[] = [];
    for (let i = 0; i < 4; i++) { const res = await handleUpload(db, bad(), 'x.xlsx', at(i), r.deps); expect(res.httpStatus).toBe(400); notes.push(res.body.host_notified === true); }
    expect(notes).toEqual([true, true, true, false]);
    expect(r.deliveries.filter((d) => d.to === GRADER && /Problem with your guest list/.test(d.subject))).toHaveLength(3);
  });
});

describe('a guest who has declined is never emailed again', () => {
  const live = (o: Record<string, unknown> = {}) => ev({ event_id: 'EV-D2', host_email: GRADER, venue_capacity: 10, rsvp_window_minutes: 60, reminder_gap_minutes: 20, ...o });
  const g = (n: number) => ({ guest_id: `G00${n}`, name: `Guest ${n}`, email: `real${n}@gmail.com`, vip: false });
  it('a decline gets no acknowledgement and no not-attending notice; a yes still gets both its ack and its confirmation', async () => {
    const db = await mkDb(); const r = rig(db);
    const id = await startRun(db, live(), [g(1), g(2), g(3)], t0, r.deps);
    r.reading.set('yes', { intent: 'coming', plus_ones: 0, dietary: [], source: 'gemini' });
    r.reading.set('no', { intent: 'declined', plus_ones: 0, dietary: [], source: 'gemini' });
    await handleReply(db, { runId: id, from: 'real1@gmail.com', body: 'yes' }, at(60), r.deps);
    await handleReply(db, { runId: id, from: 'real2@gmail.com', body: 'no' }, at(70), r.deps);
    await tickRun(db, await runRow(db, id), at(3700), r.deps);
    const out = await emails(db, id, `AND direction='out' AND guest_id IS NOT NULL AND kind NOT IN ('invite','reminder')`);
    const to2 = out.filter((e: any) => e.guest_id === 'G002');
    expect(to2.map((e: any) => e.kind)).toEqual([]);                      // declined: nothing after the invitation
    expect(out.filter((e: any) => e.guest_id === 'G001').map((e: any) => e.kind).sort()).toEqual(['ack', 'confirmed']);
  });
  it('yes then no: the earlier acknowledgement stands, nothing new is sent after the decline', async () => {
    const db = await mkDb(); const r = rig(db);
    const id = await startRun(db, live(), [g(1)], t0, r.deps);
    r.reading.set('yes', { intent: 'coming', plus_ones: 0, dietary: [], source: 'gemini' });
    r.reading.set('no', { intent: 'declined', plus_ones: 0, dietary: [], source: 'gemini' });
    await handleReply(db, { runId: id, from: 'real1@gmail.com', body: 'yes' }, at(60), r.deps);
    await handleReply(db, { runId: id, from: 'real1@gmail.com', body: 'no' }, at(120), r.deps);
    await tickRun(db, await runRow(db, id), at(3700), r.deps);
    const kinds = (await emails(db, id, `AND direction='out' AND guest_id='G001' AND kind NOT IN ('invite','reminder')`)).map((e: any) => e.kind);
    expect(kinds).toEqual(['ack']);
  });
  it('a guest still unclear at close is told we could not confirm (that is not a decline)', async () => {
    const db = await mkDb(); const r = rig(db);
    const id = await startRun(db, live(), [g(1)], t0, r.deps);
    r.reading.set('hmm', { intent: 'unclear', plus_ones: 0, dietary: [], source: 'gemini' });
    await handleReply(db, { runId: id, from: 'real1@gmail.com', body: 'hmm' }, at(60), r.deps);
    await handleReply(db, { runId: id, from: 'real1@gmail.com', body: 'hmm again' }, at(600), r.deps);
    await tickRun(db, await runRow(db, id), at(3700), r.deps);
    const kinds = (await emails(db, id, `AND direction='out' AND guest_id='G001' AND kind='not_attending'`)).length;
    expect(kinds).toBe(1);
  });
  it('a declined guest who writes after the window closed is not sent a late-reply notice either', async () => {
    const db = await mkDb(); const r = rig(db);
    const id = await startRun(db, live({ rsvp_window_minutes: 10 }), [g(1)], t0, r.deps);
    r.reading.set('no', { intent: 'declined', plus_ones: 0, dietary: [], source: 'gemini' });
    await handleReply(db, { runId: id, from: 'real1@gmail.com', body: 'no' }, at(60), r.deps);
    await tickRun(db, await runRow(db, id), at(700), r.deps);
    await handleReply(db, { runId: id, from: 'real1@gmail.com', body: 'sorry, still no' }, at(800), r.deps);
    expect(await emails(db, id, `AND kind='late'`)).toHaveLength(0);
  });
});
