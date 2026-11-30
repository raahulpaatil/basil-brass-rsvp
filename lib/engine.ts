import { type Db, type Row, ensureSchema } from './db';
import { allocate, type AllocInput, type GuestStatus } from './allocate';
import { buildFinalReport } from './report';
import { classifyReply, type Classification } from './classify';
import { defaultMailer, deliver, type Mailer } from './email';
import { parseWorkbook, type EventInfo, type GuestInfo } from './validate';

export interface Deps {
  mailer: Mailer;
  classify: (text: string) => Promise<Classification>;
}
export const defaultDeps: Deps = { mailer: defaultMailer, classify: classifyReply };

const MAX_REMINDERS = 2;
const MAX_CLARIFICATIONS = 1;
const d = (x: unknown): Date | null => (x == null ? null : x instanceof Date ? x : new Date(String(x)));
const minutes = (n: number) => n * 60_000;
const sig = '\n\nThank you,\nBasil & Brass Events';

function fmtMin(m: number): string {
  if (m >= 120 && m % 60 === 0) return `${m / 60} hours`;
  return `${Math.round(m * 10) / 10} minutes`;
}

/* ---------- start a run ---------- */

export async function startRun(db: Db, event: EventInfo, guests: GuestInfo[], now: Date, deps: Deps = defaultDeps): Promise<string> {
  await ensureSchema(db);
  const runId = 'run_' + crypto.randomUUID().replace(/-/g, '').slice(0, 12);
  const closes = new Date(now.getTime() + minutes(event.rsvp_window_minutes));
  await db.query(
    `INSERT INTO runs (id, event_id, event_name, capacity, host_email, reminder_gap_minutes, rsvp_window_minutes, status, started_at, closes_at)
     VALUES ($1,$2,$3,$4,$5,$6,$7,'open',$8,$9)`,
    [runId, event.event_id, event.event_name, event.venue_capacity, event.host_email, event.reminder_gap_minutes, event.rsvp_window_minutes, now.toISOString(), closes.toISOString()],
  );
  for (let i = 0; i < guests.length; i++) {
    const g = guests[i];
    await db.query(
      `INSERT INTO guests (run_id, guest_id, position, name, email, vip, first_email_at) VALUES ($1,$2,$3,$4,$5,$6,$7)`,
      [runId, g.guest_id, i, g.name, g.email, g.vip, now.toISOString()],
    );
  }
  for (const g of guests) {
    await deps.mailer.send(db, {
      runId,
      guestId: g.guest_id,
      kind: 'invite',
      to: g.email,
      subject: `[${event.event_id}] Please RSVP: ${event.event_name}`,
      body:
        `Hi ${g.name},\n\nYou are invited to ${event.event_name}. Please reply to this email in your own words and tell us:\n` +
        `1. Are you coming?\n2. Are you bringing anyone? If yes, how many people?\n3. Do you have any dietary requirements?\n\n` +
        `We need your reply within ${fmtMin(event.rsvp_window_minutes)}.` + sig,
    });
  }
  return runId;
}

/* ---------- upload entry point ---------- */

export interface UploadResult {
  httpStatus: number;
  body: Record<string, unknown>;
}

export async function handleUpload(db: Db, buf: Buffer, filename: string, now: Date, deps: Deps = defaultDeps): Promise<UploadResult> {
  await ensureSchema(db);
  const recent = await db.query(`SELECT count(*)::int AS n FROM runs WHERE created_at > $1::timestamptz`, [new Date(now.getTime() - 10 * 60_000).toISOString()]);
  if (Number(recent[0]?.n ?? 0) >= 60) {
    return { httpStatus: 429, body: { ok: false, errors: ['Too many uploads in the last 10 minutes. Please wait and try again.'] } };
  }
  const parsed = parseWorkbook(buf, filename);
  if (!parsed.ok || !parsed.event || !parsed.guests) {
    let hostNotified = false;
    if (parsed.hostEmail) {
      const tag = parsed.eventId ? `[${parsed.eventId}] ` : '';
      await deps.mailer.send(db, {
        runId: null,
        kind: 'problem',
        to: parsed.hostEmail,
        subject: `${tag}Problem with your guest list file`,
        body: `We could not start this event because of the following problem(s) in the file you uploaded:\n\n${parsed.errors.map((e) => '- ' + e).join('\n')}\n\nNo emails were sent to any guest. Please fix the file and upload it again.` + sig,
      });
      hostNotified = true;
    }
    return { httpStatus: 400, body: { ok: false, errors: parsed.errors, host_notified: hostNotified, guests_emailed: 0 } };
  }
  const runId = await startRun(db, parsed.event, parsed.guests, now, deps);
  return {
    httpStatus: 200,
    body: {
      ok: true,
      run_id: runId,
      event_id: parsed.event.event_id,
      guests: parsed.guests.length,
      closes_at: new Date(now.getTime() + minutes(parsed.event.rsvp_window_minutes)).toISOString(),
      status_url: `/api/runs/${runId}`,
      page_url: `/runs/${runId}`,
    },
  };
}

/* ---------- replies ---------- */

export interface ReplyInput {
  runId?: string;
  eventId?: string;
  guestId?: string;
  from?: string;
  body: string;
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

export async function handleReply(db: Db, input: ReplyInput, now: Date, deps: Deps = defaultDeps) {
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

  const logIn = (status: string) =>
    db.query(
      `INSERT INTO emails (run_id, guest_id, direction, kind, to_addr, subject, body, status) VALUES ($1,$2,'in','reply',$3,$4,$5,$6)`,
      [run.id, guest!.guest_id, guest!.email, `[${run.event_id}] Reply from ${guest!.guest_id}`, body, status],
    );

  const closesAt = d(run.closes_at)!;
  if (run.status !== 'open' || now.getTime() >= closesAt.getTime()) {
    await logIn('ignored_window_closed');
    return { ok: true, accepted: false, reason: 'The RSVP window has closed. This reply was recorded but not counted.', guest_id: guest.guest_id };
  }
  if (guest.status === 'optout') {
    await logIn('ignored_opted_out');
    return { ok: true, accepted: false, reason: 'This guest asked not to be contacted.', guest_id: guest.guest_id };
  }

  const cls = await deps.classify(body);
  // Feedback loop: if the language model was expected but we fell back to rules, queue this reply for a second look.
  await logIn(cls.source === 'rules' && cls.note ? 'needs_review' : 'received');
  const gid = guest.guest_id as string;
  const upd = (sql: string, p: unknown[]) => db.query(`UPDATE guests SET ${sql} WHERE run_id=$1 AND guest_id=$2`, [run.id, gid, ...p]);

  if (cls.intent === 'opt_out') {
    await upd(`status='optout', plus_ones=0, dietary='[]'`, []);
  } else if (cls.intent === 'declined') {
    await upd(`status='declined', plus_ones=0, dietary='[]'`, []);
  } else if (cls.intent === 'coming') {
    await upd(`status='coming', plus_ones=$3, dietary=$4, replied_at=COALESCE(replied_at, $5::timestamptz)`, [cls.plus_ones, JSON.stringify(cls.dietary), now.toISOString()]);
  } else if (guest.status === 'pending' || guest.status === 'unclear') {
    // Unclear: one clarifying email, then count as not attending.
    const claimed = await db.query(
      `UPDATE guests SET status='unclear', clarifications_sent = clarifications_sent + 1 WHERE run_id=$1 AND guest_id=$2 AND clarifications_sent < $3 RETURNING guest_id`,
      [run.id, gid, MAX_CLARIFICATIONS],
    );
    if (claimed.length) {
      await deps.mailer.send(db, {
        runId: run.id,
        guestId: gid,
        kind: 'clarify',
        to: guest.email,
        subject: `[${run.event_id}] Quick check on your RSVP`,
        body:
          `Hi ${guest.name},\n\nThanks for getting back to us. We could not tell for sure from your reply. Please answer these in a line each:\n` +
          `1. Are you coming, yes or no?\n2. If yes, how many people are you bringing besides yourself?\n3. Any dietary requirements?` + sig,
      });
    } else {
      await upd(`status='unclear_final'`, []);
    }
  }
  return { ok: true, accepted: true, guest_id: gid, interpreted_as: cls.intent, plus_ones: cls.plus_ones, source: cls.source, ...(cls.note ? { llm_note: cls.note } : {}) };
}

/* ---------- time-driven work ---------- */

export async function closeRun(db: Db, run: Row, now: Date, deps: Deps = defaultDeps) {
  const claimed = await db.query(`UPDATE runs SET status='closed', closed_at=$2::timestamptz WHERE id=$1 AND status='open' RETURNING id`, [run.id, now.toISOString()]);
  if (!claimed.length) return false; // another request already closed it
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
  for (const r of result) {
    await db.query(`UPDATE guests SET final_status=$3, final_seats=$4 WHERE run_id=$1 AND guest_id=$2`, [run.id, r.guest_id, r.status, r.seats]);
  }
  const byId = new Map(rows.map((g) => [g.guest_id as string, g]));

  // Waitlisted guests are told clearly.
  for (const r of result.filter((x) => x.status === 'WAITLISTED')) {
    const g = byId.get(r.guest_id)!;
    await deps.mailer.send(db, {
      runId: run.id, guestId: g.guest_id, kind: 'waitlist', to: g.email,
      subject: `[${run.event_id}] You are on the waitlist`,
      body: `Hi ${g.name},\n\nThank you for your reply. The venue for ${run.event_name} is full, so we could not give you a seat. You are on the WAITLIST. We will only be able to seat you if a place opens up, and we will write to you if that happens.` + sig,
    });
  }
  // VIPs who never replied: tell the host straight away (it is the host's call).
  for (const g of rows) {
    if (g.vip && g.status === 'pending') {
      await deps.mailer.send(db, {
        runId: run.id, guestId: g.guest_id, kind: 'escalation', to: run.host_email,
        subject: `[${run.event_id}] ESCALATION [${g.guest_id}]`,
        body: `VIP guest ${g.guest_id} (${g.name}, ${g.email}) has not replied by the time the RSVP window closed. They are NOT counted in the headcount. Whether to include them is your call.` + sig,
      });
    }
  }
  const dietary = new Map<string, string[]>();
  for (const g of rows) {
    try { dietary.set(g.guest_id, JSON.parse(g.dietary || '[]')); } catch { dietary.set(g.guest_id, []); }
  }
  const report = buildFinalReport(run.event_id, result, dietary);
  await deps.mailer.send(db, { runId: run.id, kind: 'final', to: run.host_email, subject: report.subject, body: report.body });
  return true;
}

export async function tickRun(db: Db, run: Row, now: Date, deps: Deps = defaultDeps) {
  if (run.status !== 'open') return;
  const closesAt = d(run.closes_at)!;
  if (now.getTime() >= closesAt.getTime()) {
    await closeRun(db, run, now, deps);
    return;
  }
  const gap = minutes(Number(run.reminder_gap_minutes));
  const rows = await db.query(`SELECT * FROM guests WHERE run_id=$1 AND status='pending' AND reminders_sent < $2 ORDER BY position`, [run.id, MAX_REMINDERS]);
  for (const g of rows) {
    const first = d(g.first_email_at);
    if (!first) continue;
    const due = first.getTime() + (g.reminders_sent + 1) * gap;
    if (now.getTime() < due || due >= closesAt.getTime()) continue;
    const claimed = await db.query(
      `UPDATE guests SET reminders_sent = reminders_sent + 1 WHERE run_id=$1 AND guest_id=$2 AND status='pending' AND reminders_sent=$3 RETURNING guest_id`,
      [run.id, g.guest_id, g.reminders_sent],
    );
    if (!claimed.length) continue;
    await deps.mailer.send(db, {
      runId: run.id, guestId: g.guest_id, kind: 'reminder', to: g.email,
      subject: `[${run.event_id}] Reminder: please RSVP for ${run.event_name}`,
      body: `Hi ${g.name},\n\nThis is a reminder. We have not heard from you yet about ${run.event_name}. Please reply in your own words: are you coming, are you bringing anyone, and any dietary requirements?` + sig,
    });
  }
}

export async function tickAll(db: Db, now: Date, deps: Deps = defaultDeps) {
  await ensureSchema(db);
  try { await retryFailedEmails(db); await reviewFlaggedReplies(db, now, deps); } catch (err) { console.error('feedback loops failed', err); }
  const runs = await db.query(`SELECT * FROM runs WHERE status='open' ORDER BY created_at LIMIT 200`);
  for (const run of runs) {
    try { await tickRun(db, run, now, deps); } catch (e) { console.error('tick failed for', run.id, e); }
  }
  return runs.length;
}


/* ---------- feedback loops ---------- */

/** Loop 1: outbound emails that failed to send are retried (max 3 attempts). */
export async function retryFailedEmails(db: Db, limit = 20) {
  const rows = await db.query(`SELECT id, to_addr, subject, body, attempts FROM emails WHERE direction='out' AND status='failed' AND attempts < 3 ORDER BY id LIMIT $1`, [limit]);
  let fixed = 0;
  for (const r of rows) {
    const claimed = await db.query(`UPDATE emails SET attempts = attempts + 1 WHERE id=$1 AND status='failed' AND attempts=$2 RETURNING id`, [r.id, r.attempts]);
    if (!claimed.length) continue;
    const res = await deliver({ to: r.to_addr, subject: r.subject, body: r.body });
    await db.query(`UPDATE emails SET status=$2, error=$3 WHERE id=$1`, [r.id, res.status === 'failed' ? 'failed' : res.status, res.error]);
    if (res.status !== 'failed') fixed++;
  }
  return fixed;
}

/** Loop 2: replies the model could not read (fallback to rules) are re-read later; a clear answer then replaces the guess. */
export async function reviewFlaggedReplies(db: Db, now: Date, deps: Deps = defaultDeps, limit = 10) {
  const rows = await db.query(
    `SELECT e.id, e.run_id, e.guest_id, e.body, e.attempts FROM emails e JOIN runs r ON r.id = e.run_id
     WHERE e.direction='in' AND e.status='needs_review' AND r.status='open' ORDER BY e.id LIMIT $1`, [limit]);
  let changed = 0;
  for (const m of rows) {
    const claimed = await db.query(`UPDATE emails SET attempts = attempts + 1 WHERE id=$1 AND status='needs_review' AND attempts=$2 RETURNING id`, [m.id, m.attempts]);
    if (!claimed.length) continue;
    const cls = await deps.classify(m.body);
    if (cls.source !== 'gemini') {
      if (m.attempts + 1 >= 4) await db.query(`UPDATE emails SET status='review_failed' WHERE id=$1`, [m.id]);
      continue;
    }
    // Only act if no newer reply from the same guest exists.
    const newer = await db.query(`SELECT 1 FROM emails WHERE run_id=$1 AND guest_id=$2 AND direction='in' AND id > $3 LIMIT 1`, [m.run_id, m.guest_id, m.id]);
    if (!newer.length) {
      const q = (sql: string, p: unknown[]) => db.query(`UPDATE guests SET ${sql} WHERE run_id=$1 AND guest_id=$2 AND status IN ('pending','unclear','unclear_final','declined','coming')`, [m.run_id, m.guest_id, ...p]);
      if (cls.intent === 'coming') await q(`status='coming', plus_ones=$3, dietary=$4, replied_at=COALESCE(replied_at, $5::timestamptz)`, [cls.plus_ones, JSON.stringify(cls.dietary), now.toISOString()]);
      else if (cls.intent === 'declined') await q(`status='declined', plus_ones=0, dietary='[]'`, []);
      else if (cls.intent === 'opt_out') await q(`status='optout', plus_ones=0, dietary='[]'`, []);
      if (cls.intent !== 'unclear') changed++;
    }
    await db.query(`UPDATE emails SET status='reviewed' WHERE id=$1`, [m.id]);
  }
  return changed;
}

/* ---------- read models ---------- */

export async function getRunView(db: Db, runId: string, now: Date, deps: Deps = defaultDeps) {
  await ensureSchema(db);
  let run = (await db.query(`SELECT * FROM runs WHERE id=$1`, [runId]))[0];
  if (!run) return null;
  await tickRun(db, run, now, deps);
  run = (await db.query(`SELECT * FROM runs WHERE id=$1`, [runId]))[0];
  const guests = await db.query(`SELECT * FROM guests WHERE run_id=$1 ORDER BY position`, [runId]);
  const emails = await db.query(`SELECT id, guest_id, direction, kind, to_addr, subject, body, status, error, created_at FROM emails WHERE run_id=$1 ORDER BY id`, [runId]);
  return { run, guests, emails };
}
