import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';
import { startRun, tickRun, tickAll, getRunView, handleUpload } from '../lib/engine';
import { classifyRules } from '../lib/classify';
import { deliverEmail } from '../lib/email';
import { isLiveHost, isLiveRun, recipientBlocked } from '../lib/live';
import { buildRaw, parseMessage, scopesOk } from '../lib/gmail';
import { pollInbox, freshText } from '../lib/inbox';
import { mkDb, t0, at, ev, emails, guestRow, runRow } from './helpers';

// All credentials below are fakes built at runtime. No test ever reaches Google: fetch is replaced by a fake Gmail.
const FAKE = (n: string) => ['fake', n, '0000'].join('-');
const HOST = 'rahulmp458@gmail.com';
const SCOPES = 'https://www.googleapis.com/auth/gmail.send https://www.googleapis.com/auth/gmail.readonly';
const b64 = (s: string) => Buffer.from(s).toString('base64url');

interface Fake { sent: { raw: string; auth: string }[]; inbox: Record<string, any>; calls: string[]; scope: string; sentIndex: string[]; failSend: number }
let g: Fake;
function installFakeGoogle() {
  g = { sent: [], inbox: {}, calls: [], scope: SCOPES, sentIndex: [], failSend: 0 };
  vi.stubGlobal('fetch', vi.fn(async (url: string, init: RequestInit = {}) => {
    const u = String(url);
    g.calls.push(`${init.method ?? 'GET'} ${u.replace(/\?.*$/, '')}`);
    const json = (b: unknown, status = 200) => new Response(JSON.stringify(b), { status, headers: { 'content-type': 'application/json' } });
    if (u.startsWith('https://oauth2.googleapis.com/token')) return json({ access_token: 'tok-1', expires_in: 3600, scope: g.scope, token_type: 'Bearer' });
    const auth = String((init.headers as Record<string, string>)?.authorization ?? '');
    if (u.endsWith('/gmail/v1/users/me/messages/send')) {
      if (g.failSend > 0) { g.failSend--; return json({ error: { message: 'backend error' } }, 500); }
      const raw = Buffer.from(JSON.parse(String(init.body)).raw, 'base64url').toString('utf8');
      g.sent.push({ raw, auth });
      return json({ id: 'sent-' + g.sent.length, threadId: 't' });
    }
    if (u.includes('/gmail/v1/users/me/messages?')) {
      const q = decodeURIComponent(new URL(u).searchParams.get('q') ?? '');
      if (q.includes('in:sent')) {
        const hit = g.sentIndex.some((k) => q.includes(k));
        return json(hit ? { messages: [{ id: 'old' }] } : {});
      }
      return json({ messages: Object.keys(g.inbox).map((id) => ({ id })) });
    }
    const m = u.match(/\/gmail\/v1\/users\/me\/messages\/([^?]+)\?/);
    if (m && g.inbox[m[1]]) return json(g.inbox[m[1]]);
    return json({ error: 'unexpected ' + u }, 404);
  }));
}
function put(id: string, from: string, subject: string, text: string, extra: Record<string, string> = {}) {
  g.inbox[id] = {
    id, threadId: 'th-' + id, internalDate: String(Date.now()),
    payload: {
      mimeType: 'multipart/alternative',
      headers: [{ name: 'From', value: from }, { name: 'To', value: HOST }, { name: 'Subject', value: subject }, { name: 'Message-ID', value: `<${id}@mail.example>` }, ...Object.entries(extra).map(([name, value]) => ({ name, value }))],
      parts: [{ mimeType: 'text/plain', body: { data: b64(text) } }, { mimeType: 'text/html', body: { data: b64('<p>' + text + '</p>') } }],
    },
  };
}
const sentTo = () => g.sent.map((s) => (s.raw.match(/^To: (.+)$/m) ?? [])[1]);
const sentSubjects = () => g.sent.map((s) => decodeSubject((s.raw.match(/^Subject: (.+)$/m) ?? [])[1]));
const decodeSubject = (s: string) => (s?.startsWith('=?UTF-8?B?') ? Buffer.from(s.slice(10, -2), 'base64').toString('utf8') : s);

beforeEach(() => {
  vi.stubEnv('EMAIL_MODE', 'gmail');
  vi.stubEnv('GOOGLE_OAUTH_CLIENT_ID', FAKE('client-id'));
  vi.stubEnv('GOOGLE_OAUTH_CLIENT_SECRET', FAKE('client-secret'));
  vi.stubEnv('GOOGLE_OAUTH_REFRESH_TOKEN', FAKE('refresh'));
  vi.stubEnv('REAL_EMAIL_HOSTS', '');
  vi.stubEnv('GMAIL_ADDRESS', '');
  vi.stubEnv('GEMINI_API_KEY', '');
  installFakeGoogle();
});
afterEach(() => { vi.unstubAllGlobals(); vi.unstubAllEnvs(); });

const liveDeps = { deliver: deliverEmail, classify: async (t: string) => classifyRules(t) };
const guestsLive = [
  { guest_id: 'G001', name: 'Asha Rao', email: 'asha.guest@gmail.com', vip: false },
  { guest_id: 'G002', name: 'Bilal Khan', email: 'bilal.guest@gmail.com', vip: false },
  { guest_id: 'G003', name: 'Chitra Nair', email: 'chitra.guest@gmail.com', vip: false },
  { guest_id: 'G004', name: 'Dev Mehta', email: 'dev.guest@gmail.com', vip: false },
];
const liveEv = (o: Record<string, unknown> = {}) => ev({ event_id: 'LIVE-01', event_name: 'Rooftop Supper', venue_capacity: 3, host_email: HOST, rsvp_window_minutes: 10, reminder_gap_minutes: 4, ...o });

describe('the real-email guard', () => {
  it('in the closed policy only an approved host in gmail mode is live; log mode and other hosts never are', () => {
    vi.stubEnv('REAL_EMAIL_POLICY', 'allowlist');
    expect(isLiveHost(HOST)).toBe(true);
    expect(isLiveHost('RahulMP458@Gmail.com')).toBe(true);
    expect(isLiveHost('host@example.com')).toBe(false);
    expect(isLiveHost('someone.else@gmail.com')).toBe(false);
    vi.stubEnv('EMAIL_MODE', 'log');
    expect(isLiveHost(HOST)).toBe(false);
    expect(isLiveRun({ host_email: HOST })).toBe(false);
  });
  it('the approved-host list can be set by env, and synthetic recipients are always blocked', () => {
    vi.stubEnv('REAL_EMAIL_POLICY', 'allowlist');
    vi.stubEnv('REAL_EMAIL_HOSTS', 'a@x.org, b@y.org');
    expect(isLiveHost('b@y.org')).toBe(true);
    expect(isLiveHost(HOST)).toBe(false);
    for (const t of ['a@example.com', 'a@mail.example.org', 'a@x.test', 'a@foo.invalid', 'a@localhost', 'a@example.net']) expect(recipientBlocked(t)).toBe(true);
    expect(recipientBlocked('real.person@gmail.com')).toBe(false);
  });
});

describe('Gmail message building and parsing', () => {
  it('builds a plain-text message from the host address with an encoded subject and a retry reference', () => {
    const raw = buildRaw({ from: HOST, fromName: 'Basil & Brass Events', to: 'asha.guest@gmail.com', subject: '[LIVE-01] You are confirmed – café', body: 'Hello', ref: 'BB-77' });
    expect(raw).toMatch(/^From: "Basil & Brass Events" <rahulmp458@gmail.com>$/m);
    expect(raw).toMatch(/^To: asha.guest@gmail.com$/m);
    expect(raw).toMatch(/^Subject: =\?UTF-8\?B\?/m);
    expect(raw).toMatch(/Content-Type: text\/plain; charset=UTF-8/);
    const body = Buffer.from(raw.split(/\r\n\r\n/)[1].replace(/\r\n/g, ''), 'base64').toString('utf8');
    expect(body).toContain('Hello');
    expect(body).toContain('BB-77');
  });
  it('refuses header injection in recipient or subject', () => {
    expect(() => buildRaw({ from: HOST, to: 'a@gmail.com\r\nBcc: x@y.z', subject: 's', body: 'b', ref: 'r' })).toThrow();
    expect(buildRaw({ from: HOST, to: 'a@gmail.com', subject: 'x\r\nBcc: x@y.z', body: 'b', ref: 'r' })).not.toMatch(/^Bcc:/m);
  });
  it('extracts sender, subject and the plain text from a multipart message, and flags automatic mail', () => {
    put('m1', 'Asha Rao <asha.guest@gmail.com>', 'Re: [LIVE-01] Please RSVP', 'Yes, count me in +1', { 'Auto-Submitted': 'auto-replied' });
    const m = parseMessage(g.inbox.m1);
    expect(m).toMatchObject({ id: 'm1', from: 'asha.guest@gmail.com', subject: 'Re: [LIVE-01] Please RSVP', text: 'Yes, count me in +1', auto: true });
  });
  it('drops quoted history from a reply', () => {
    expect(freshText('Yes +1\n\nOn Tue, 1 Dec 2026 at 10:00, Basil & Brass <x@gmail.com> wrote:\n> Please RSVP')).toBe('Yes +1');
    expect(freshText('No, sorry\n\n-----Original Message-----\nFrom: x')).toBe('No, sorry');
  });
  it('knows whether the granted scopes can read and send', () => {
    expect(scopesOk(SCOPES)).toEqual({ send: true, read: true });
    expect(scopesOk('https://www.googleapis.com/auth/gmail.send')).toEqual({ send: true, read: false });
    expect(scopesOk('https://www.googleapis.com/auth/gmail.modify')).toEqual({ send: true, read: true });
    expect(scopesOk('https://mail.google.com/')).toEqual({ send: true, read: true });
  });
});

describe('outbound: delivery routing', () => {
  it('sends a live-host email through Gmail as the host, and never leaks credentials into the result', async () => {
    const r = await deliverEmail({ id: 5, to: 'asha.guest@gmail.com', subject: 'Hi', body: 'Hello', host: HOST, attempts: 1 });
    expect(r).toEqual({ status: 'sent', error: null });
    expect(g.sent).toHaveLength(1);
    expect(g.sent[0].auth).toBe('Bearer tok-1');
    expect(g.sent[0].raw).toMatch(/^From: .*<rahulmp458@gmail.com>$/m);
  });
  it('simulates (logs) email for a non-approved host even in gmail mode: zero network calls', async () => {
    const r = await deliverEmail({ id: 6, to: 'asha.guest@gmail.com', subject: 'Hi', body: 'Hello', host: 'host@example.com', attempts: 1 });
    expect(r).toEqual({ status: 'logged', error: null });
    expect(g.calls).toHaveLength(0);
  });
  it('simulates email to a synthetic recipient even for the live host', async () => {
    const r = await deliverEmail({ id: 7, to: 'guest@example.com', subject: 'Hi', body: 'Hello', host: HOST, attempts: 1 });
    expect(r.status).toBe('logged');
    expect(g.calls).toHaveLength(0);
  });
  it('log mode never touches the network, whoever the host is', async () => {
    vi.stubEnv('EMAIL_MODE', 'log');
    const r = await deliverEmail({ id: 8, to: 'asha.guest@gmail.com', subject: 'Hi', body: 'Hello', host: HOST, attempts: 1 });
    expect(r.status).toBe('logged');
    expect(g.calls).toHaveLength(0);
  });
  it('reports a Gmail failure as failed (so the outbox retries) with a sanitized error', async () => {
    g.failSend = 1;
    const r = await deliverEmail({ id: 9, to: 'asha.guest@gmail.com', subject: 'Hi', body: 'Hello', host: HOST, attempts: 1 });
    expect(r.status).toBe('failed');
    expect(r.error).toMatch(/500/);
  });
  it('on a retry it first checks whether the email already went out, so a crash cannot double-send', async () => {
    g.sentIndex = ['BB-10'];
    const r = await deliverEmail({ id: 10, to: 'asha.guest@gmail.com', subject: 'Hi', body: 'Hello', host: HOST, attempts: 2 });
    expect(r.status).toBe('sent');
    expect(g.sent).toHaveLength(0);
  });
  it('fails loudly, not silently simulated, when Gmail is not configured', async () => {
    vi.stubEnv('GOOGLE_OAUTH_REFRESH_TOKEN', '');
    const r = await deliverEmail({ id: 11, to: 'asha.guest@gmail.com', subject: 'Hi', body: 'Hello', host: HOST, attempts: 1 });
    expect(r.status).toBe('failed');
    expect(r.error).toMatch(/not configured|GOOGLE_OAUTH/i);
  });
});

describe('real-email journey (against a fake Gmail)', () => {
  async function liveRun() {
    const db = await mkDb();
    const id = await startRun(db, liveEv(), guestsLive, t0, liveDeps);
    return { db, id };
  }

  it('invitations go out from the host address, one per guest, tagged with the event id', async () => {
    await liveRun();
    expect(g.sent).toHaveLength(4);
    expect(sentTo().sort()).toEqual(guestsLive.map((x) => x.email).sort());
    expect(sentSubjects().every((s) => s.startsWith('[LIVE-01] Please RSVP'))).toBe(true);
    expect(g.sent.every((s) => /^From: .*<rahulmp458@gmail.com>$/m.test(s.raw))).toBe(true);
  });

  it('guest emails arrive, are matched by event tag and sender, classified, and counted', async () => {
    const { db, id } = await liveRun();
    put('a1', 'Asha Rao <asha.guest@gmail.com>', 'Re: [LIVE-01] Please RSVP: Rooftop Supper', 'Yes I will be there, bringing 1 guest.\n\nOn Tue wrote:\n> old');
    put('b1', 'bilal.guest@gmail.com', 'RE: [LIVE-01] Please RSVP: Rooftop Supper', 'Yes, I am coming, bringing 1 guest');
    put('c1', 'chitra.guest@gmail.com', 'Re: [live-01] Please RSVP', 'Sorry, cannot make it');
    const res = await pollInbox(db, at(60), liveDeps);
    expect(res).toMatchObject({ polled: true, accepted: 3 });
    expect((await guestRow(db, id, 'G001'))).toMatchObject({ status: 'coming', plus_ones: 1 });
    expect((await guestRow(db, id, 'G002'))).toMatchObject({ status: 'coming', plus_ones: 1 });
    expect((await guestRow(db, id, 'G003')).status).toBe('declined');
    expect((await guestRow(db, id, 'G004')).status).toBe('pending');
    const ins = await emails(db, id, `AND direction='in'`);
    expect(ins).toHaveLength(3);
    expect(ins[0].body).toBe('Yes I will be there, bringing 1 guest.');
  });

  it('a message is processed once: polling again, or a second worker, never double counts', async () => {
    const { db, id } = await liveRun();
    put('a1', 'asha.guest@gmail.com', 'Re: [LIVE-01] Please RSVP', 'Yes');
    await pollInbox(db, at(60), liveDeps);
    const again = await pollInbox(db, at(200), liveDeps);
    expect(again.accepted).toBe(0);
    expect(await emails(db, id, `AND direction='in'`)).toHaveLength(1);
  });

  it('polls are rate limited', async () => {
    const { db } = await liveRun();
    await pollInbox(db, at(60), liveDeps);
    const calls = g.calls.length;
    const second = await pollInbox(db, at(65), liveDeps);
    expect(second.polled).toBe(false);
    expect(g.calls.length).toBe(calls);
  });

  it('ignores our own mail, automatic replies, strangers, and replies to simulated events', async () => {
    const { db, id } = await liveRun();
    const sim = await startRun(db, ev({ event_id: 'SIM-01', host_email: 'host@example.com' }), [{ guest_id: 'G001', name: 'S', email: 'sim.guest@gmail.com', vip: false }], t0, liveDeps);
    put('s1', HOST, 'Re: [LIVE-01] note to self', 'Yes');
    put('s2', 'asha.guest@gmail.com', 'Automatic reply: [LIVE-01]', 'I am away', { 'Auto-Submitted': 'auto-replied' });
    put('s3', 'stranger@gmail.com', 'Re: [LIVE-01] Please RSVP', 'Yes please');
    put('s4', 'sim.guest@gmail.com', 'Re: [SIM-01] Please RSVP', 'Yes');
    put('s5', 'asha.guest@gmail.com', 'Lunch next week?', 'Yes, happy to come after all');
    const res = await pollInbox(db, at(60), liveDeps);
    expect(res.accepted).toBe(1); // only s5, found by sender among open live events
    expect(await emails(db, sim, `AND direction='in'`)).toHaveLength(0);
    expect((await guestRow(db, id, 'G001')).status).toBe('coming');
    const seen = await db.query(`SELECT message_id, status FROM inbox_seen ORDER BY message_id`);
    expect(Object.fromEntries(seen.map((r) => [r.message_id, r.status]))).toMatchObject({ s1: 'ignored', s2: 'ignored', s3: 'unmatched', s4: 'ignored', s5: 'accepted' });
  });

  it('a genuine reply from an agent mail platform (Auto-Submitted: auto-generated) is accepted, but out-of-office replies are not', async () => {
    const { db, id } = await liveRun();
    put('ag1', 'asha.guest@gmail.com', '[LIVE-01] Please RSVP: Rooftop Supper', 'Yes, bringing 1 guest', { 'Auto-Submitted': 'auto-generated', 'X-Auto-Response-Suppress': 'All' });
    put('ag2', 'bilal.guest@gmail.com', 'Out of office: [LIVE-01] Please RSVP', 'I am away until Monday');
    put('ag3', 'chitra.guest@gmail.com', 'Re: [LIVE-01] Please RSVP', 'I am away', { 'Auto-Submitted': 'auto-replied' });
    const res = await pollInbox(db, at(60), liveDeps);
    expect(res.accepted).toBe(1);
    expect((await guestRow(db, id, 'G001'))).toMatchObject({ status: 'coming', plus_ones: 1 });
    expect((await guestRow(db, id, 'G002')).status).toBe('pending');
    expect((await guestRow(db, id, 'G003')).status).toBe('pending');
  });

  it('replies wrongly skipped as automatic by the earlier rule are picked up again', async () => {
    const { db, id } = await liveRun();
    put('old1', 'asha.guest@gmail.com', '[LIVE-01] Please RSVP', 'Yes, bringing 1 guest', { 'Auto-Submitted': 'auto-generated' });
    await db.query(`INSERT INTO inbox_seen (message_id, status, detail) VALUES ('old1','ignored','automatic reply')`);
    const { ensureSchema } = await import('../lib/db');
    // a fresh process start re-runs the schema/migration step
    const fresh = { query: db.query.bind(db) };
    await ensureSchema(fresh as any);
    const res = await pollInbox(fresh as any, at(60), liveDeps);
    expect(res.accepted).toBe(1);
    expect((await guestRow(db, id, 'G001')).status).toBe('coming');
  });

  it('shows a problem instead of silently failing when the inbox cannot be read', async () => {
    const { db, id } = await liveRun();
    (globalThis.fetch as any).mockImplementation(async () => new Response('{"error":"nope"}', { status: 403 }));
    const res = await pollInbox(db, at(60), liveDeps);
    expect(res.error).toMatch(/403/);
    const v = await getRunView(db, id, at(61), liveDeps, { budgetMs: 2000 });
    expect(v!.live).toBe(true);
    expect(v!.attention.inbox_problem).toMatch(/403/);
  });

  it('after the window closes every guest gets the right outcome email, and the host gets the report', async () => {
    const { db, id } = await liveRun();
    put('a1', 'asha.guest@gmail.com', 'Re: [LIVE-01] Please RSVP', 'Yes, plus 1 please. I am vegan.');   // 2 seats
    put('b1', 'bilal.guest@gmail.com', 'Re: [LIVE-01] Please RSVP', 'Yes, bringing 1 guest');                     // needs 2, only 1 left -> waitlisted
    put('c1', 'chitra.guest@gmail.com', 'Re: [LIVE-01] Please RSVP', 'Sorry, cannot make it');             // declined
    await pollInbox(db, at(60), liveDeps);
    g.sent.length = 0;
    const run = await runRow(db, id);
    await tickRun(db, run, at(11 * 60), liveDeps);
    const bodyOf = (raw: string) => Buffer.from(raw.split(/\r\n\r\n/)[1].replace(/\r\n/g, ''), 'base64').toString('utf8');
    const by = Object.fromEntries(g.sent.map((s, i) => [sentTo()[i], sentSubjects()[i] + '\n' + bodyOf(s.raw)]));
    expect(by['asha.guest@gmail.com']).toMatch(/confirmed/i);
    expect(by['asha.guest@gmail.com']).toMatch(/2 seats/);
    expect(by['bilal.guest@gmail.com']).toMatch(/waitlist/i);
    expect(by['chitra.guest@gmail.com']).toBeUndefined();     // declined: never emailed again, not even a notice at close
    expect(by['dev.guest@gmail.com']).toBeUndefined();        // never replied: no guest email, host report only
    expect(by[HOST]).toMatch(/headcount|attending/i);
    expect(g.sent.every((s) => /^From: .*<rahulmp458@gmail.com>$/m.test(s.raw))).toBe(true);
    const kinds = (await emails(db, id, `AND direction='out'`)).map((e) => e.kind);
    expect(kinds).toEqual(expect.arrayContaining(['confirmed', 'waitlist', 'final']));
    expect(kinds).not.toContain('not_attending');
    // exactly once: ticking again sends nothing more
    g.sent.length = 0;
    await tickRun(db, await runRow(db, id), at(12 * 60), liveDeps);
    await tickAll(db, at(13 * 60), liveDeps, { budgetMs: 3000 });
    expect(g.sent).toHaveLength(0);
  });

  it('tickAll picks up inbox replies on the existing tick path', async () => {
    const { db, id } = await liveRun();
    put('a1', 'asha.guest@gmail.com', 'Re: [LIVE-01] Please RSVP', 'Yes');
    await tickAll(db, at(60), liveDeps, { budgetMs: 5000 });
    expect((await guestRow(db, id, 'G001')).status).toBe('coming');
  });

  it('a simulated event in gmail mode sends nothing and gets none of the extra guest emails', async () => {
    const db = await mkDb();
    const id = await startRun(db, ev({ host_email: 'host@example.com', rsvp_window_minutes: 10 }), guestsLive, t0, liveDeps);
    await tickRun(db, await runRow(db, id), at(11 * 60), liveDeps);
    expect(g.calls.filter((c) => c.includes('/messages/send'))).toHaveLength(0);
    const kinds = new Set((await emails(db, id, `AND direction='out'`)).map((e) => e.kind));
    expect(kinds.has('confirmed')).toBe(false);
    expect(kinds.has('not_attending')).toBe(false);
    const v = await getRunView(db, id, at(700), liveDeps, { budgetMs: 2000 });
    expect(v!.live).toBe(false);
  });

  it('upload reports whether the event is live', async () => {
    const db = await mkDb();
    const XLSX = await import('xlsx');
    const wb = XLSX.utils.book_new();
    XLSX.utils.book_append_sheet(wb, XLSX.utils.json_to_sheet([{ event_id: 'LIVE-09', event_name: 'Supper', venue_capacity: 4, host_email: HOST, reminder_gap_minutes: 3, rsvp_window_minutes: 10 }]), 'Event');
    XLSX.utils.book_append_sheet(wb, XLSX.utils.json_to_sheet([{ guest_id: 'G001', name: 'Asha', email: 'asha.guest@gmail.com', vip: 'no' }]), 'Guests');
    const buf = XLSX.write(wb, { type: 'buffer', bookType: 'xlsx' }) as Buffer;
    const res = await handleUpload(db, buf, 'x.xlsx', t0, liveDeps);
    expect(res.httpStatus).toBe(200);
    expect(res.body.live).toBe(true);
    expect(g.sent).toHaveLength(1);
  });
});
