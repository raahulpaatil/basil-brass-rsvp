import type { Db } from './db';
import { ensureSchema } from './db';
import { handleReply, type Deps } from './engine';
import { getMessage, listInboxIds, type GmailMsg } from './gmail';
import { gmailAddress, gmailMode, isLiveHost } from './live';
import { sanitize } from './trace';

const MIN_GAP_S = 20; // at most one inbox check per 20 seconds, however many pages and ticks ask
const MAX_PER_POLL = 40; // per poll; the tick deadline stops it earlier if time runs short, the rest is picked up next poll
const CLAIM_STALE_S = 120;

/** Only the fresh part of a reply: drop quoted history. */
export function freshText(text: string): string {
  const head = text.split(/(?:^|\n)\s*(?:On .{0,200}wrote:|-{2,} ?Original Message|From: |_{5,})/s)[0];
  return head.split('\n').filter((l) => !/^\s*>/.test(l)).join('\n').trim();
}

export interface PollResult { polled: boolean; seen: number; accepted: number; unmatched: number; ignored: number; error?: string }

/**
 * Real-email inbound: read new mail from the host's Gmail, match each message to an event and guest, and hand the text to the
 * normal reply path (durable pending row, arrival order, classification, recompute). Does nothing unless EMAIL_MODE=gmail.
 * Matching: the [EVENT-ID] tag in the subject plus the sender address; with no tag, the sender's address among open live events.
 * Only events whose host is approved for real email are ever touched.
 */
export async function pollInbox(db: Db, now: Date, deps: Deps, opts: { deadline?: number; force?: boolean } = {}): Promise<PollResult> {
  const out: PollResult = { polled: false, seen: 0, accepted: 0, unmatched: 0, ignored: 0 };
  if (!gmailMode()) return out;
  await ensureSchema(db);
  const iso = now.toISOString();
  const gate = await db.query(
    `INSERT INTO poll_state (id, last_at) VALUES ('gmail', $1::timestamptz)
     ON CONFLICT (id) DO UPDATE SET last_at = $1::timestamptz WHERE $2::boolean OR poll_state.last_at <= $1::timestamptz - make_interval(secs => $3) RETURNING id`,
    [iso, !!opts.force, MIN_GAP_S],
  );
  if (!gate.length) return out;
  out.polled = true;
  let ids: string[];
  try { ids = await listInboxIds(100, 3); } // up to 300 newest messages
  catch (e) { return fail(db, out, e); }
  if (!ids.length) { await markOk(db, iso); return out; }
  const known = await db.query(`SELECT message_id FROM inbox_seen WHERE message_id = ANY($1::text[]) AND (status <> 'claimed' OR claimed_at > $2::timestamptz - make_interval(secs => $3))`, [ids, iso, CLAIM_STALE_S]);
  const have = new Set(known.map((r) => String(r.message_id)));
  const fresh = ids.filter((i) => !have.has(i)).slice(0, MAX_PER_POLL);
  for (const id of fresh) {
    if (opts.deadline && opts.deadline - Date.now() < 3000) break;
    const claim = await db.query(
      `INSERT INTO inbox_seen (message_id, status, claimed_at) VALUES ($1,'claimed',$2::timestamptz)
       ON CONFLICT (message_id) DO UPDATE SET claimed_at=$2::timestamptz WHERE inbox_seen.status='claimed' AND inbox_seen.claimed_at <= $2::timestamptz - make_interval(secs => $3) RETURNING message_id`,
      [id, iso, CLAIM_STALE_S],
    );
    if (!claim.length) continue; // another worker has it
    out.seen++;
    let msg: GmailMsg;
    try { msg = await getMessage(id); }
    catch (e) { await db.query(`DELETE FROM inbox_seen WHERE message_id=$1 AND status='claimed'`, [id]); return fail(db, out, e); }
    const r = await process(db, msg, now, deps, opts.deadline);
    await db.query(`UPDATE inbox_seen SET status=$2, detail=$3, run_id=$4 WHERE message_id=$1`, [id, r.status, r.detail, r.runId ?? null]);
    if (r.status === 'accepted') out.accepted++; else if (r.status === 'unmatched') out.unmatched++; else out.ignored++;
  }
  await markOk(db, iso);
  return out;
}

async function markOk(db: Db, iso: string) {
  await db.query(`UPDATE poll_state SET last_error=NULL, last_ok_at=$1::timestamptz WHERE id='gmail'`, [iso]);
}
async function fail(db: Db, out: PollResult, e: unknown): Promise<PollResult> {
  const msg = sanitize(e, 200);
  await db.query(`UPDATE poll_state SET last_error=$1 WHERE id='gmail'`, [msg]).catch(() => {});
  return { ...out, error: msg };
}

async function process(db: Db, msg: GmailMsg, now: Date, deps: Deps, deadline?: number): Promise<{ status: 'accepted' | 'ignored' | 'unmatched'; detail: string; runId?: string }> {
  if (msg.from === gmailAddress()) return { status: 'ignored', detail: 'sent by the host mailbox itself' };
  if (msg.auto) return { status: 'ignored', detail: 'out-of-office or bounce' };
  if (!msg.from || !msg.text) return { status: 'ignored', detail: 'no sender or no text' };
  const tag = msg.subject.match(/\[([A-Za-z0-9._-]{1,40})\]/)?.[1];
  let run: Record<string, any> | undefined;
  if (tag) {
    run = (await db.query(`SELECT * FROM runs WHERE lower(event_id)=lower($1) ORDER BY created_at DESC LIMIT 1`, [tag]))[0];
    if (!run) return { status: 'unmatched', detail: `no event with id ${tag}` };
  } else {
    const rows = await db.query(
      `SELECT r.* FROM runs r JOIN guests g ON g.run_id=r.id WHERE lower(g.email)=lower($1) AND r.status='open' ORDER BY r.created_at DESC LIMIT 5`,
      [msg.from],
    );
    const liveRows = rows.filter((r) => isLiveHost(r.host_email));
    if (liveRows.length > 1) return { status: 'unmatched', detail: 'sender is invited to several open events and the reply has no [EVENT-ID] in its subject' };
    run = liveRows[0];
    if (!run) return { status: 'unmatched', detail: 'no open live event for this sender' };
  }
  if (!isLiveHost(run.host_email)) return { status: 'ignored', detail: 'event is simulated, not a live-email event', runId: run.id };
  const known = await db.query(`SELECT 1 FROM guests WHERE run_id=$1 AND lower(email)=lower($2) LIMIT 1`, [run.id, msg.from]);
  if (!known.length) return { status: 'unmatched', detail: 'sender is not on this event\'s guest list', runId: run.id };
  const res: any = await handleReply(db, { runId: run.id, from: msg.from, arrivedAt: msg.at ? new Date(Math.min(msg.at, now.getTime())) : undefined, body: freshText(msg.text) }, now, deps, { deadline });
  if (!res.ok) return { status: 'unmatched', detail: String(res.error ?? 'not matched'), runId: run.id };
  return { status: res.accepted ? 'accepted' : 'ignored', detail: res.accepted ? `read as ${res.interpreted_as}` : String(res.reason ?? 'not counted'), runId: run.id };
}
