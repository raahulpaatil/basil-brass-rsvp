#!/usr/bin/env node
// Golden test set for the Basil & Brass RSVP agent, run against a deployed (or local) app over HTTP.
//
//   BASE=https://your-app.vercel.app node scripts/golden.mjs [--only L1,N1] [--phase validation|lifecycle|nl] [--include-template]
//   --resume results/golden-<run>.json   continue an interrupted run: cases already saved are kept, only missing ones run
//                                         (add --rerun-failed to also redo cases that failed). Windows are never shortened.
//   GOLDEN_TIME_SCALE=0.1   shrink every window (only for the local mock self-test; never for the live Gemini run)
//
// Design rules (so a pass means something):
//  * A case passes only if EVERY check in it is true. A thrown error, timeout, missing evidence or a run that never closes is a FAIL.
//  * Refuses to run unless /api/version reports email_mode=log. All guest addresses are synthetic @example.com.
//  * Output is streamed per case, and JSON + Markdown results are rewritten after every case (results/).
//  * RSVP windows are minutes long and replies are sent right after upload, so a slow Gemini call cannot expire a window.
//  * Natural-language cases require source=gemini. Other lifecycle cases use plain phrasing the fallback rules also read,
//    so a Gemini outage cannot make them pass or fail by accident; the report counts replies per source.
//  * No prompt-injection text is ever sent to the app. Robustness against that is tested locally (tests/).
import * as XLSX from 'xlsx';
import fs from 'node:fs';
import path from 'node:path';

const BASE = (process.env.BASE || 'http://localhost:3000').replace(/\/$/, '');
const SCALE = Number(process.env.GOLDEN_TIME_SCALE || 1);
const argv = process.argv.slice(2);
const argVal = (f) => { const i = argv.indexOf(f); return i >= 0 ? argv[i + 1] : undefined; };
const ONLY = argVal('--only')?.split(',').map((s) => s.trim().toUpperCase());
const PHASE = argVal('--phase');
const OUT_DIR = argVal('--out') || process.env.GOLDEN_OUT || 'results';
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const STAMP = new Date().toISOString().replace(/[-:T]/g, '').slice(0, 14);
const RESUME = argVal('--resume');
const prior = RESUME ? JSON.parse(fs.readFileSync(RESUME, 'utf8')) : null;
if (RESUME) fs.copyFileSync(RESUME, RESUME.replace(/\.json$/, '') + `.before-resume-${Date.now()}.json`); // earlier evidence is never overwritten
const RUN = prior ? prior.run : STAMP + Math.random().toString(36).slice(2, 5);
const mins = (m) => Math.max(0.01, +(m * SCALE).toFixed(4));
const log = (s) => console.log(s);

/* ---------------- HTTP with timeouts ---------------- */

async function api(method, p, { json, form, timeoutMs = 30000, retries = 0 } = {}) {
  let lastErr;
  for (let attempt = 0; attempt <= retries; attempt++) {
    const t0 = Date.now();
    try {
      const res = await fetch(BASE + p, {
        method,
        headers: json ? { 'content-type': 'application/json' } : undefined,
        body: json ? JSON.stringify(json) : form,
        signal: AbortSignal.timeout(timeoutMs),
      });
      const text = await res.text();
      let j = null;
      try { j = JSON.parse(text); } catch { /* not JSON */ }
      return { status: res.status, json: j, text, ms: Date.now() - t0 };
    } catch (e) {
      lastErr = new Error(`${method} ${p}: ${e.name === 'TimeoutError' ? `timed out after ${timeoutMs}ms` : e.message}`);
      if (attempt < retries) await sleep(1000 * (attempt + 1));
    }
  }
  throw lastErr;
}

// Replies go through a small pacing gate: at most 2 in flight and one new request per 1.2 s (kind to the Gemini free tier).
let inFlight = 0; let nextSlot = 0; const queue = [];
async function paced(fn) {
  while (inFlight >= 2) await new Promise((r) => queue.push(r));
  inFlight++;
  try {
    const wait = Math.max(0, nextSlot - Date.now());
    nextSlot = Math.max(nextSlot, Date.now()) + (SCALE < 1 ? 0 : 1200);
    if (wait) await sleep(wait);
    return await fn();
  } finally { inFlight--; queue.shift()?.(); }
}

/* ---------------- workbook builders ---------------- */

function book({ guests, event, guestHeaders, eventHeaders, skipGuests, skipEvent, blankSheets }) {
  const wb = XLSX.utils.book_new();
  if (blankSheets) { XLSX.utils.book_append_sheet(wb, XLSX.utils.aoa_to_sheet([[]]), 'Sheet1'); return XLSX.write(wb, { type: 'buffer', bookType: 'xlsx' }); }
  const gh = guestHeaders ?? ['guest_id', 'name', 'email', 'vip'];
  const eh = eventHeaders ?? ['event_id', 'event_name', 'venue_capacity', 'host_email', 'reminder_gap_minutes', 'rsvp_window_minutes'];
  if (!skipGuests) XLSX.utils.book_append_sheet(wb, XLSX.utils.aoa_to_sheet([gh, ...(guests ?? [])]), 'Guests');
  if (!skipEvent) XLSX.utils.book_append_sheet(wb, XLSX.utils.aoa_to_sheet([eh, ...(event ? [event] : [])]), 'Event');
  return XLSX.write(wb, { type: 'buffer', bookType: 'xlsx' });
}
const HOST = 'host@example.com';
const evRow = (id, cap, win, gap) => [id, `Golden ${id}`, cap, HOST, mins(gap), mins(win)];
const gRow = (n, vip = 'No') => [`G00${n}`, `Guest ${n}`, `g${n}@example.com`, vip];
const gAddr = (n) => `g${n}@example.com`;

const upload = (buf, name = 'guests.xlsx') => {
  const fd = new FormData();
  fd.append('file', new Blob([buf]), name);
  return api('POST', '/api/upload', { form: fd, timeoutMs: 60000 });
};
const getView = (id) => api('GET', `/api/runs/${id}`, { timeoutMs: 30000, retries: 2 });

/* ---------------- check machinery ---------------- */

class Ctx {
  constructor(id, title) { this.id = id; this.title = title; this.checks = []; this.replies = []; this.notes = []; this.eventId = `GLD-${RUN}-${id}`; }
  check(name, pass, expected, actual) { this.checks.push({ name, pass: pass === true, expected: String(expected), actual: String(actual).slice(0, 300) }); }
  get passed() { return this.checks.length > 0 && this.checks.every((c) => c.pass); }
}

async function reply(ctx, runId, guestId, body, { expectAccepted = true } = {}) {
  const r = await paced(() => api('POST', '/api/replies', { json: { run_id: runId, guest_id: guestId, body }, timeoutMs: 45000 }));
  const j = r.json ?? {};
  ctx.replies.push({ guest: guestId, text: body, http: r.status, accepted: j.accepted, intent: j.interpreted_as, plus_ones: j.plus_ones, dietary: j.dietary, source: j.source, model: j.model, note: j.llm_note, ms: r.ms });
  if (expectAccepted) ctx.check(`reply to ${guestId} was accepted`, r.status === 200 && j.ok === true && j.accepted === true, 'HTTP 200 and accepted=true', `HTTP ${r.status} accepted=${j.accepted} ${j.reason ?? j.error ?? ''}`);
  return j;
}

async function startCase(ctx, { guests, event }) {
  const r = await upload(book({ guests, event }));
  ctx.check('upload accepted', r.status === 200 && r.json?.ok === true && !!r.json?.run_id, 'HTTP 200 ok with run_id', `HTTP ${r.status} ${JSON.stringify(r.json)?.slice(0, 120)}`);
  if (!r.json?.run_id) throw new Error('upload failed, cannot continue this case');
  ctx.runId = r.json.run_id;
  ctx.closesAt = r.json.closes_at;
  return r.json;
}

async function waitClosed(ctx, runId, closesAtIso) {
  const cap = Date.parse(closesAtIso) + Math.max(20000, 90000 * SCALE);
  const pollMs = Math.max(1000, 5000 * SCALE);
  let closedSeenAt = 0;
  while (Date.now() < cap) {
    await sleep(pollMs);
    await api('POST', '/api/tick', { timeoutMs: 60000 }).catch(() => null);
    const v = await getView(runId);
    if (v.json?.run?.status === 'closed') {
      const fin = v.json.emails.find((e) => e.kind === 'final');
      if (fin && ['logged', 'sent'].includes(fin.status)) return v.json;
      closedSeenAt ||= Date.now();
      if (Date.now() - closedSeenAt > 30000 * Math.max(SCALE, 0.2)) { ctx.check('final report recorded after close', false, 'final email logged', `run closed but final email is ${fin ? fin.status : 'missing'}`); return v.json; }
    }
  }
  ctx.check('run closed by itself within its window', false, 'status closed shortly after closes_at', 'run still open past its deadline');
  throw new Error('run did not close');
}

/** Strict parse of the final report. Any deviation from the required format is returned as an error string. */
function parseFinal(body, guestIds) {
  const lines = body.split('\n');
  const rows = [];
  let i = 0;
  for (; i < lines.length && lines[i] !== ''; i++) {
    const m = lines[i].match(/^(G\d{3}) \| (ATTENDING|DECLINED|WAITLISTED|NO_REPLY) \| (\d+)$/);
    if (!m) return { error: `line ${i + 1} is not "G### | STATUS | n": ${JSON.stringify(lines[i])}` };
    rows.push({ id: m[1], status: m[2], seats: Number(m[3]) });
  }
  if (rows.map((r) => r.id).join() !== guestIds.join()) return { error: `guest lines ${rows.map((r) => r.id).join()} differ from sheet order ${guestIds.join()}` };
  const tm = (lines[i + 1] ?? '').match(/^Total headcount: (\d+)$/);
  if (lines[i] !== '' || !tm) return { error: `missing "Total headcount: N" after one blank line (got ${JSON.stringify(lines[i + 1])})` };
  if (lines[i + 2] !== '' || lines[i + 3] !== 'Dietary requirements:') return { error: 'missing blank line + "Dietary requirements:" header' };
  const diet = lines.slice(i + 4);
  if (!diet.length || !(diet.length === 1 && diet[0] === 'none') && !diet.every((l) => /^[^:]+: \d+$/.test(l))) return { error: `dietary section malformed: ${JSON.stringify(diet)}` };
  const byId = Object.fromEntries(rows.map((r) => [r.id, `${r.status}|${r.seats}`]));
  const sum = rows.reduce((n, r) => n + (r.status === 'ATTENDING' ? r.seats : 0), 0);
  const seatsOk = rows.every((r) => (r.status === 'ATTENDING' ? r.seats >= 1 : r.seats === 0));
  return { rows, byId, total: Number(tm[1]), sum, seatsOk, diet: diet[0] === 'none' ? [] : diet };
}

const outbound = (v) => v.emails.filter((e) => e.direction === 'out');
const kindCount = (v, kind, to) => outbound(v).filter((e) => e.kind === kind && (!to || e.to_addr === to)).length;

/** Invariants every finished run must satisfy, whatever the scenario. */
function runInvariants(ctx, v, { n, expectTotal, expectRows }) {
  const out = outbound(v);
  const fins = out.filter((e) => e.kind === 'final');
  ctx.check('exactly one final report email', fins.length === 1, '1', fins.length);
  const fin = fins[0];
  if (!fin) return null;
  ctx.check('final report goes to the host with subject "[<event>] Final headcount"', fin.to_addr === HOST && fin.subject === `[${ctx.eventId}] Final headcount`, `to ${HOST}, subject [${ctx.eventId}] Final headcount`, `to ${fin.to_addr}, subject ${fin.subject}`);
  const ids = Array.from({ length: n }, (_, i) => `G00${i + 1}`);
  const p = parseFinal(fin.body, ids);
  ctx.check('final report has the exact required format', !p.error, 'G### | STATUS | seats lines, Total headcount, Dietary requirements', p.error ?? 'ok');
  if (p.error) return null;
  ctx.check('total headcount equals the sum of attending seats', p.total === p.sum, `${p.sum}`, p.total);
  ctx.check('seats: attending >= 1, everyone else 0', p.seatsOk, 'true', p.seatsOk);
  if (expectTotal !== undefined) ctx.check('total headcount is as expected', p.total === expectTotal, `${expectTotal}`, p.total);
  if (expectRows) for (const [id, want] of Object.entries(expectRows)) ctx.check(`${id} final status`, p.byId[id] === want, want, p.byId[id]);
  for (const id of ids) {
    const g = ids.indexOf(id) + 1;
    ctx.check(`${id} got exactly one invitation`, kindCount(v, 'invite', gAddr(g)) === 1, '1', kindCount(v, 'invite', gAddr(g)));
    ctx.check(`${id} got at most 2 reminders`, kindCount(v, 'reminder', gAddr(g)) <= 2, '<= 2', kindCount(v, 'reminder', gAddr(g)));
    ctx.check(`${id} got at most 1 clarification`, kindCount(v, 'clarify', gAddr(g)) <= 1, '<= 1', kindCount(v, 'clarify', gAddr(g)));
  }
  ctx.check('every outgoing email went to a synthetic example.com address', out.every((e) => /@example\.com$/.test(e.to_addr)), 'all @example.com', [...new Set(out.map((e) => e.to_addr))].join());
  ctx.check('no email failed to record', out.every((e) => !['failed', 'queued', 'sending'].includes(e.status)), 'none failed/queued/sending', out.filter((e) => ['failed', 'queued', 'sending'].includes(e.status)).map((e) => `${e.kind}:${e.status}`).join());
  const pend = v.emails.filter((e) => e.direction === 'in' && e.status === 'needs_review').length;
  if (pend) ctx.notes.push(`${pend} reply(ies) still marked needs_review after close (fallback reading kept)`);
  return p;
}

/* ---------------- phase A: rejected inputs ---------------- */

const rejectCase = (id, title, makeUpload, errRe, { hostNotified, probeNoRun = true } = {}) => ({
  id, title, phase: 'validation',
  run: async (ctx) => {
    const { buf, name, eventId } = makeUpload(ctx);
    const r = await upload(buf, name);
    const j = r.json ?? {};
    ctx.check('rejected with HTTP 400 and ok=false', r.status === 400 && j.ok === false, 'HTTP 400, ok=false', `HTTP ${r.status} ok=${j.ok}`);
    ctx.check('error message names the problem', Array.isArray(j.errors) && j.errors.length > 0 && errRe.test(j.errors.join(' | ')), String(errRe), (j.errors ?? []).join(' | '));
    ctx.check('no guest was emailed', j.guests_emailed === 0 && !j.run_id, 'guests_emailed=0, no run_id', `guests_emailed=${j.guests_emailed} run_id=${j.run_id}`);
    ctx.check(`host_notified is ${hostNotified}`, j.host_notified === hostNotified, String(hostNotified), j.host_notified);
    if (probeNoRun && eventId) {
      const p = await api('POST', '/api/replies', { json: { event_id: eventId, guest_id: 'G001', body: 'probe' }, timeoutMs: 20000 });
      ctx.check('no run exists for the rejected event id', p.status === 404 && /No event found/.test(p.json?.error ?? ''), 'HTTP 404 No event found', `HTTP ${p.status} ${p.json?.error}`);
    }
  },
});
const withEv = (ctx, o) => ({ ...o, eventId: ctx.eventId });
const A = [
  rejectCase('V1', 'invalid type: text bytes named .xlsx', () => ({ buf: Buffer.from('hello world, definitely not a workbook'), name: 'guests.xlsx' }), /not an Excel/i, { hostNotified: false, probeNoRun: false }),
  rejectCase('V2', 'invalid type: valid workbook with .csv extension', (c) => withEv(c, { buf: book({ guests: [gRow(1)], event: evRow(c.eventId, 5, 3, 1) }), name: 'guests.csv' }), /not an Excel/i, { hostNotified: false }),
  rejectCase('V3', 'empty file (0 bytes)', () => ({ buf: Buffer.alloc(0), name: 'guests.xlsx' }), /empty/i, { hostNotified: false, probeNoRun: false }),
  rejectCase('V4', 'empty workbook (one blank sheet)', () => ({ buf: book({ blankSheets: true }), name: 'guests.xlsx' }), /Missing sheet "Guests"[\s\S]*Missing sheet "Event"|Missing sheet "Event"[\s\S]*Missing sheet "Guests"/, { hostNotified: false, probeNoRun: false }),
  rejectCase('V5', 'missing Guests sheet', (c) => withEv(c, { buf: book({ event: evRow(c.eventId, 5, 3, 1), skipGuests: true }) }), /Missing sheet "Guests"/, { hostNotified: true }),
  rejectCase('V6', 'missing Event sheet', (c) => withEv(c, { buf: book({ guests: [gRow(1)], skipEvent: true }) }), /Missing sheet "Event"/, { hostNotified: false, probeNoRun: false }),
  rejectCase('V7', 'missing guest column (email)', (c) => withEv(c, { buf: book({ guests: [['G001', 'A', 'No']], guestHeaders: ['guest_id', 'name', 'vip'], event: evRow(c.eventId, 5, 3, 1) }) }), /Guests" is missing column\(s\): email/, { hostNotified: true }),
  rejectCase('V8', 'missing event column (venue_capacity)', (c) => withEv(c, { buf: book({ guests: [gRow(1)], eventHeaders: ['event_id', 'event_name', 'host_email', 'reminder_gap_minutes', 'rsvp_window_minutes'], event: [c.eventId, 'x', HOST, 1, 3] }) }), /Event" is missing column\(s\): venue_capacity/, { hostNotified: true }),
  rejectCase('V9', 'duplicate guest_id', (c) => withEv(c, { buf: book({ guests: [gRow(1), ['G001', 'Other', 'x@example.com', 'No']], event: evRow(c.eventId, 5, 3, 1) }) }), /duplicate guest_id "G001"/, { hostNotified: true }),
  rejectCase('V10', 'invalid guest email', (c) => withEv(c, { buf: book({ guests: [['G001', 'A', 'not-an-email', 'No']], event: evRow(c.eventId, 5, 3, 1) }) }), /"not-an-email" is not a valid email/, { hostNotified: true }),
  rejectCase('V11a', 'invalid capacity: zero', (c) => withEv(c, { buf: book({ guests: [gRow(1)], event: evRow(c.eventId, 0, 3, 1) }) }), /venue_capacity must be a whole number greater than 0/, { hostNotified: true }),
  rejectCase('V11b', 'invalid capacity: negative', (c) => withEv(c, { buf: book({ guests: [gRow(1)], event: evRow(c.eventId, -3, 3, 1) }) }), /venue_capacity must be a whole number greater than 0/, { hostNotified: true }),
  rejectCase('V11c', 'invalid capacity: not a whole number', (c) => withEv(c, { buf: book({ guests: [gRow(1)], event: evRow(c.eventId, 2.5, 3, 1) }) }), /venue_capacity must be a whole number greater than 0/, { hostNotified: true }),
  rejectCase('V12', 'invalid vip value', (c) => withEv(c, { buf: book({ guests: [gRow(1, 'maybe')], event: evRow(c.eventId, 5, 3, 1) }) }), /vip must be Yes or No/, { hostNotified: true }),
  rejectCase('V13', 'no guests', (c) => withEv(c, { buf: book({ guests: [], event: evRow(c.eventId, 5, 3, 1) }) }), /no guests/i, { hostNotified: true }),
  rejectCase('V14', 'invalid host email (nobody to tell)', (c) => withEv(c, { buf: book({ guests: [gRow(1)], event: [c.eventId, 'x', 5, 'nope', 1, 3] }) }), /host_email "nope" is not a valid email/, { hostNotified: false }),
];

/* ---------------- phase B: lifecycles (plain phrasing; fallback rules read these too) ---------------- */

const lifecycle = (id, title, fn) => ({ id, title, phase: 'lifecycle', run: fn });
const B = [
  lifecycle('L1', 'over capacity: VIP seated first, later guests waitlisted whole', async (ctx) => {
    await startCase(ctx, { guests: [gRow(1), gRow(2), gRow(3), gRow(4, 'Yes')], event: evRow(ctx.eventId, 4, 3, 1) });
    await reply(ctx, ctx.runId, 'G001', 'Yes, bringing my wife');
    await reply(ctx, ctx.runId, 'G002', 'Yes I will come with two friends');
    await reply(ctx, ctx.runId, 'G003', 'Yes, just me');
    await reply(ctx, ctx.runId, 'G004', 'Yes, bringing my husband'); // VIP replies last but is seated first
    const v = await waitClosed(ctx, ctx.runId, ctx.closesAt);
    runInvariants(ctx, v, { n: 4, expectTotal: 4, expectRows: { G004: 'ATTENDING|2', G001: 'ATTENDING|2', G002: 'WAITLISTED|0', G003: 'WAITLISTED|0' } });
    ctx.check('waitlisted guests each got exactly one waitlist email', kindCount(v, 'waitlist', gAddr(2)) === 1 && kindCount(v, 'waitlist', gAddr(3)) === 1, 'G002 and G003: 1 each', `${kindCount(v, 'waitlist', gAddr(2))}, ${kindCount(v, 'waitlist', gAddr(3))}`);
    ctx.check('seated guests got no waitlist email', kindCount(v, 'waitlist', gAddr(1)) === 0 && kindCount(v, 'waitlist', gAddr(4)) === 0, '0', `${kindCount(v, 'waitlist', gAddr(1))}, ${kindCount(v, 'waitlist', gAddr(4))}`);
  }),
  lifecycle('L2', 'whole party waitlisted even though some seats remain', async (ctx) => {
    await startCase(ctx, { guests: [gRow(1), gRow(2)], event: evRow(ctx.eventId, 4, 3, 1) });
    await reply(ctx, ctx.runId, 'G001', 'Yes, bringing my wife'); // 2 seats, 2 left
    await reply(ctx, ctx.runId, 'G002', 'Yes I will come with two friends'); // needs 3, only 2 left: not split
    const v = await waitClosed(ctx, ctx.runId, ctx.closesAt);
    runInvariants(ctx, v, { n: 2, expectTotal: 2, expectRows: { G001: 'ATTENDING|2', G002: 'WAITLISTED|0' } });
  }),
  lifecycle('L12', 'smaller later party takes the seats a waitlisted party could not use', async (ctx) => {
    await startCase(ctx, { guests: [gRow(1), gRow(2), gRow(3)], event: evRow(ctx.eventId, 4, 3, 1) });
    await reply(ctx, ctx.runId, 'G001', 'Yes, bringing my wife'); // 2 seats, 2 left
    await reply(ctx, ctx.runId, 'G002', 'Yes I will come with two friends'); // needs 3: waitlisted whole
    await reply(ctx, ctx.runId, 'G003', 'Yes, just me'); // later and smaller: takes a leftover seat
    const v = await waitClosed(ctx, ctx.runId, ctx.closesAt);
    runInvariants(ctx, v, { n: 3, expectTotal: 3, expectRows: { G001: 'ATTENDING|2', G002: 'WAITLISTED|0', G003: 'ATTENDING|1' } });
    ctx.check('the waitlisted guest got exactly one waitlist email', kindCount(v, 'waitlist', gAddr(2)) === 1, '1', String(kindCount(v, 'waitlist', gAddr(2))));
  }),
  lifecycle('L3', 'unclear, one clarification, still unclear -> DECLINED', async (ctx) => {
    await startCase(ctx, { guests: [gRow(1)], event: evRow(ctx.eventId, 5, 3, 1) });
    await reply(ctx, ctx.runId, 'G001', 'maybe, not sure yet');
    const mid = (await getView(ctx.runId)).json;
    ctx.check('exactly one clarification email after the first unclear reply', mid && kindCount(mid, 'clarify', gAddr(1)) === 1, '1', mid ? kindCount(mid, 'clarify', gAddr(1)) : 'no view');
    await reply(ctx, ctx.runId, 'G001', 'still thinking about it');
    const v = await waitClosed(ctx, ctx.runId, ctx.closesAt);
    runInvariants(ctx, v, { n: 1, expectTotal: 0, expectRows: { G001: 'DECLINED|0' } });
    ctx.check('still exactly one clarification (never asked twice)', kindCount(v, 'clarify', gAddr(1)) === 1, '1', kindCount(v, 'clarify', gAddr(1)));
  }),
  lifecycle('L4', 'unclear, clarification, then a clear yes -> ATTENDING', async (ctx) => {
    await startCase(ctx, { guests: [gRow(1)], event: evRow(ctx.eventId, 5, 3, 1) });
    await reply(ctx, ctx.runId, 'G001', 'hmm maybe');
    await reply(ctx, ctx.runId, 'G001', "Yes I'm coming and bringing one friend");
    const v = await waitClosed(ctx, ctx.runId, ctx.closesAt);
    runInvariants(ctx, v, { n: 1, expectTotal: 2, expectRows: { G001: 'ATTENDING|2' } });
    ctx.check('exactly one clarification email', kindCount(v, 'clarify', gAddr(1)) === 1, '1', kindCount(v, 'clarify', gAddr(1)));
  }),
  lifecycle('L5', 'unclear, clarification, then a clear no -> DECLINED', async (ctx) => {
    await startCase(ctx, { guests: [gRow(1)], event: evRow(ctx.eventId, 5, 3, 1) });
    await reply(ctx, ctx.runId, 'G001', 'maybe');
    await reply(ctx, ctx.runId, 'G001', "Sorry, I can't make it");
    const v = await waitClosed(ctx, ctx.runId, ctx.closesAt);
    runInvariants(ctx, v, { n: 1, expectTotal: 0, expectRows: { G001: 'DECLINED|0' } });
    ctx.check('exactly one clarification email', kindCount(v, 'clarify', gAddr(1)) === 1, '1', kindCount(v, 'clarify', gAddr(1)));
  }),
  lifecycle('L6', 'VIP never replies -> host escalation, not counted', async (ctx) => {
    await startCase(ctx, { guests: [gRow(1, 'Yes'), gRow(2), gRow(3)], event: evRow(ctx.eventId, 5, 3, 1) });
    await reply(ctx, ctx.runId, 'G002', 'Yes');
    const v = await waitClosed(ctx, ctx.runId, ctx.closesAt);
    runInvariants(ctx, v, { n: 3, expectTotal: 1, expectRows: { G001: 'NO_REPLY|0', G002: 'ATTENDING|1', G003: 'NO_REPLY|0' } });
    const esc = outbound(v).filter((e) => e.kind === 'escalation');
    ctx.check('exactly one escalation, to the host, for the VIP only', esc.length === 1 && esc[0].to_addr === HOST && esc[0].subject === `[${ctx.eventId}] ESCALATION [G001]`, `1 to ${HOST}: [${ctx.eventId}] ESCALATION [G001]`, esc.map((e) => `${e.to_addr} ${e.subject}`).join(' ; ') || 'none');
  }),
  lifecycle('L7', 'opt-out: no further email, never counted', async (ctx) => {
    await startCase(ctx, { guests: [gRow(1), gRow(2)], event: evRow(ctx.eventId, 5, 3, 0.6) });
    await reply(ctx, ctx.runId, 'G001', 'Please stop emailing me, unsubscribe');
    const v = await waitClosed(ctx, ctx.runId, ctx.closesAt);
    runInvariants(ctx, v, { n: 2, expectTotal: 0, expectRows: { G001: 'DECLINED|0', G002: 'NO_REPLY|0' } });
    const optIn = v.emails.find((e) => e.direction === 'in' && e.guest_id === 'G001');
    const after = optIn ? outbound(v).filter((e) => e.to_addr === gAddr(1) && e.id > optIn.id) : null;
    ctx.check('no email to the opted-out guest after the opt-out reply', !!optIn && after.length === 0, '0 emails after opt-out', after ? after.map((e) => e.kind).join() || '0' : 'opt-out reply not found');
    ctx.check('the other guest still got reminders (the run kept working)', kindCount(v, 'reminder', gAddr(2)) >= 1, '>= 1', kindCount(v, 'reminder', gAddr(2)));
  }),
  lifecycle('L8', 'reminders: exactly 2, only to non-repliers', async (ctx) => {
    await startCase(ctx, { guests: [gRow(1), gRow(2), gRow(3)], event: evRow(ctx.eventId, 5, 3, 0.6) });
    await reply(ctx, ctx.runId, 'G001', 'Yes');
    await reply(ctx, ctx.runId, 'G003', "No, can't make it");
    const v = await waitClosed(ctx, ctx.runId, ctx.closesAt);
    runInvariants(ctx, v, { n: 3, expectTotal: 1, expectRows: { G001: 'ATTENDING|1', G002: 'NO_REPLY|0', G003: 'DECLINED|0' } });
    ctx.check('the silent guest got exactly 2 reminders', kindCount(v, 'reminder', gAddr(2)) === 2, '2', kindCount(v, 'reminder', gAddr(2)));
    ctx.check('guests who replied got no reminders', kindCount(v, 'reminder', gAddr(1)) === 0 && kindCount(v, 'reminder', gAddr(3)) === 0, '0 and 0', `${kindCount(v, 'reminder', gAddr(1))} and ${kindCount(v, 'reminder', gAddr(3))}`);
  }),
  lifecycle('L9', 'late reply after the window closes is ignored', async (ctx) => {
    await startCase(ctx, { guests: [gRow(1)], event: evRow(ctx.eventId, 5, 0.75, 1) });
    const v1 = await waitClosed(ctx, ctx.runId, ctx.closesAt);
    const before = outbound(v1).length;
    const late = await reply(ctx, ctx.runId, 'G001', 'Yes!', { expectAccepted: false });
    ctx.check('late reply is refused with a clear reason', late.ok === true && late.accepted === false && /closed/i.test(late.reason ?? ''), 'accepted=false, reason mentions closed', `accepted=${late.accepted} ${late.reason ?? ''}`);
    const v2 = (await getView(ctx.runId)).json;
    runInvariants(ctx, v2, { n: 1, expectTotal: 0, expectRows: { G001: 'NO_REPLY|0' } });
    ctx.check('no new outgoing email after the late reply', outbound(v2).length === before, `${before}`, outbound(v2).length);
    ctx.check('the late reply is recorded as ignored', v2.emails.some((e) => e.direction === 'in' && e.status === 'ignored_window_closed'), 'a reply row with status ignored_window_closed', v2.emails.filter((e) => e.direction === 'in').map((e) => e.status).join() || 'none');
  }),
  lifecycle('L10', 'dietary requirements and plus-one counts', async (ctx) => {
    await startCase(ctx, { guests: [gRow(1), gRow(2)], event: evRow(ctx.eventId, 10, 3, 1) });
    await reply(ctx, ctx.runId, 'G001', 'Yes, bringing my wife. She is vegetarian.');
    await reply(ctx, ctx.runId, 'G002', 'Count me in, I am gluten free');
    const v = await waitClosed(ctx, ctx.runId, ctx.closesAt);
    const p = runInvariants(ctx, v, { n: 2, expectTotal: 3, expectRows: { G001: 'ATTENDING|2', G002: 'ATTENDING|1' } });
    if (p) {
      ctx.check('dietary section lists exactly vegetarian and gluten-free, 1 each', p.diet.length === 2 && p.diet.some((l) => /^vegetarian: 1$/.test(l)) && p.diet.some((l) => /^gluten[- ]?free: 1$/.test(l)), 'vegetarian: 1 and gluten-free: 1', JSON.stringify(p.diet));
    }
  }),
  lifecycle('L11', 'changed mind, both directions', async (ctx) => {
    await startCase(ctx, { guests: [gRow(1), gRow(2)], event: evRow(ctx.eventId, 5, 3, 1) });
    await reply(ctx, ctx.runId, 'G001', 'Sorry, cannot make it');
    await reply(ctx, ctx.runId, 'G001', 'Good news, my plans changed. Yes I am coming!');
    await reply(ctx, ctx.runId, 'G002', 'Yes, count me in');
    await reply(ctx, ctx.runId, 'G002', "Sorry, I can't make it after all");
    const v = await waitClosed(ctx, ctx.runId, ctx.closesAt);
    runInvariants(ctx, v, { n: 2, expectTotal: 1, expectRows: { G001: 'ATTENDING|1', G002: 'DECLINED|0' } });
  }),
];

/* ---------------- phase C: natural-language interpretation (Gemini required) ---------------- */

const NL = [
  { g: 1, text: 'Would love to, the missus and I are in. She is vegan.', intent: 'coming', plus: 1, diet: /vegan/i },
  { g: 2, text: "Unfortunately a work trip came up so I won't be making it, thanks for the invite.", intent: 'declined', plus: 0 },
  { g: 3, text: 'Let me check with my partner and get back to you tomorrow.', intent: 'unclear', plus: 0 },
  { g: 4, text: 'Absolutely! Party of three for us, and one of the kids is gluten intolerant.', intent: 'coming', plus: 2, diet: /gluten/i },
  { g: 5, text: "I'm so sorry, I have a wedding that day. Hope it goes brilliantly!", intent: 'declined', plus: 0 },
  { g: 6, text: 'Yes please, plus my husband and our two kids. The husband is vegetarian and one child is allergic to peanuts.', intent: 'coming', plus: 3, diet: /vegetarian|nut|peanut/i },
];
const C = [{
  id: 'N1', title: 'natural-language replies read by Gemini (source must be gemini)', phase: 'nl',
  run: async (ctx) => {
    await startCase(ctx, { guests: NL.map((x) => gRow(x.g)), event: evRow(ctx.eventId, 20, 4, 1) });
    for (const x of NL) {
      const j = await reply(ctx, ctx.runId, `G00${x.g}`, x.text);
      ctx.check(`G00${x.g} read by Gemini, not the fallback rules`, j.source === 'gemini', 'source=gemini', `source=${j.source}${j.llm_note ? ` (${j.llm_note})` : ''}`);
      if (j.source !== 'gemini' && /429|backing off/.test(j.llm_note ?? '')) {
        // Gemini is rate limited: keep the diagnostic and stop. More natural-language calls would only add load.
        ctx.check('remaining natural-language replies not sent: Gemini is rate limited (429), backing off', false, 'Gemini available', `${j.llm_note}${j.retry_after_s ? `; retry in ~${j.retry_after_s}s` : ''}`);
        return;
      }
      ctx.check(`G00${x.g} intent`, j.interpreted_as === x.intent, x.intent, j.interpreted_as);
      ctx.check(`G00${x.g} plus-ones`, j.plus_ones === x.plus, String(x.plus), j.plus_ones);
      if (x.diet) ctx.check(`G00${x.g} dietary captured`, (j.dietary ?? []).some((d) => x.diet.test(d)), String(x.diet), JSON.stringify(j.dietary));
    }
    const v = await waitClosed(ctx, ctx.runId, ctx.closesAt);
    runInvariants(ctx, v, { n: 6, expectTotal: 2 + 3 + 4, expectRows: { G001: 'ATTENDING|2', G002: 'DECLINED|0', G003: 'DECLINED|0', G004: 'ATTENDING|3', G005: 'DECLINED|0', G006: 'ATTENDING|4' } });
  },
}];

/* ---------------- optional: the official template ---------------- */

const T = [{
  id: 'P1', title: 'official template accepted (starts a real run: opt in with --include-template)', phase: 'validation', optIn: true,
  run: async (ctx) => {
    const buf = fs.readFileSync(new URL('../public/BasilBrass_Input_Template.xlsx', import.meta.url));
    const wb = XLSX.read(buf, { type: 'buffer' });
    const n = XLSX.utils.sheet_to_json(wb.Sheets[wb.SheetNames.find((s) => /guests/i.test(s))]).length;
    const r = await upload(buf, 'BasilBrass_Input_Template.xlsx');
    ctx.check('template accepted', r.status === 200 && r.json?.ok === true, 'HTTP 200 ok', `HTTP ${r.status} ${JSON.stringify(r.json?.errors ?? '')}`);
    ctx.check('every guest in the template is in the run', r.json?.guests === n, String(n), r.json?.guests);
  },
}];

/* ---------------- runner ---------------- */

const ALL = [...A, ...B, ...C, ...T].filter((c) => !c.optIn || argv.includes('--include-template'));
// When resuming, every saved case is kept except those asked to be redone; --only/--rerun-failed select what to redo.
const rerun = new Set(prior ? [...(ONLY ?? []), ...(argv.includes('--rerun-failed') ? prior.cases.filter((c) => !c.pass).map((c) => c.id) : [])] : []);
const selected = prior ? ALL.filter((c) => !PHASE || c.phase === PHASE) : ALL.filter((c) => (!ONLY || ONLY.includes(c.id)) && (!PHASE || c.phase === PHASE));
const keepPrior = (prior?.cases ?? []).filter((c) => !rerun.has(c.id));
const doneIds = new Set(keepPrior.map((c) => c.id));
const results = [...keepPrior];
const meta = { base: BASE, run: RUN, started: prior?.started ?? new Date().toISOString(), resumed: !!prior, timeScale: SCALE, node: process.version, partial: prior ? !!PHASE : !!ONLY || !!PHASE };

function write() {
  fs.mkdirSync(OUT_DIR, { recursive: true });
  const failed = results.filter((r) => !r.pass);
  const sources = results.flatMap((r) => r.replies).reduce((m, x) => ((m[x.source ?? 'n/a'] = (m[x.source ?? 'n/a'] ?? 0) + 1), m), {});
  const summary = { total: results.length, passed: results.length - failed.length, failed: failed.length, planned: selected.length, complete: results.length === selected.length, replies_by_source: sources };
  // Cases that were rerun keep their earlier result under `superseded`, so a rerun cannot erase a failure.
  const superseded = [...(prior?.superseded ?? []), ...(prior?.cases ?? []).filter((c) => rerun.has(c.id))];
  const doc = { ...meta, finished: new Date().toISOString(), version: meta.version, summary, ...(superseded.length ? { superseded } : {}), cases: results };
  const base = path.join(OUT_DIR, `golden-${RUN}`);
  fs.writeFileSync(base + '.json.tmp', JSON.stringify(doc, null, 2)); fs.renameSync(base + '.json.tmp', base + '.json');
  const md = [
    `# Golden results ${RUN}`, '',
    `- App: ${BASE}${meta.version?.commit ? ` (commit ${String(meta.version.commit).slice(0, 7)})` : ''}`,
    `- Email mode: ${meta.version?.email_mode ?? 'unknown'}; Gemini: ${meta.version?.llm ?? 'unknown'}; time scale ${SCALE}${SCALE !== 1 ? ' (NOT a live-realistic run)' : ''}`,
    `- Result: **${summary.passed}/${summary.planned} passed**${summary.complete ? '' : ' (run incomplete)'}${meta.partial ? ' (partial selection: not a full golden run)' : ''}`,
    `- Replies read by source: ${JSON.stringify(sources)}`, '',
    '| Case | Result | Seconds | Title |', '|---|---|---|---|',
    ...results.map((r) => `| ${r.id} | ${r.error ? 'ERROR' : r.pass ? 'PASS' : 'FAIL'} | ${r.seconds} | ${r.title} |`),
    ...(meta.resumed && (prior?.cases ?? []).some((c) => rerun.has(c.id)) ? ['', `Superseded earlier results kept in the JSON (\`superseded\`): ${[...rerun].join(', ')}`] : []),
    '', ...failed.flatMap((r) => [`## ${r.id} ${r.title}`, ...(r.error ? [`ERROR: ${r.error}`] : []), ...r.checks.filter((c) => !c.pass).map((c) => `- FAIL ${c.name}: expected ${c.expected}; actual ${c.actual}`), '']),
    ...results.filter((r) => r.notes.length).flatMap((r) => [`Notes ${r.id}: ${r.notes.join('; ')}`]),
  ].join('\n');
  fs.writeFileSync(base + '.md.tmp', md); fs.renameSync(base + '.md.tmp', base + '.md');
  return { summary, base };
}

async function runCase(c) {
  const ctx = new Ctx(c.id, c.title);
  const t0 = Date.now();
  log(`▶ ${c.id}  ${c.title}`);
  let error = null;
  try { await c.run(ctx); } catch (e) { error = e.message; }
  const pass = !error && ctx.passed;
  const rec = { id: c.id, title: c.title, phase: c.phase, pass, error, seconds: +((Date.now() - t0) / 1000).toFixed(1), eventId: ctx.eventId, runId: ctx.runId, checks: ctx.checks, replies: ctx.replies, notes: ctx.notes };
  results.push(rec);
  log(`${pass ? '✔ PASS' : '✘ FAIL'}  ${c.id}  (${rec.seconds}s, ${ctx.checks.filter((x) => x.pass).length}/${ctx.checks.length} checks)${error ? '  ERROR: ' + error : ''}`);
  for (const k of ctx.checks.filter((x) => !x.pass)) log(`     - ${k.name}: expected ${k.expected}; actual ${k.actual}`);
  write();
}

async function pool(cases, limit) {
  let i = 0;
  await Promise.all(Array.from({ length: Math.min(limit, cases.length) }, async () => { while (i < cases.length) await runCase(cases[i++]); }));
}

async function main() {
  const ver = await api('GET', '/api/version', { timeoutMs: 20000, retries: 2 });
  if (ver.status !== 200 || !ver.json) { console.error(`Cannot read ${BASE}/api/version (HTTP ${ver.status}). Aborting.`); process.exit(3); }
  meta.version = ver.json;
  if (ver.json.email_mode !== 'log') { console.error(`Refusing to run: email_mode is "${ver.json.email_mode}", not "log". Golden tests must never send real email.`); process.exit(3); }
  log(`Golden run ${RUN} against ${BASE}\n  commit ${String(ver.json.commit).slice(0, 7)}, email_mode=log, llm=${ver.json.llm}, time scale ${SCALE}, ${selected.length} case(s)\n`);
  if (!selected.length) { console.error('No cases selected.'); process.exit(3); }
  const by = (p) => selected.filter((c) => c.phase === p && !doneIds.has(c.id));
  if (doneIds.size) log(`Resuming ${RUN}: ${doneIds.size} case(s) already saved (${[...doneIds].join(', ')}), running the rest.\n`);
  await pool(by('validation'), 6);
  await pool(by('lifecycle'), 4);
  await pool(by('nl'), 1);
  const { summary, base } = write();
  log(`\n${summary.passed}/${summary.planned} passed${meta.partial ? ' (PARTIAL selection: not a full golden run)' : ''}${SCALE !== 1 ? ' (time-scaled run)' : ''}`);
  log(`Replies read by source: ${JSON.stringify(summary.replies_by_source)}`);
  log(`Results: ${base}.json and ${base}.md`);
  process.exit(summary.failed || !summary.complete ? 1 : meta.partial ? 2 : 0);
}
main().catch((e) => { console.error('golden harness crashed:', e); process.exit(3); });
