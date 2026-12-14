import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';
import { startRun, tickRun } from '../lib/engine';
import { classifyRules } from '../lib/classify';
import { pollInbox } from '../lib/inbox';
import { mkDb, t0, at, ev, guest, emails, guestRow, runRow } from './helpers';

const HOST = 'rahulmp458@gmail.com';
const SCOPES = 'https://www.googleapis.com/auth/gmail.send https://www.googleapis.com/auth/gmail.readonly';
const b64 = (s: string) => Buffer.from(s).toString('base64url');
const deps = { deliver: async () => ({ status: 'logged' as const, error: null }), classify: async (t: string) => classifyRules(t) };
let inbox: Record<string, any> = {};
let listPages: string[][] | null = null;

beforeEach(() => {
  inbox = {}; listPages = null;
  vi.stubEnv('EMAIL_MODE', 'gmail'); vi.stubEnv('REAL_EMAIL_HOSTS', ''); vi.stubEnv('GMAIL_ADDRESS', '');
  vi.stubEnv('GOOGLE_OAUTH_CLIENT_ID', 'fake-id-0000'); vi.stubEnv('GOOGLE_OAUTH_CLIENT_SECRET', 'fake-secret-0000'); vi.stubEnv('GOOGLE_OAUTH_REFRESH_TOKEN', 'fake-refresh-0000');
  vi.stubGlobal('fetch', vi.fn(async (url: string) => {
    const u = String(url); const json = (b: unknown, status = 200) => new Response(JSON.stringify(b), { status });
    if (u.startsWith('https://oauth2.googleapis.com/token')) return json({ access_token: 't', expires_in: 3600, scope: SCOPES });
    if (u.includes('/messages?')) {
      const tok = new URL(u).searchParams.get('pageToken');
      const pages = listPages ?? [Object.keys(inbox)];
      const i = tok ? Number(tok) : 0;
      return json({ messages: pages[i].map((id) => ({ id })), ...(i + 1 < pages.length ? { nextPageToken: String(i + 1) } : {}) });
    }
    const m = u.match(/\/messages\/([^?]+)\?/);
    if (m && inbox[m[1]]) return json(inbox[m[1]]);
    return json({}, 404);
  }));
});
afterEach(() => { vi.unstubAllGlobals(); vi.unstubAllEnvs(); });

let n = 0;
function put(from: string, subject: string, text: string, when = Date.now()) {
  const id = 'x' + ++n;
  inbox[id] = { id, internalDate: String(when), payload: { mimeType: 'text/plain', headers: [{ name: 'From', value: from }, { name: 'Subject', value: subject }, { name: 'Message-ID', value: `<${id}@x>` }], body: { data: b64(text) } } };
  return id;
}
const live = (o: Record<string, unknown> = {}) => ev({ event_id: 'EV-L1', host_email: HOST, venue_capacity: 500, rsvp_window_minutes: 60, ...o });
const addr = (i: number) => `big${i}@example.com`;
const guests = (k: number) => Array.from({ length: k }, (_, i) => ({ ...guest(1), guest_id: `G${String(i + 1).padStart(3, '0')}`, email: addr(i + 1) }));

describe('live inbox under load and at the edges', () => {
  it('a burst of 90 replies across several mailbox pages is all picked up, at most 40 per poll, none twice', async () => {
    const db = await mkDb();
    const id = await startRun(db, live(), guests(90), t0, deps);
    const ids: string[] = [];
    for (let i = 1; i <= 90; i++) ids.push(put(addr(i), 'Re: [EV-L1] Please RSVP', 'Yes'));
    listPages = [ids.slice(0, 40), ids.slice(40, 80), ids.slice(80)];
    const r1 = await pollInbox(db, at(100), deps); expect(r1.accepted).toBe(40);
    const r2 = await pollInbox(db, at(130), deps); expect(r2.accepted).toBe(40);
    const r3 = await pollInbox(db, at(160), deps); expect(r3.accepted).toBe(10);
    const r4 = await pollInbox(db, at(190), deps); expect(r4.accepted).toBe(0);
    expect((await db.query(`SELECT count(*)::int AS n FROM guests WHERE run_id=$1 AND status='coming'`, [id]))[0].n).toBe(90);
  }, 30_000); // 90 replies through an in-memory database: about 1.5 s alone, slower when the whole suite runs in parallel

  it('a reply that arrived before the window closed still counts when the mailbox is read just after', async () => {
    const db = await mkDb();
    const id = await startRun(db, live({ rsvp_window_minutes: 10 }), guests(1), t0, deps);
    put(addr(1), 'Re: [EV-L1] Please RSVP', 'Yes, with my wife', t0.getTime() + 9 * 60_000);
    const r = await pollInbox(db, at(10 * 60 + 5), deps); // read 5 s after the close time, run not yet closed
    expect(r.accepted).toBe(1);
    expect((await guestRow(db, id, 'G001')).status).toBe('coming');
  });

  it('the close itself reads the mailbox one last time, ignoring the usual 20 s gap', async () => {
    const db = await mkDb();
    const id = await startRun(db, live({ rsvp_window_minutes: 10 }), guests(1), t0, deps);
    await pollInbox(db, at(10 * 60 - 5), deps); // a poll just before the end: the gap would normally block another
    put(addr(1), 'Re: [EV-L1] Please RSVP', 'Yes', t0.getTime() + 9.9 * 60_000);
    await tickRun(db, await runRow(db, id), at(10 * 60 + 1), deps);
    expect((await runRow(db, id)).status).toBe('closed');
    expect((await guestRow(db, id, 'G001')).final_status).toBe('ATTENDING');
  });

  it('an empty reply that quotes the invitation is asked about, not read as a yes from the quoted text', async () => {
    const db = await mkDb();
    const id = await startRun(db, live(), guests(1), t0, deps);
    put(addr(1), 'Re: [EV-L1] Please RSVP', '\n\nOn Mon, 1 Dec 2026 at 12:00, Basil & Brass Events <rahulmp458@gmail.com> wrote:\n> We would love to have you. Please reply yes if you are coming.\n');
    await pollInbox(db, at(100), deps);
    expect((await guestRow(db, id, 'G001')).status).toBe('unclear');
    expect(await emails(db, id, `AND kind='clarify'`)).toHaveLength(1);
  });

  it('an untagged reply from a guest invited to two open events is not guessed; a tagged one goes to the right event', async () => {
    const db = await mkDb();
    const a = await startRun(db, live({ event_id: 'EV-A' }), guests(1), t0, deps);
    const b = await startRun(db, live({ event_id: 'EV-B' }), guests(1), t0, deps);
    put(addr(1), 'yes!', 'Yes');
    const r = await pollInbox(db, at(100), deps); expect(r.unmatched).toBe(1);
    expect((await guestRow(db, a, 'G001')).status).toBe('pending'); expect((await guestRow(db, b, 'G001')).status).toBe('pending');
    put(addr(1), 'Re: [EV-B] Please RSVP', 'Yes');
    await pollInbox(db, at(130), deps);
    expect((await guestRow(db, a, 'G001')).status).toBe('pending'); expect((await guestRow(db, b, 'G001')).status).toBe('coming');
  });
});
