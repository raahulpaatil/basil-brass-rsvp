import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';
import * as XLSX from 'xlsx';
import { startRun, tickRun, handleUpload } from '../lib/engine';
import { classifyRules } from '../lib/classify';
import { deliverEmail } from '../lib/email';
import { pollInbox } from '../lib/inbox';
import { mkDb, t0, at, ev, emails, guestRow, runRow } from './helpers';

// Dress-rehearsal scenarios against a fake Gmail (nothing reaches Google). Credentials below are fakes.
const HOST = 'rahulmp458@gmail.com';
const SCOPES = 'https://www.googleapis.com/auth/gmail.send https://www.googleapis.com/auth/gmail.readonly';
const b64 = (s: string) => Buffer.from(s).toString('base64url');
const deps = { deliver: deliverEmail, classify: async (t: string) => classifyRules(t) };

let sent: { to: string; subject: string; body: string }[] = [];
let inbox: Record<string, any> = {};
const dec = (s: string) => (s?.startsWith('=?UTF-8?B?') ? Buffer.from(s.slice(10, -2), 'base64').toString('utf8') : s);
beforeEach(() => {
  sent = []; inbox = {};
  vi.stubEnv('EMAIL_MODE', 'gmail');
  vi.stubEnv('GOOGLE_OAUTH_CLIENT_ID', 'fake-id-0000');
  vi.stubEnv('GOOGLE_OAUTH_CLIENT_SECRET', 'fake-secret-0000');
  vi.stubEnv('GOOGLE_OAUTH_REFRESH_TOKEN', 'fake-refresh-0000');
  vi.stubEnv('REAL_EMAIL_HOSTS', ''); vi.stubEnv('GMAIL_ADDRESS', ''); vi.stubEnv('GEMINI_API_KEY', '');
  vi.stubGlobal('fetch', vi.fn(async (url: string, init: RequestInit = {}) => {
    const u = String(url);
    const json = (b: unknown, status = 200) => new Response(JSON.stringify(b), { status });
    if (u.startsWith('https://oauth2.googleapis.com/token')) return json({ access_token: 't', expires_in: 3600, scope: SCOPES });
    if (u.endsWith('/messages/send')) {
      const raw = Buffer.from(JSON.parse(String(init.body)).raw, 'base64url').toString('utf8');
      const body = Buffer.from(raw.split(/\r\n\r\n/)[1].replace(/\r\n/g, ''), 'base64').toString('utf8');
      sent.push({ to: (raw.match(/^To: (.+)$/m) ?? [])[1], subject: dec((raw.match(/^Subject: (.+)$/m) ?? [])[1]), body });
      return json({ id: 's' + sent.length });
    }
    if (u.includes('/messages?')) return json({ messages: Object.keys(inbox).map((id) => ({ id })) });
    const m = u.match(/\/messages\/([^?]+)\?/);
    if (m && inbox[m[1]]) return json(inbox[m[1]]);
    return json({}, 404);
  }));
});
afterEach(() => { vi.unstubAllGlobals(); vi.unstubAllEnvs(); });

let n = 0;
function reply(from: string, text: string, subject = 'Re: [REH-01] Please RSVP: Dress Rehearsal') {
  const id = 'm' + ++n;
  inbox[id] = { id, internalDate: String(Date.now()), payload: { mimeType: 'multipart/alternative', headers: [{ name: 'From', value: from }, { name: 'Subject', value: subject }, { name: 'Message-ID', value: `<${id}@x>` }], parts: [{ mimeType: 'text/plain', body: { data: b64(text) } }] } };
}
const addr = (i: number) => `guest${i}.rehearsal@gmail.com`;
const G = (i: number, vip = false) => ({ guest_id: `G00${i}`, name: `Guest ${i}`, email: addr(i), vip });
const rehEv = (o: Record<string, unknown> = {}) => ev({ event_id: 'REH-01', event_name: 'Dress Rehearsal', host_email: HOST, venue_capacity: 6, reminder_gap_minutes: 4, rsvp_window_minutes: 40, ...o });
const kindsFor = async (db: any, id: string, guest: string) => (await emails(db, id, `AND direction='out' AND guest_id='${guest}'`)).map((e: any) => e.kind);
const mailTo = (to: string) => sent.filter((s) => s.to === to);

describe('rehearsal: over-capacity with VIP priority and plus-ones', () => {
  it('seats VIPs first, then reply order; whole parties only; everyone hears the right outcome', async () => {
    const db = await mkDb();
    const id = await startRun(db, rehEv(), [G(1, true), G(2, true), G(3), G(4), G(5), G(6, true)], t0, deps);
    expect(sent).toHaveLength(6);
    reply(addr(3), 'Yes, bringing 1 guest');   await pollInbox(db, at(60), deps);   // ordinary, replies first: 2 seats
    reply(addr(4), 'Yes, bringing 3 guests');  await pollInbox(db, at(120), deps);  // 4 seats
    reply(addr(5), 'Yes I will be there');     await pollInbox(db, at(180), deps);  // 1 seat
    reply(addr(1), 'Yes, bringing 2 guests');  await pollInbox(db, at(240), deps);  // VIP, replies last: 3 seats
    reply(addr(2), 'Yes, count me in');        await pollInbox(db, at(300), deps);  // VIP: 1 seat
    // G006 is a VIP who never replies
    sent.length = 0;
    await tickRun(db, await runRow(db, id), at(41 * 60), deps);
    const fin = Object.fromEntries((await db.query(`SELECT guest_id, final_status, final_seats FROM guests WHERE run_id=$1`, [id])).map((r: any) => [r.guest_id, `${r.final_status}:${r.final_seats}`]));
    expect(fin).toMatchObject({ G001: 'ATTENDING:3', G002: 'ATTENDING:1', G003: 'ATTENDING:2', G004: 'WAITLISTED:0', G005: 'WAITLISTED:0', G006: 'NO_REPLY:0' });
    expect(mailTo(addr(1))[0].subject).toMatch(/confirmed/i);
    expect(mailTo(addr(1))[0].body).toMatch(/3 seats/);
    expect(mailTo(addr(3))[0].body).toMatch(/2 seats/);
    expect(mailTo(addr(4))[0].subject).toMatch(/waitlist/i);
    expect(mailTo(addr(4))[0].body).toMatch(/number 1 on the waitlist/);
    expect(mailTo(addr(5))[0].body).toMatch(/number 2 on the waitlist/);
    expect(mailTo(addr(6))).toHaveLength(0);                       // silent VIP: nothing to the guest
    const toHost = mailTo(HOST);
    expect(toHost.find((m) => /ESCALATION/.test(m.subject))?.body).toMatch(/Guest 6/); // VIP escalation goes to the host
    expect(toHost.find((m) => !/ESCALATION/.test(m.subject))?.body).toMatch(/6/);       // final headcount (6 of 6 seats)
    console.log('SCENARIO A final report to host:\n' + toHost.find((m) => !/ESCALATION/.test(m.subject))!.body);
  });
});

describe('rehearsal: declined guests get no reminders', () => {
  it('a decline or a yes stops reminders; a silent guest gets exactly two, spaced by the gap', async () => {
    const db = await mkDb();
    const id = await startRun(db, rehEv(), [G(1), G(2), G(3)], t0, deps);
    reply(addr(1), 'Sorry, I cannot make it'); reply(addr(2), 'Yes, I will be there');
    await pollInbox(db, at(60), deps);
    for (const min of [5, 9, 13, 17, 25, 33]) await tickRun(db, await runRow(db, id), at(min * 60), deps);
    expect(await kindsFor(db, id, 'G001')).toEqual(['invite', 'ack']);              // declined: invitation only
    expect(await kindsFor(db, id, 'G002')).toEqual(['invite', 'ack']);              // accepted: invitation only
    expect(await kindsFor(db, id, 'G003')).toEqual(['invite', 'reminder', 'reminder']); // silent: two reminders, no more
    expect(mailTo(addr(3)).filter((m) => /Reminder/.test(m.subject))).toHaveLength(2);
    expect(mailTo(addr(1)).map((m) => m.subject)).toEqual([expect.stringMatching(/Please RSVP/), expect.stringMatching(/Got your RSVP/)]); // a decline is acknowledged once, nothing more
  });
});

describe('rehearsal: unclear -> clarify -> not attending', () => {
  it('asks exactly once, and a guest still unclear at close hears that no seat was held', async () => {
    const db = await mkDb();
    const id = await startRun(db, rehEv(), [G(1), G(2)], t0, deps);
    reply(addr(1), 'Let me check my calendar and get back to you.');
    await pollInbox(db, at(60), deps);
    expect((await guestRow(db, id, 'G001')).status).toBe('unclear');
    expect(await kindsFor(db, id, 'G001')).toEqual(['invite', 'clarify']);
    expect(mailTo(addr(1)).some((m) => /Quick check/.test(m.subject))).toBe(true);
    reply(addr(1), 'Hmm, still not sure, will let you know.');
    await pollInbox(db, at(300), deps);
    expect((await guestRow(db, id, 'G001')).status).toBe('unclear_final');
    expect(await kindsFor(db, id, 'G001')).toEqual(['invite', 'clarify']);   // never a second clarification
    sent.length = 0;
    await tickRun(db, await runRow(db, id), at(41 * 60), deps);
    const m = mailTo(addr(1));
    expect(m).toHaveLength(1);
    expect(m[0].body).toMatch(/weren't able to confirm.*haven't held a seat/s);
    expect((await guestRow(db, id, 'G001')).final_status).toBe('DECLINED');
  });
});

describe('rehearsal: invalid Excel variants (no guest ever emailed; the host gets a clear message)', () => {
  const EVENT = [['event_id', 'event_name', 'venue_capacity', 'host_email', 'reminder_gap_minutes', 'rsvp_window_minutes'], ['REH-09', 'Dress Rehearsal', 6, HOST, 4, 40]];
  const GUESTS = [['guest_id', 'name', 'email', 'vip'], ['G001', 'Asha', addr(1), 'No'], ['G002', 'Bilal', addr(2), 'Yes']];
  const book = (sheets: Record<string, unknown[][]>) => {
    const wb = XLSX.utils.book_new();
    for (const [name, rows] of Object.entries(sheets)) XLSX.utils.book_append_sheet(wb, XLSX.utils.aoa_to_sheet(rows), name);
    return XLSX.write(wb, { type: 'buffer', bookType: 'xlsx' }) as Buffer;
  };
  const guestMail = () => sent.filter((s) => s.to !== HOST);

  async function upload(sheets: Record<string, unknown[][]>) {
    const db = await mkDb();
    const res = await handleUpload(db, book(sheets), 'x.xlsx', t0, deps);
    const runs = await db.query(`SELECT count(*)::int AS n FROM runs`);
    return { res, runs: Number(runs[0].n) };
  }

  it('missing Guests sheet', async () => {
    const { res, runs } = await upload({ Event: EVENT });
    expect(res.httpStatus).toBe(400);
    expect(res.body.errors).toContain('Missing sheet "Guests".');
    expect(res.body.host_notified).toBe(true);
    expect(guestMail()).toHaveLength(0); expect(runs).toBe(0);
    expect(sent.filter((s) => s.to === HOST)).toHaveLength(1);
    console.log('VARIANT missing sheet ->', JSON.stringify(res.body.errors), '| host mail:', sent[0].subject);
  });
  it('empty guest list', async () => {
    const { res, runs } = await upload({ Event: EVENT, Guests: [GUESTS[0]] });
    expect(res.httpStatus).toBe(400);
    expect(res.body.errors).toContain('Sheet "Guests" has no guests.');
    expect(guestMail()).toHaveLength(0); expect(runs).toBe(0);
    console.log('VARIANT empty guest list ->', JSON.stringify(res.body.errors));
  });
  it('a guest with no email rejects the whole file (nobody is emailed)', async () => {
    const { res, runs } = await upload({ Event: EVENT, Guests: [...GUESTS, ['G003', 'Chitra', '', 'No']] });
    expect(res.httpStatus).toBe(400);
    expect((res.body.errors as string[]).join(' ')).toMatch(/row 4 \(G003\): no email address/);
    expect(guestMail()).toHaveLength(0); expect(runs).toBe(0);
    expect(sent[0].body).toMatch(/No emails were sent to any guest/);
    console.log('VARIANT guest without email ->', JSON.stringify(res.body.errors));
  });
  it('no host email: no guest mail, and nobody can be notified (the page shows the error)', async () => {
    const ev2 = [EVENT[0], ['REH-09', 'Dress Rehearsal', 6, '', 4, 40]];
    const { res, runs } = await upload({ Event: ev2, Guests: GUESTS });
    expect(res.httpStatus).toBe(400);
    expect((res.body.errors as string[]).join(' ')).toMatch(/no host_email, so there is nobody to report to/);
    expect(res.body.host_notified).toBe(false);
    expect(sent).toHaveLength(0); expect(runs).toBe(0);
    console.log('VARIANT no host email ->', JSON.stringify(res.body.errors));
  });
});
