import { type Db, type Row, ensureSchema } from './db';
import { allocate, type AllocInput, type GuestStatus } from './allocate';
import { buildFinalReport } from './report';
import { classifyReply, classifyRules, MIN_CALL_MS, type Classification, type ClassifyOpts } from './classify';
import { deliverEmail, emailMode, type Deliver, type Outgoing } from './email';
import { foldReplies, type ReplyRec } from './fold';
import { parseWorkbook, type EventInfo, type GuestInfo } from './validate';
import { isLiveHost, isLiveRun, liveMaxGuests, recipientBlocked, LIVE_MAX_RUNS_PER_HOST_DAY, LIVE_MAX_PROBLEM_MAILS_PER_HOST_DAY } from './live';
import * as T from './templates';
import { pollInbox } from './inbox';

export interface Deps {
  deliver: Deliver;
  classify: (text: string, opts?: ClassifyOpts) => Promise<Classification>;
}
export const defaultDeps: Deps = { deliver: deliverEmail, classify: classifyReply };

const MAX_REMINDERS = 2;
const MAX_ATTEMPTS = 3; // outbound delivery attempts per email
const GMAIL_DAILY_CAP = 450; // a personal Gmail account allows about 500 recipients a day; guest mail waits for tomorrow rather than failing, host mail is always allowed
const HOST_KINDS = ['final', 'escalation']; // a bad-file notice counts towards the cap: any uploader can trigger one, so it cannot be exempt
const MAX_REVIEWS = 4; // second-look attempts per fallback-read reply
const RETRY_STEP_S = 15; // a failed email waits attempts x 15 s before its next attempt
const STUCK_S = 120; // an email "sending" for longer than this is assumed to belong to a crashed request
const REPLY_BUDGET_MS = 14_000;
const REVIEW_BUDGET_MS = 10_000;
const COUNTED = `'received','needs_review','reviewed','review_failed','review_expired'`;
const PENDING_READ_STALE_S = 60; // a reserved reply nobody has finished reading for this long is recovered
const CLOSE_RESERVE_MS = 2_000; // closing a run needs this much time left, otherwise it waits for the next tick
const HOME_BUDGET_MS = 8_000;
const VIEW_BUDGET_MS = 25_000;
const TICK_BUDGET_MS = 40_000;

/** One shared deadline (absolute epoch ms) is passed down to all nested work. */
export interface RunOpts { deadline?: number }
const left = (deadline?: number) => (deadline === undefined ? Infinity : deadline - Date.now());

const d = (x: unknown): Date | null => (x == null ? null : x instanceof Date ? x : new Date(String(x)));
const minutes = (n: number) => n * 60_000;
const iso = (x: Date) => x.toISOString();


/* ================= outbox: queue, deliver with bounded retries, cancel what went stale ================= */

/** Queue emails in one statement. Kinds that must be sent once (clarify, waitlist, escalation, final) ignore duplicates. Returns the new row ids. */
async function enqueue(db: Db, msgs: Outgoing[]): Promise<number[]> {
  if (!msgs.length) return [];
  const params: unknown[] = [];
  const tuples = msgs.map((m, i) => {
    const b = i * 6;
    params.push(m.runId, m.guestId ?? null, m.kind, m.to, m.subject, m.body);
    return `($${b + 1},$${b + 2},'out',$${b + 3},$${b + 4},$${b + 5},$${b + 6},'queued',0)`;
  });
  const rows = await db.query(
    `INSERT INTO emails (run_id, guest_id, direction, kind, to_addr, subject, body, status, attempts) VALUES ${tuples.join(',')} ON CONFLICT DO NOTHING RETURNING id`,
    params,
  );
  return rows.map((r) => Number(r.id));
}

// An email is stale when sending it would be wrong now. Used both to cancel queued/failed rows and, atomically, at claim time.
const STALE = `(
  (e.kind IN ('invite','reminder','clarify','waitlist','ack','late') AND EXISTS (SELECT 1 FROM guests g WHERE g.run_id=e.run_id AND g.guest_id=e.guest_id AND g.status='optout'))
  OR (e.kind = 'reminder' AND EXISTS (SELECT 1 FROM guests g WHERE g.run_id=e.run_id AND g.guest_id=e.guest_id AND g.status <> 'pending'))
  OR (e.kind = 'clarify' AND EXISTS (SELECT 1 FROM guests g WHERE g.run_id=e.run_id AND g.guest_id=e.guest_id AND g.status <> 'unclear'))
  OR (e.kind IN ('invite','reminder','clarify','ack') AND EXISTS (SELECT 1 FROM runs r WHERE r.id=e.run_id AND r.status <> 'open')) )`;
const STALE_REASON = `CASE
  WHEN EXISTS (SELECT 1 FROM guests g WHERE g.run_id=e.run_id AND g.guest_id=e.guest_id AND g.status='optout') THEN 'guest opted out'
  WHEN EXISTS (SELECT 1 FROM runs r WHERE r.id=e.run_id AND r.status <> 'open') THEN 'RSVP window closed'
  ELSE 'guest already answered' END`;

export interface DrainOpts { runId?: string; ids?: number[]; deadline?: number; limit?: number }

export async function drainOutbox(db: Db, deps: Deps, now: Date, opts: DrainOpts = {}) {
  const nowIso = iso(now);
  const runId = opts.runId ?? null;
  // 1. Stop what is no longer wanted: opt-outs stop all email, reminders stop once the guest answered, nothing goes after close.
  await db.query(
    `UPDATE emails e SET status='cancelled', error = ${STALE_REASON}
     WHERE e.direction='out' AND e.status IN ('queued','failed','sending') AND ($1::text IS NULL OR e.run_id=$1) AND ${STALE}`,
    [runId],
  );
  // 2. A request that died mid-send and has used all its attempts is shown as failed, not stuck forever.
  await db.query(
    `UPDATE emails SET status='failed', error='gave up: sending did not finish' WHERE direction='out' AND status='sending' AND attempts >= $2 AND claimed_at <= $1::timestamptz - make_interval(secs => $3)`,
    [nowIso, MAX_ATTEMPTS, STUCK_S],
  );
  const ids = opts.ids?.length ? opts.ids.join(',') : null;
  const rows = await db.query(
    `SELECT id, to_addr, subject, body, attempts, status, kind, (SELECT r.host_email FROM runs r WHERE r.id = emails.run_id) AS host_email FROM emails
     WHERE direction='out' AND attempts < $2 AND ($3::text IS NULL OR run_id=$3) AND ($4::text IS NULL OR id::text = ANY(string_to_array($4, ',')))
       AND ( status='queued'
          OR (status='failed' AND (claimed_at IS NULL OR claimed_at <= $1::timestamptz - make_interval(secs => attempts * $5)))
          OR (status='sending' AND claimed_at <= $1::timestamptz - make_interval(secs => $6)) )
     ORDER BY id LIMIT $7`,
    [nowIso, MAX_ATTEMPTS, runId, ids, RETRY_STEP_S, STUCK_S, opts.limit ?? 60],
  );
  const result = { sent: 0, failed: 0 };
  let batch = rows as Row[];
  let width = 5;
  if (emailMode() === 'gmail') {
    width = 2; // Gmail allows about 2.5 sends a second
    const used = Number((await db.query(`SELECT count(*)::int AS n FROM emails WHERE direction='out' AND status='sent' AND created_at > $1::timestamptz - interval '24 hours'`, [nowIso]))[0]?.n ?? 0);
    let room = Math.max(0, GMAIL_DAILY_CAP - used);
    batch = rows.filter((m) => { if (HOST_KINDS.includes(String(m.kind))) return true; if (room > 0) { room--; return true; } return false; });
  }
  const work = async (m: Row) => {
    // The claim itself re-checks that the email is still wanted, so a reply that lands after selection stops the send.
    const claimed = await db.query(
      `UPDATE emails e SET status='sending', attempts = attempts + 1, claimed_at = $2::timestamptz WHERE e.id=$1 AND e.status=$3 AND e.attempts=$4 AND NOT ${STALE} RETURNING e.id`,
      [m.id, nowIso, m.status, m.attempts],
    );
    if (!claimed.length) {
      await db.query(`UPDATE emails e SET status='cancelled', error = ${STALE_REASON} WHERE e.id=$1 AND e.status IN ('queued','failed','sending') AND ${STALE}`, [m.id]);
      return; // cancelled as stale, or another request has it
    }
    let res: { status: string; error: string | null };
    try { res = await deps.deliver({ id: Number(m.id), to: m.to_addr, subject: m.subject, body: m.body, host: m.host_email ?? (m.kind === 'problem' ? m.to_addr : null), attempts: Number(m.attempts) + 1 }); } catch (e) { res = { status: 'failed', error: String(e).slice(0, 200) }; }
    await db.query(`UPDATE emails SET status=$2, error=$3 WHERE id=$1 AND status='sending'`, [m.id, res.status === 'failed' ? 'failed' : res.status, res.error]);
    if (res.status === 'failed') result.failed++; else result.sent++;
  };
  for (let i = 0; i < batch.length; i += width) {
    if (opts.deadline && Date.now() > opts.deadline) break;
    await Promise.all(batch.slice(i, i + width).map(work));
  }
  return result;
}

/* ================= start a run ================= */

export async function startRun(db: Db, event: EventInfo, guests: GuestInfo[], now: Date, deps: Deps = defaultDeps): Promise<string> {
  await ensureSchema(db);
  const runId = 'run_' + crypto.randomUUID().replace(/-/g, '').slice(0, 12);
  const closes = new Date(now.getTime() + minutes(event.rsvp_window_minutes));
  await db.query(
    `INSERT INTO runs (id, event_id, event_name, capacity, host_email, reminder_gap_minutes, rsvp_window_minutes, status, started_at, closes_at)
     VALUES ($1,$2,$3,$4,$5,$6,$7,'open',$8,$9)`,
    [runId, event.event_id, event.event_name, event.venue_capacity, event.host_email, event.reminder_gap_minutes, event.rsvp_window_minutes, iso(now), iso(closes)],
  );
  const params: unknown[] = [];
  const tuples = guests.map((g, i) => {
    const b = i * 7;
    params.push(runId, g.guest_id, i, g.name, g.email, g.vip, iso(now));
    return `($${b + 1},$${b + 2},$${b + 3},$${b + 4},$${b + 5},$${b + 6},$${b + 7})`;
  });
  await db.query(`INSERT INTO guests (run_id, guest_id, position, name, email, vip, first_email_at) VALUES ${tuples.join(',')}`, params);
  const ids = await enqueue(db, guests.map((g) => ({
    runId,
    guestId: g.guest_id,
    kind: 'invite',
    to: g.email,
    subject: `[${event.event_id}] Please RSVP: ${event.event_name}`,
    body: T.inviteBody({ name: g.name, eventName: event.event_name, windowMinutes: event.rsvp_window_minutes }),
  })));
  await drainOutbox(db, deps, now, { ids, deadline: Date.now() + 30_000, limit: ids.length });
  return runId;
}

/* ================= upload entry point ================= */

export interface UploadResult {
  httpStatus: number;
  body: Record<string, unknown>;
}

export async function handleUpload(db: Db, buf: Buffer, filename: string, now: Date, deps: Deps = defaultDeps): Promise<UploadResult> {
  await ensureSchema(db);
  const mode = emailMode();
  const recent = await db.query(`SELECT count(*)::int AS n FROM runs WHERE created_at > $1::timestamptz`, [iso(new Date(now.getTime() - 10 * 60_000))]);
  if (Number(recent[0]?.n ?? 0) >= 60) {
    return { httpStatus: 429, body: { ok: false, errors: ['Too many uploads in the last 10 minutes. Please wait and try again.'] } };
  }
  const parsed = parseWorkbook(buf, filename);
  const day = iso(new Date(now.getTime() - 24 * 3600_000));
  let errors: string[] = parsed.ok ? [] : parsed.errors;
  // Live events send from the connected mailbox, so what one upload can ask of it is limited (see lib/live.ts).
  if (parsed.ok && parsed.event && parsed.guests && isLiveHost(parsed.event.host_email)) {
    const host = String(parsed.event.host_email).trim().toLowerCase();
    const realGuests = new Set(parsed.guests.map((g) => String(g.email).trim().toLowerCase()).filter((e) => !recipientBlocked(e))).size;
    if (realGuests > liveMaxGuests()) {
      errors = [`Live email events support up to ${liveMaxGuests()} real guest addresses; this file has ${realGuests}. Use fewer guests, or example.com addresses to run a simulation.`];
    } else {
      const today = await db.query(`SELECT count(*)::int AS n FROM runs WHERE lower(host_email)=$1 AND created_at > $2::timestamptz`, [host, day]);
      if (Number(today[0]?.n ?? 0) >= LIVE_MAX_RUNS_PER_HOST_DAY) {
        return { httpStatus: 429, body: { ok: false, errors: [`This host address has already started ${LIVE_MAX_RUNS_PER_HOST_DAY} live events in the last 24 hours. Please try again tomorrow.`], host_notified: false, guests_emailed: 0, email_mode: mode, live: true } };
      }
    }
  }
  if (errors.length || !parsed.ok || !parsed.event || !parsed.guests) {
    const hostEmail = parsed.hostEmail ?? parsed.event?.host_email;
    const eventId = parsed.eventId ?? parsed.event?.event_id;
    let hostNotified = false;
    if (hostEmail) {
      let throttled = false;
      if (isLiveHost(hostEmail)) {
        const sent = await db.query(`SELECT count(*)::int AS n FROM emails WHERE kind='problem' AND direction='out' AND lower(to_addr)=lower($1) AND created_at > $2::timestamptz`, [hostEmail, day]);
        throttled = Number(sent[0]?.n ?? 0) >= LIVE_MAX_PROBLEM_MAILS_PER_HOST_DAY;
      }
      if (!throttled) {
        const tag = eventId ? `[${eventId}] ` : '';
        const ids = await enqueue(db, [{ runId: null, kind: 'problem', to: hostEmail, subject: `${tag}Problem with your guest list file`, body: T.problemBody({ errors }) }]);
        await drainOutbox(db, deps, now, { ids });
        hostNotified = true;
      }
    }
    return { httpStatus: 400, body: { ok: false, errors, host_notified: hostNotified, guests_emailed: 0, email_mode: mode, live: isLiveHost(hostEmail) } };
  }
  if (!parsed.event || !parsed.guests) return { httpStatus: 400, body: { ok: false, errors: ['The file could not be read.'], host_notified: false, guests_emailed: 0, email_mode: mode, live: false } };
  const runId = await startRun(db, parsed.event, parsed.guests, now, deps);
  return {
    httpStatus: 200,
    body: {
      ok: true,
      run_id: runId,
      event_id: parsed.event.event_id,
      guests: parsed.guests.length,
      closes_at: iso(new Date(now.getTime() + minutes(parsed.event.rsvp_window_minutes))),
      email_mode: mode,
      live: isLiveHost(parsed.event.host_email),
      status_url: `/api/runs/${runId}`,
      page_url: `/runs/${runId}`,
    },
  };
}

/* ================= replies ================= */

export interface ReplyInput {
  runId?: string;
  eventId?: string;
  guestId?: string;
  from?: string;
  body: string;
  /** When the message really arrived (a mailbox poll can be minutes later). A reply that arrived before the window closed counts. */
  arrivedAt?: Date;
}

async function findRun(db: Db, r: { runId?: string; eventId?: string }): Promise<Row | null> {
  if (r.runId) {
    const rows = await db.query(`SELECT * FROM runs WHERE id = $1`, [r.runId]);
    return rows[0] ?? null;
  }
  if (r.eventId) {
    const rows = await db.query(`SELECT * FROM runs WHERE lower(event_id) = lower($1) ORDER BY created_at DESC LIMIT 1`, [r.eventId]);
    return rows[0] ?? null;
  }
  return null;
}

async function recordTrace(db: Db, runId: string, emailId: number, name: string, t: Classification['trace']) {
  if (!t) return;
  try {
    await db.query(`INSERT INTO traces (run_id, email_id, name, status, http_status, error) VALUES ($1,$2,$3,$4,$5,$6)`, [runId, emailId, name, t.status, t.http ?? null, t.error ?? null]);
  } catch { /* best effort; never block a reply */ }
}

/**
 * Guest state is recomputed from the full ordered reply history (arrival order = row id, fixed BEFORE the model is called),
 * starting from the pre-upgrade baseline for databases that came from v1. It is written only if
 *  (a) the run is still open (row lock: closing cannot interleave),
 *  (b) no newer computation has already been written (monotonic revision), and
 *  (c) the guest has not opted out: an opt-out is permanent (optout_at), whatever any reply row says later.
 */
async function recomputeGuest(db: Db, runId: string, guestId: string): Promise<{ written: boolean; runClosed: boolean }> {
  const rows = await db.query(
    `SELECT id, rev, intent, plus_ones, dietary, received_at FROM emails WHERE run_id=$1 AND guest_id=$2 AND direction='in' AND intent IS NOT NULL AND status IN (${COUNTED}) ORDER BY id`,
    [runId, guestId],
  );
  if (!rows.length) return { written: false, runClosed: false };
  const g = (await db.query(`SELECT baseline_status, baseline_plus_ones, baseline_dietary, baseline_replied_at FROM guests WHERE run_id=$1 AND guest_id=$2`, [runId, guestId]))[0];
  if (!g) return { written: false, runClosed: false };
  const parseDiet = (x: unknown): string[] => { try { return JSON.parse(String(x || '[]')); } catch { return []; } };
  const baseline = g.baseline_status && g.baseline_status !== 'pending'
    ? { status: g.baseline_status, plus_ones: Number(g.baseline_plus_ones) || 0, dietary: parseDiet(g.baseline_dietary), replied_at: d(g.baseline_replied_at) }
    : undefined;
  const recs: ReplyRec[] = rows.map((r) => ({ id: Number(r.id), rev: Number(r.rev), intent: r.intent, plus_ones: Number(r.plus_ones) || 0, dietary: parseDiet(r.dietary), received_at: d(r.received_at) ?? new Date(0) }));
  const s = foldReplies(recs, baseline);
  const maxRev = Math.max(...recs.map((x) => x.rev));
  const upd = await db.query(
    `WITH r AS (SELECT id FROM runs WHERE id=$1 AND status='open' FOR SHARE)
     UPDATE guests SET
       status    = CASE WHEN optout_at IS NOT NULL THEN 'optout' ELSE $3 END,
       plus_ones = CASE WHEN optout_at IS NOT NULL THEN 0 ELSE $4 END,
       dietary   = CASE WHEN optout_at IS NOT NULL THEN '[]' ELSE $5 END,
       replied_at = CASE WHEN optout_at IS NOT NULL THEN replied_at ELSE $6::timestamptz END,
       optout_at = CASE WHEN $3::text = 'optout' THEN COALESCE(optout_at, $8::timestamptz) ELSE optout_at END,
       applied_rev = $7
     WHERE run_id=$1 AND guest_id=$2 AND applied_rev <= $7 AND EXISTS (SELECT 1 FROM r) RETURNING guest_id`,
    [runId, guestId, s.status, s.plus_ones, JSON.stringify(s.dietary), s.replied_at ? iso(s.replied_at) : null, maxRev, iso(new Date())],
  );
  if (upd.length) return { written: true, runClosed: false };
  const run = (await db.query(`SELECT status FROM runs WHERE id=$1`, [runId]))[0];
  return { written: false, runClosed: !run || run.status !== 'open' };
}

/** A guest whose answer is unclear gets exactly one clarifying email. Unique per guest, so it can be retried but never duplicated or lost. */
async function ensureClarification(db: Db, deps: Deps, runId: string, guestId: string, now: Date) {
  const g = (await db.query(`SELECT g.status, g.name, g.email, r.event_id, r.event_name, r.closes_at, r.status AS run_status FROM guests g JOIN runs r ON r.id=g.run_id WHERE g.run_id=$1 AND g.guest_id=$2`, [runId, guestId]))[0];
  if (!g || g.status !== 'unclear' || g.run_status !== 'open') return;
  const ids = await enqueue(db, [{
    runId, guestId, kind: 'clarify', to: g.email,
    subject: `[${g.event_id}] Quick check on your RSVP`,
    body: T.clarifyBody({ name: g.name, eventName: g.event_name, minutesLeft: (new Date(String(g.closes_at)).getTime() - now.getTime()) / 60_000 }),
  }]);
  if (ids.length) await drainOutbox(db, deps, now, { ids });
}

export async function handleReply(db: Db, input: ReplyInput, now: Date, deps: Deps = defaultDeps, opts: RunOpts = {}) {
  await ensureSchema(db);
  const body = String(input.body ?? '').slice(0, 4000);
  const run = await findRun(db, input);
  if (!run) return { ok: false, code: 404, error: 'No event found for this reply. Give run_id or event_id.' };

  let guest: Row | undefined;
  if (input.guestId) {
    guest = (await db.query(`SELECT * FROM guests WHERE run_id=$1 AND lower(guest_id)=lower($2)`, [run.id, input.guestId]))[0];
  } else if (input.from) {
    const rows = await db.query(`SELECT * FROM guests WHERE run_id=$1 AND lower(email)=lower($2) ORDER BY position`, [run.id, input.from.trim()]);
    guest = rows.find((g) => g.status === 'pending' || g.status === 'unclear') ?? rows[0];
  }
  if (!guest) return { ok: false, code: 404, error: 'No guest in this event matches that guest_id or email.' };
  const gid = guest.guest_id as string;

  const log = async (status: string) => {
    const rows = await db.query(
      `INSERT INTO emails (run_id, guest_id, direction, kind, to_addr, subject, body, status, received_at) VALUES ($1,$2,'in','reply',$3,$4,$5,$6,$7::timestamptz) RETURNING id`,
      [run.id, gid, guest!.email, `[${run.event_id}] Reply from ${gid}`, body, status, iso(now)],
    );
    return Number(rows[0].id);
  };

  if (run.status !== 'open' || (input.arrivedAt ?? now).getTime() >= d(run.closes_at)!.getTime()) {
    await log('ignored_window_closed');
    if (isLiveRun(run) && body.trim() && guest.status !== 'declined' && guest.status !== 'optout') {
      const ids = await enqueue(db, [{ runId: run.id, guestId: gid, kind: 'late', to: guest.email, subject: `[${run.event_id}] Your reply to ${run.event_name}`, body: T.lateBody({ name: guest.name, eventName: run.event_name, hostEmail: run.host_email }) }]);
      if (ids.length) await drainOutbox(db, deps, now, { ids });
    }
    return { ok: true, accepted: false, reason: 'The RSVP window has closed. This reply was recorded but not counted.', guest_id: gid };
  }
  if (guest.status === 'optout') {
    await log('ignored_opted_out');
    return { ok: true, accepted: false, reason: 'This guest asked not to be contacted.', guest_id: gid };
  }

  // The same text arriving twice within minutes is a double delivery, not a second answer (a repeated "maybe" must not become a decline).
  const norm = body.toLowerCase().replace(/\s+/g, ' ').trim();
  const prev = await db.query(`SELECT body FROM emails WHERE run_id=$1 AND guest_id=$2 AND direction='in' AND status IN (${COUNTED}) AND received_at > $3::timestamptz - interval '5 minutes' ORDER BY id DESC LIMIT 1`, [run.id, gid, iso(now)]);
  if (prev.length && String(prev[0].body ?? '').toLowerCase().replace(/\s+/g, ' ').trim() === norm) {
    await log('ignored_duplicate');
    return { ok: true, accepted: false, reason: 'This is the same reply as the one just before it, so it was counted once.', guest_id: gid };
  }

  // Reserve the reply BEFORE the slow model call. Its row id fixes its place in arrival order, so a slow older reply can
  // never overtake a newer one, and a crash leaves a visible pending row that the second-look loop recovers.
  const emailId = await log('pending_read');
  const cls = await deps.classify(body, { budgetMs: Math.max(0, Math.min(REPLY_BUDGET_MS, left(opts.deadline))) });
  // Feedback loop: the language model was expected but the rules answered instead. Queue a second look, with a polite delay.
  const needsReview = cls.source === 'rules' && !!cls.note;
  const nextReview = needsReview ? new Date(now.getTime() + Math.max(15, cls.retry_after_s ?? 30) * 1000) : null;
  const filled = await db.query(
    `UPDATE emails SET status=$2, intent=$3, plus_ones=$4, dietary=$5, source=$6, model=$7, note=$8, next_review_at=$9::timestamptz, rev=nextval('email_rev_seq')
     WHERE id=$1 AND status='pending_read' RETURNING id`,
    [emailId, needsReview ? 'needs_review' : 'received', cls.intent, cls.plus_ones, JSON.stringify(cls.dietary), cls.source, cls.model ?? null, cls.note ?? null, nextReview ? iso(nextReview) : null],
  );
  if (!filled.length) {
    // Another worker finished this reply while we waited (the close-time recovery counted it with the rules).
    const row = (await db.query(`SELECT status, intent, plus_ones, dietary, source FROM emails WHERE id=$1`, [emailId]))[0];
    if (row && ['received', 'needs_review', 'reviewed', 'review_expired'].includes(row.status)) {
      let dietary: string[] = []; try { dietary = JSON.parse(row.dietary || '[]'); } catch { /* keep empty */ }
      return { ok: true, accepted: true, guest_id: gid, interpreted_as: row.intent, plus_ones: Number(row.plus_ones) || 0, dietary, source: row.source, llm_note: 'The reader was slow, so the fallback rules read this reply. It arrived in time and counts.' };
    }
    return { ok: true, accepted: false, reason: 'The RSVP window closed at the same moment this reply arrived, so it was recorded but not counted.', guest_id: gid };
  }
  await recordTrace(db, run.id, emailId, cls.source === 'gemini' ? 'classify-reply' : 'classify-reply-fallback', cls.trace);

  const res = await recomputeGuest(db, run.id, gid);
  if (res.runClosed) {
    await db.query(`UPDATE emails SET status='ignored_window_closed' WHERE id=$1`, [emailId]);
    return { ok: true, accepted: false, reason: 'The RSVP window closed at the same moment this reply arrived, so it was recorded but not counted.', guest_id: gid };
  }
  await ensureClarification(db, deps, run.id, gid, now);
  try { await ensureAcks(db, deps, run.id, now); } catch (e) { console.error('ack failed', e); }
  return {
    ok: true,
    accepted: true,
    guest_id: gid,
    interpreted_as: cls.intent,
    plus_ones: cls.plus_ones,
    dietary: cls.dietary,
    source: cls.source,
    ...(cls.model ? { model: cls.model } : {}),
    ...(cls.note ? { llm_note: cls.note } : {}),
    ...(cls.retry_after_s ? { retry_after_s: cls.retry_after_s } : {}),
    ...(needsReview ? { review: 'pending' } : {}),
  };
}

/**
 * Live events: a guest whose latest accepted reply says yes gets one immediate acknowledgement (a guest who said no is not written to again), whatever read it (language
 * model or fallback rules) and whatever state the second look is in. Exactly one per reply (unique on the reply id), so it is safe
 * to call from the reply path and from every tick: a missed one is simply made up on the next call.
 */
export async function ensureAcks(db: Db, deps: Deps, runId: string, now: Date) {
  const run = (await db.query(`SELECT * FROM runs WHERE id=$1`, [runId]))[0];
  if (!run || run.status !== 'open' || !isLiveRun(run)) return;
  const rows = await db.query(
    `SELECT DISTINCT ON (e.guest_id) e.id, e.guest_id, e.plus_ones, g.name, g.email, g.status, g.plus_ones AS g_plus, g.dietary AS g_diet
       FROM emails e JOIN guests g ON g.run_id=e.run_id AND g.guest_id=e.guest_id
      WHERE e.run_id=$1 AND e.direction='in' AND e.intent IS NOT NULL AND e.status IN (${COUNTED})
      ORDER BY e.guest_id, e.id DESC`,
    [runId],
  );
  const mins = (new Date(String(run.closes_at)).getTime() - now.getTime()) / 60_000;
  const todo = rows.filter((r) => r.status === 'coming'); // a guest who declined is never emailed again, so a decline gets no acknowledgement
  if (!todo.length) return;
  const params: unknown[] = [];
  const tuples = todo.map((r, i) => {
    let diet: string[] = []; try { diet = JSON.parse(r.g_diet || '[]'); } catch { /* none */ }
    const body = T.ackBody({ name: r.name, eventName: run.event_name, coming: true, seats: 1 + (Number(r.g_plus) || 0), dietary: diet, minutesLeft: mins });
    const b = i * 6;
    params.push(runId, r.guest_id, r.email, `[${run.event_id}] Got your RSVP: ${run.event_name}`, body, r.id);
    return `($${b + 1},$${b + 2},'out','ack',$${b + 3},$${b + 4},$${b + 5},'queued',0,$${b + 6})`;
  });
  const ins = await db.query(
    `INSERT INTO emails (run_id, guest_id, direction, kind, to_addr, subject, body, status, attempts, ack_for) VALUES ${tuples.join(',')} ON CONFLICT DO NOTHING RETURNING id`,
    params,
  );
  if (ins.length) await drainOutbox(db, deps, now, { runId, ids: ins.map((x) => Number(x.id)) });
}

/* ================= second look at fallback-read replies, and recovery of unfinished reads ================= */

export interface ReviewOpts extends RunOpts { runId?: string; limit?: number; /** ignore backoff (used by the final pass at close) */ force?: boolean }

/**
 * Handles two kinds of work: replies the model could not read (needs_review) and replies reserved but never finished
 * (pending_read, e.g. the request died). The new reading is stored on the reply and the guest is recomputed from history,
 * so it can never override a newer reply, un-opt-out a guest, or touch a closed run. Stops when the shared deadline is
 * too close to start another model call; the rest stays queued for the next tick.
 */
export async function reviewFlaggedReplies(db: Db, now: Date, deps: Deps = defaultDeps, opts: ReviewOpts = {}) {
  const rows = await db.query(
    `SELECT e.id, e.run_id, e.guest_id, e.body, e.review_attempts, e.status FROM emails e JOIN runs r ON r.id = e.run_id
     WHERE e.direction='in' AND r.status='open' AND ($2::text IS NULL OR e.run_id=$2) AND e.intent IS DISTINCT FROM 'opt_out'
       AND ( (e.status='needs_review' AND ($3::boolean OR e.next_review_at IS NULL OR e.next_review_at <= $1::timestamptz))
          OR (e.status='pending_read' AND e.received_at <= $1::timestamptz - make_interval(secs => $5)) )
     ORDER BY e.id LIMIT $4`,
    [iso(now), opts.runId ?? null, !!opts.force, opts.limit ?? 10, PENDING_READ_STALE_S],
  );
  let changed = 0;
  for (const m of rows) {
    const budget = Math.min(REVIEW_BUDGET_MS, left(opts.deadline));
    if (budget < MIN_CALL_MS) break; // not enough time for a model call: leave the rest queued for the next tick
    const attempt = Number(m.review_attempts) + 1;
    const backoffS = Math.min(300, 30 * 2 ** attempt);
    const claimed = await db.query(
      `UPDATE emails SET review_attempts=$3, next_review_at=$2::timestamptz WHERE id=$1 AND status=$5 AND review_attempts=$4 RETURNING id`,
      [m.id, iso(new Date(now.getTime() + backoffS * 1000)), attempt, m.review_attempts, m.status],
    );
    if (!claimed.length) continue;
    const cls = await deps.classify(m.body, { budgetMs: budget });
    await recordTrace(db, m.run_id, Number(m.id), cls.source === 'gemini' ? 'review-reply' : 'review-reply-fallback', cls.trace);
    const wasPending = m.status === 'pending_read';
    if (cls.source !== 'gemini' && !wasPending) {
      const wait = Math.max(backoffS, cls.retry_after_s ?? 0);
      await db.query(
        `UPDATE emails SET note=$2, next_review_at=$3::timestamptz, status = CASE WHEN $4 >= ${MAX_REVIEWS} THEN 'review_failed' ELSE status END WHERE id=$1 AND status='needs_review'`,
        [m.id, cls.note ?? 'language model unavailable', iso(new Date(now.getTime() + wait * 1000)), attempt],
      );
      continue;
    }
    // A recovered reply that only fallback rules could read still counts (as it would have live), flagged for another look.
    const flag = cls.source === 'rules' && !!cls.note;
    const nextStatus = wasPending ? (flag ? 'needs_review' : 'received') : 'reviewed';
    const upd = await db.query(
      `UPDATE emails SET intent=$2, plus_ones=$3, dietary=$4, source=$5, model=$6, note=$7, status=$8, next_review_at=$9::timestamptz, rev=nextval('email_rev_seq')
       WHERE id=$1 AND status=$10 AND intent IS DISTINCT FROM 'opt_out' RETURNING id`,
      [m.id, cls.intent, cls.plus_ones, JSON.stringify(cls.dietary), cls.source, cls.model ?? null, flag ? cls.note ?? null : null, nextStatus, flag ? iso(new Date(now.getTime() + Math.max(backoffS, cls.retry_after_s ?? 0) * 1000)) : null, m.status],
    );
    if (!upd.length) continue;
    const res = await recomputeGuest(db, m.run_id, m.guest_id);
    if (res.written) { changed++; await ensureClarification(db, deps, m.run_id, m.guest_id, now); }
  }
  return changed;
}

/* ================= closing a run ================= */

/** Idempotent: safe to run again after a crash. Computes seats, then queues waitlist, escalation and final emails in ONE statement. */
export async function finalizeRun(db: Db, run: Row, now: Date, deps: Deps = defaultDeps, opts: RunOpts = {}) {
  const rows = await db.query(`SELECT * FROM guests WHERE run_id=$1 ORDER BY position`, [run.id]);
  const inputs: AllocInput[] = rows.map((g) => ({
    guest_id: g.guest_id,
    position: g.position,
    vip: !!g.vip,
    status: (g.status === 'unclear' ? 'unclear_final' : g.status) as GuestStatus,
    plus_ones: g.plus_ones,
    replied_at: d(g.replied_at),
  }));
  const result = allocate(inputs, run.capacity);
  await db.query(
    `UPDATE guests g SET final_status=v.s, final_seats=v.n
     FROM (SELECT unnest($2::text[]) AS gid, unnest($3::text[]) AS s, unnest($4::int[]) AS n) v WHERE g.run_id=$1 AND g.guest_id=v.gid`,
    [run.id, result.map((r) => r.guest_id), result.map((r) => r.status), result.map((r) => r.seats)],
  );
  const byId = new Map(rows.map((g) => [g.guest_id as string, g]));
  const msgs: Outgoing[] = [];
  for (const r of result.filter((x) => x.status === 'WAITLISTED')) {
    const g = byId.get(r.guest_id)!;
    msgs.push({
      runId: run.id, guestId: g.guest_id, kind: 'waitlist', to: g.email,
      subject: `[${run.event_id}] You are on the waitlist`,
      body: T.waitlistBody({ name: g.name, eventName: run.event_name, rank: r.waitlist_rank ?? 0, party: 1 + Math.max(0, Number(g.plus_ones) || 0) }),
    });
  }
  // Live events only: every guest who answered hears the outcome from the host's own mailbox. (Simulated events keep the original, smaller set.)
  if (isLiveRun(run)) {
    const outcome = new Map(result.map((r) => [r.guest_id, r]));
    for (const g of rows) {
      const r = outcome.get(g.guest_id as string);
      if (!r || g.status === 'optout') continue;
      if (r.status === 'ATTENDING') {
        let diet: string[] = []; try { diet = JSON.parse(g.dietary || '[]'); } catch { /* none */ }
        msgs.push({
          runId: run.id, guestId: g.guest_id, kind: 'confirmed', to: g.email,
          subject: `[${run.event_id}] You are confirmed: ${run.event_name}`,
          body: T.confirmedBody({ name: g.name, eventName: run.event_name, seats: r.seats, dietary: diet }),
        });
      } else if (r.status === 'DECLINED' && g.status !== 'declined') { // a guest who declined is never emailed again; one we could not read is told so
        msgs.push({
          runId: run.id, guestId: g.guest_id, kind: 'not_attending', to: g.email,
          subject: `[${run.event_id}] Your RSVP for ${run.event_name}`,
          body: T.notAttendingBody({ name: g.name, eventName: run.event_name, kind: g.status === 'declined' ? 'declined' : 'unclear', hostEmail: run.host_email }),
        });
      }
    }
  }
  // VIPs who never replied: tell the host straight away (it is the host's call).
  for (const g of rows) {
    if (g.vip && g.status === 'pending') {
      msgs.push({
        runId: run.id, guestId: g.guest_id, kind: 'escalation', to: run.host_email,
        subject: `[${run.event_id}] ESCALATION [${g.guest_id}]`,
        body: T.escalationBody({ eventName: run.event_name, guestName: g.name, guestId: g.guest_id, guestEmail: g.email }),
      });
    }
  }
  const dietary = new Map<string, string[]>();
  for (const g of rows) {
    try { dietary.set(g.guest_id, JSON.parse(g.dietary || '[]')); } catch { dietary.set(g.guest_id, []); }
  }
  const report = buildFinalReport(run.event_id, result, dietary);
  let finalBody = report.body;
  if (isLiveRun(run)) {
    // Same structured lines as always, with a courteous summary around them.
    const count = (st: string) => result.filter((x) => x.status === st).length;
    finalBody = T.finalLiveBody({ eventName: run.event_name, total: report.total, capacity: Number(run.capacity), attending: count('ATTENDING'), waitlisted: count('WAITLISTED'), declined: count('DECLINED'), noReply: count('NO_REPLY'), guests: result.length, structured: report.body });
  }
  msgs.push({ runId: run.id, kind: 'final', to: run.host_email, subject: report.subject, body: finalBody });
  await enqueue(db, msgs);
  // Replies still waiting for a second look can no longer change anything: say so instead of leaving them pending.
  await db.query(`UPDATE emails SET status='review_expired' WHERE run_id=$1 AND direction='in' AND status='needs_review'`, [run.id]);
  // A reply still being read at close is not counted (the window had closed); it is shown as ignored, never left pending.
  await db.query(`UPDATE emails SET status='ignored_window_closed' WHERE run_id=$1 AND direction='in' AND status='pending_read'`, [run.id]);
  await drainOutbox(db, deps, now, { runId: run.id, deadline: opts.deadline ?? Date.now() + 30_000 });
}

export async function closeRun(db: Db, run: Row, now: Date, deps: Deps = defaultDeps, opts: RunOpts = {}) {
  // Product rule: a reply that ARRIVED in time counts. Closing refuses while one is still being read (fresh pending_read row).
  const claimed = await db.query(
    `UPDATE runs SET status='closed', closed_at=$2::timestamptz WHERE id=$1 AND status='open'
       AND NOT EXISTS (SELECT 1 FROM emails e WHERE e.run_id=runs.id AND e.direction='in' AND e.status='pending_read' AND e.received_at > $2::timestamptz - make_interval(secs => $3))
     RETURNING id`,
    [run.id, iso(now), PENDING_READ_STALE_S],
  );
  if (!claimed.length) return false; // another request already closed it, or an on-time reply is still being read
  await finalizeRun(db, run, now, deps, opts);
  return true;
}

/* ================= time-driven work ================= */

async function readsInFlight(db: Db, runId: string, now: Date): Promise<boolean> {
  const r = await db.query(
    `SELECT 1 FROM emails WHERE run_id=$1 AND direction='in' AND status='pending_read' AND received_at > $2::timestamptz - make_interval(secs => $3) LIMIT 1`,
    [runId, iso(now), PENDING_READ_STALE_S],
  );
  return r.length > 0;
}

/** At close: every reply that arrived in time but was never read gets the deterministic rules reading, so it counts. */
async function resolveUnreadWithRules(db: Db, runId: string, now: Date) {
  const rows = await db.query(`SELECT id, guest_id, body FROM emails WHERE run_id=$1 AND direction='in' AND status='pending_read' ORDER BY id`, [runId]);
  for (const m of rows) {
    const c = classifyRules(String(m.body ?? ''));
    const upd = await db.query(
      `UPDATE emails SET status='received', intent=$2, plus_ones=$3, dietary=$4, source='rules', note=$5, rev=nextval('email_rev_seq')
       WHERE id=$1 AND status='pending_read' RETURNING id`,
      [m.id, c.intent, c.plus_ones, JSON.stringify(c.dietary), 'read by fallback rules: the reader did not answer before the window closed; the reply arrived in time so it counts'],
    );
    if (upd.length) await recomputeGuest(db, runId, m.guest_id);
  }
  void now;
}

export async function tickRun(db: Db, run: Row, now: Date, deps: Deps = defaultDeps, opts: RunOpts = {}) {
  if (run.status !== 'open') return;
  const closesAt = d(run.closes_at)!;
  if (now.getTime() >= closesAt.getTime()) {
    // Closing needs time to finish. If this request has none left, the run simply closes on the next tick.
    if (left(opts.deadline) < CLOSE_RESERVE_MS) return;
    // A reply that arrived before the deadline and is still being read decides its guest's seat: wait for it (at most PENDING_READ_STALE_S).
    if (isLiveRun(run)) { try { await pollInbox(db, now, deps, { force: true, deadline: opts.deadline === undefined ? Date.now() + 15_000 : opts.deadline - CLOSE_RESERVE_MS }); } catch { /* the close must not depend on the mailbox */ } } // last look at the mailbox: replies that arrived in time count
    if (await readsInFlight(db, run.id, now)) return;
    // One last bounded second look, so a recovered model (not a stale guess) decides the seats.
    await reviewFlaggedReplies(db, now, deps, { runId: run.id, force: true, limit: 20, deadline: opts.deadline === undefined ? Date.now() + 20_000 : opts.deadline - CLOSE_RESERVE_MS });
    await resolveUnreadWithRules(db, run.id, now); // anything still unread (no time or no model) is counted by the rules, never dropped
    await closeRun(db, run, now, deps, opts);
    return;
  }
  try { await ensureAcks(db, deps, run.id, now); } catch (e) { console.error('ack failed', e); }
  const gap = minutes(Number(run.reminder_gap_minutes));
  const rows = await db.query(`SELECT * FROM guests WHERE run_id=$1 AND status='pending' AND reminders_sent < $2 ORDER BY position`, [run.id, MAX_REMINDERS]);
  for (const g of rows) {
    const first = d(g.first_email_at);
    if (!first) continue;
    const due = first.getTime() + (g.reminders_sent + 1) * gap;
    if (now.getTime() < due || due >= closesAt.getTime()) continue;
    // Counting the reminder and queuing its email are ONE statement: a crash can neither lose nor double it.
    await db.query(
      `WITH c AS (UPDATE guests SET reminders_sent = reminders_sent + 1 WHERE run_id=$1 AND guest_id=$2 AND status='pending' AND reminders_sent=$3 RETURNING guest_id, name, email)
       INSERT INTO emails (run_id, guest_id, direction, kind, to_addr, subject, body, status, attempts)
       SELECT $1, guest_id, 'out', 'reminder', email, $4, $5, 'queued', 0 FROM c`,
      [
        run.id, g.guest_id, g.reminders_sent,
        `[${run.event_id}] Reminder: please RSVP for ${run.event_name}`,
        T.reminderBody({ name: g.name, eventName: run.event_name, n: g.reminders_sent + 1, minutesLeft: (closesAt.getTime() - now.getTime()) / 60_000 }),
      ],
    );
  }
  await drainOutbox(db, deps, now, { runId: run.id, deadline: opts.deadline ?? Date.now() + 20_000 });
}

export interface SettleOpts extends RunOpts { limit?: number }

/**
 * Close expired runs for pages that list runs, so they never show an expired run as open. It does NO model work:
 * a run that still has replies awaiting a read is left for the next tick, which can afford the final re-read.
 */
export async function settleExpiredRuns(db: Db, now: Date, deps: Deps = defaultDeps, opts: SettleOpts = {}) {
  await ensureSchema(db);
  const deadline = opts.deadline ?? Date.now() + HOME_BUDGET_MS;
  const runs = await db.query(
    `SELECT * FROM runs r WHERE r.status='open' AND r.closes_at <= $1::timestamptz
       AND NOT EXISTS (SELECT 1 FROM emails e WHERE e.run_id=r.id AND e.direction='in' AND e.status IN ('needs_review','pending_read'))
     ORDER BY r.closes_at LIMIT $2`,
    [iso(now), opts.limit ?? 5],
  );
  let n = 0;
  for (const run of runs) {
    if (left(deadline) < CLOSE_RESERVE_MS) break;
    try { await tickRun(db, run, now, deps, { deadline }); n++; } catch (e) { console.error('settle failed for', run.id, e); }
  }
  return n;
}

async function finishUnfinalized(db: Db, now: Date, deps: Deps, opts: RunOpts & { runId?: string } = {}) {
  const runs = await db.query(
    `SELECT * FROM runs r WHERE r.status='closed' AND ($1::text IS NULL OR r.id=$1) AND NOT EXISTS (SELECT 1 FROM emails e WHERE e.run_id=r.id AND e.kind='final') LIMIT 20`,
    [opts.runId ?? null],
  );
  for (const run of runs) {
    if (left(opts.deadline) <= 0) break;
    await finalizeRun(db, run, now, deps, opts);
  }
}

export async function tickAll(db: Db, now: Date, deps: Deps = defaultDeps, opts: { budgetMs?: number } = {}) {
  await ensureSchema(db);
  const deadline = Date.now() + (opts.budgetMs ?? TICK_BUDGET_MS);
  try {
    await finishUnfinalized(db, now, deps, { deadline });
    await drainOutbox(db, deps, now, { deadline });
  } catch (err) { console.error('outbox loop failed', err); }
  try { await pollInbox(db, now, deps, { deadline }); } catch (err) { console.error('inbox poll failed', err); }
  const runs = await db.query(`SELECT * FROM runs WHERE status='open' ORDER BY created_at LIMIT 200`);
  for (const run of runs) {
    if (left(deadline) <= 0) break;
    try { await tickRun(db, run, now, deps, { deadline }); } catch (e) { console.error('tick failed for', run.id, e); }
  }
  try { await reviewFlaggedReplies(db, now, deps, { deadline }); } catch (err) { console.error('review loop failed', err); }
  return runs.length;
}

/* ================= read models ================= */

export async function getRunView(db: Db, runId: string, now: Date, deps: Deps = defaultDeps, opts: { budgetMs?: number } = {}) {
  await ensureSchema(db);
  let run = (await db.query(`SELECT * FROM runs WHERE id=$1`, [runId]))[0];
  if (!run) return null;
  const deadline = Date.now() + (opts.budgetMs ?? VIEW_BUDGET_MS); // one budget for everything this page view does
  if (run.status === 'open') {
    if (isLiveRun(run)) { try { await pollInbox(db, now, deps, { deadline }); } catch (e) { console.error('inbox poll failed', e); } }
    await tickRun(db, run, now, deps, { deadline });
    await reviewFlaggedReplies(db, now, deps, { runId, limit: 3, deadline });
  } else {
    await finishUnfinalized(db, now, deps, { runId, deadline });
    await drainOutbox(db, deps, now, { runId, deadline });
  }
  run = (await db.query(`SELECT * FROM runs WHERE id=$1`, [runId]))[0];
  const guests = await db.query(`SELECT * FROM guests WHERE run_id=$1 ORDER BY position`, [runId]);
  const emails = await db.query(
    `SELECT id, guest_id, direction, kind, to_addr, subject, body, status, error, attempts, intent, source, model, note, next_review_at, created_at FROM emails WHERE run_id=$1 ORDER BY id`,
    [runId],
  );
  const out = emails.filter((e) => e.direction === 'out');
  const ins = emails.filter((e) => e.direction === 'in');
  const final = out.find((e) => e.kind === 'final');
  const projected = allocate(
    guests.map((g) => ({ guest_id: g.guest_id, position: g.position, vip: !!g.vip, status: (g.status === 'unclear' ? 'unclear_final' : g.status) as GuestStatus, plus_ones: g.plus_ones, replied_at: d(g.replied_at) })),
    run.capacity,
  );
  const attention = {
    failed_emails: out.filter((e) => e.status === 'failed' && Number(e.attempts) < MAX_ATTEMPTS).length,
    gave_up_emails: out.filter((e) => e.status === 'failed' && Number(e.attempts) >= MAX_ATTEMPTS).length,
    queued_emails: out.filter((e) => e.status === 'queued' || e.status === 'sending').length,
    replies_being_read: ins.filter((e) => e.status === 'pending_read').length,
    replies_awaiting_second_look: ins.filter((e) => e.status === 'needs_review').length,
    replies_kept_from_before_v2: ins.filter((e) => e.status === 'review_expired' && /before v2/i.test(String(e.note ?? ''))).length,
    replies_second_look_failed: ins.filter((e) => e.status === 'review_failed' || (e.status === 'review_expired' && !/before v2/i.test(String(e.note ?? '')))).length,
    vip_without_reply: guests.filter((g) => g.vip && g.status === 'pending').map((g) => g.guest_id as string),
    inbox_problem: isLiveRun(run) ? ((await db.query(`SELECT last_error FROM poll_state WHERE id='gmail'`))[0]?.last_error ?? null) : null,
    final_report: final ? (final.status === 'failed' ? 'failed' : final.status === 'queued' || final.status === 'sending' ? 'queued' : final.status === 'cancelled' ? 'cancelled' : 'delivered') : run.status === 'closed' ? 'pending' : 'not_due',
  };
  return {
    run,
    guests,
    emails,
    attention,
    email_mode: emailMode(),
    live: isLiveRun(run),
    projected: {
      total_headcount: projected.reduce((n, r) => n + (r.status === 'ATTENDING' ? r.seats : 0), 0),
      waitlisted: projected.filter((r) => r.status === 'WAITLISTED').map((r) => r.guest_id),
    },
  };
}
