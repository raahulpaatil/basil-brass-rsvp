// Local stand-in for the deployed app, used ONLY to test the golden harness itself (npm run golden:selftest).
// It runs the real engine on an in-memory Postgres (PGlite) with a fake classifier, over the same HTTP routes.
// MOCK_BREAK=<mode> deliberately corrupts responses so the harness can be shown to FAIL when the app is wrong.
//   modes: vip | format | extra-reminder | optout-mail | accept-invalid | late-accepted | gemini-down
import http from 'node:http';
import { PGlite } from '@electric-sql/pglite';
import type { Db } from '../lib/db';
import { handleUpload, handleReply, getRunView, tickAll, type Deps } from '../lib/engine';
import { classifyRules, type Classification } from '../lib/classify';

const BREAK = process.env.MOCK_BREAK || '';
const PORT = Number(process.env.PORT || 4010);
const pg = new PGlite();
const db: Db = { query: async (t, p = []) => (await pg.query(t, p)).rows as any[] };

const GEMINI: [RegExp, Classification][] = [
  [/missus and I are in/, { intent: 'coming', plus_ones: 1, dietary: ['vegan'], source: 'gemini', model: 'mock' }],
  [/work trip came up/, { intent: 'declined', plus_ones: 0, dietary: [], source: 'gemini', model: 'mock' }],
  [/Let me check with my partner/, { intent: 'unclear', plus_ones: 0, dietary: [], source: 'gemini', model: 'mock' }],
  [/Party of three/, { intent: 'coming', plus_ones: 2, dietary: ['gluten-free'], source: 'gemini', model: 'mock' }],
  [/wedding that day/, { intent: 'declined', plus_ones: 0, dietary: [], source: 'gemini', model: 'mock' }],
  [/plus my husband and our two kids/, { intent: 'coming', plus_ones: 3, dietary: ['vegetarian', 'nut allergy'], source: 'gemini', model: 'mock' }],
];
const deps: Deps = {
  deliver: async () => ({ status: 'logged', error: null }),
  classify: async (text) => {
    if (BREAK === 'gemini-down') { const r = classifyRules(text); return r.intent === 'opt_out' ? r : { ...r, note: 'mock: gemini 429' }; }
    const g = GEMINI.find(([re]) => re.test(text));
    return g ? g[1] : classifyRules(text);
  },
};

function tamper(v: any) {
  if (!v?.emails) return v;
  const fin = v.emails.find((e: any) => e.kind === 'final');
  if (BREAK === 'vip' && fin) fin.body = fin.body.replace('G004 | ATTENDING | 2', 'G004 | WAITLISTED | 0').replace('G002 | WAITLISTED | 0', 'G002 | ATTENDING | 3');
  if (BREAK === 'format' && fin) fin.body = fin.body.replace('Total headcount:', 'Total:');
  if (BREAK === 'extra-reminder') { const r = v.emails.find((e: any) => e.kind === 'reminder'); if (r) v.emails.push({ ...r, id: Number(r.id) + 100000 }, { ...r, id: Number(r.id) + 100001 }); }
  if (BREAK === 'optout-mail') { const o = v.emails.find((e: any) => e.direction === 'in' && /unsubscribe/i.test(e.body)); if (o) v.emails.push({ id: Number(o.id) + 100000, direction: 'out', kind: 'reminder', to_addr: 'g1@example.com', status: 'logged', subject: 'x', body: 'x' }); }
  return v;
}

async function readBody(req: http.IncomingMessage) { const c: Buffer[] = []; for await (const x of req) c.push(x as Buffer); return Buffer.concat(c); }

http.createServer(async (req, res) => {
  const url = new URL(req.url || '/', 'http://x');
  const send = (status: number, body: unknown) => { res.writeHead(status, { 'content-type': 'application/json' }); res.end(JSON.stringify(body)); };
  try {
    if (url.pathname === '/api/version') return send(200, { app: 'local-mock', commit: 'local', email_mode: 'log', llm: 'mock' });
    if (url.pathname === '/api/tick') { await tickAll(db, new Date(), deps); return send(200, { ok: true }); }
    if (url.pathname === '/api/upload' && req.method === 'POST') {
      const raw = await readBody(req);
      const wr = new Request('http://x/', { method: 'POST', headers: { 'content-type': String(req.headers['content-type']) }, body: raw });
      const form = await wr.formData();
      let file: File | null = null;
      for (const v of form.values()) if (typeof v !== 'string') { file = v as File; break; }
      const out = await handleUpload(db, Buffer.from(await file!.arrayBuffer()), file!.name, new Date(), deps);
      if (BREAK === 'accept-invalid' && out.httpStatus === 400) return send(200, { ok: true, run_id: 'run_fake', guests: 1, closes_at: new Date().toISOString() });
      return send(out.httpStatus, out.body);
    }
    if (url.pathname === '/api/replies' && req.method === 'POST') {
      const j = JSON.parse((await readBody(req)).toString());
      const r: any = await handleReply(db, { runId: j.run_id, eventId: j.event_id, guestId: j.guest_id, from: j.from, body: j.body }, new Date(), deps);
      if (BREAK === 'late-accepted' && r.accepted === false) return send(200, { ...r, accepted: true });
      return send(r.ok ? 200 : r.code ?? 400, r);
    }
    const m = url.pathname.match(/^\/api\/runs\/([^/]+)$/);
    if (m) { const v = await getRunView(db, m[1], new Date(), deps); return v ? send(200, { ok: true, ...tamper(v) }) : send(404, { ok: false }); }
    send(404, { ok: false });
  } catch (e) { console.error(e); send(500, { ok: false, error: String(e) }); }
}).listen(PORT, () => console.log(`local mock api on :${PORT} break="${BREAK}"`));
