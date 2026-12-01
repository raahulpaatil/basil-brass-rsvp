// Plain-language labels for the UI. Kept pure so the wording can be tested: the app must never claim delivery that did not happen.

export function guestStatusLabel(status: string): string {
  switch (status) {
    case 'pending': return 'Waiting for reply';
    case 'coming': return 'Coming';
    case 'declined': return 'Declined';
    case 'optout': return 'Opted out (no more email)';
    case 'unclear': return 'Unclear: asked to clarify';
    case 'unclear_final': return 'Still unclear: counts as declined';
    default: return status;
  }
}

type MailLike = Record<string, any>

export function emailStatusLabel(e: MailLike, mode: 'log' | 'resend' | 'gmail'): string {
  const attempts = Number(e.attempts ?? 0);
  if (e.direction === 'in') {
    switch (e.status) {
      case 'pending_read': return 'Received, being read';
      case 'received': return 'Received';
      case 'needs_review': return 'Read by fallback rules; second look pending';
      case 'reviewed': return 'Re-read by AI';
      case 'review_failed': return 'Fallback reading kept (second look failed)';
      case 'review_expired': return 'Fallback reading kept (window closed before a second look)';
      case 'ignored_window_closed': return 'Ignored: window closed';
      case 'ignored_opted_out': return 'Ignored: guest opted out';
      default: return e.status;
    }
  }
  switch (e.status) {
    case 'logged': return mode === 'resend' ? 'Recorded' : 'Simulated · not delivered';
    case 'sent': return mode === 'gmail' ? 'Sent from Gmail · real inbox' : 'Sent via Resend';
    case 'queued': return 'Queued';
    case 'sending': return 'Sending…';
    case 'failed': return attempts >= 3 ? 'Failed: gave up after 3 attempts' : `Failed, retrying (attempt ${attempts} of 3)`;
    case 'cancelled': return `Cancelled${e.error ? ` (${e.error})` : ''}`;
    default: return e.status;
  }
}

export function runDisplayStatus(run: Record<string, any>, now: Date): { label: string; open: boolean } {
  if (run.status === 'closed') return { label: 'Closed', open: false };
  if (new Date(String(run.closes_at)).getTime() <= now.getTime()) return { label: 'Window ended, finalizing', open: false };
  return { label: 'Open', open: true };
}

export function modeBanner(mode: 'log' | 'resend' | 'gmail', rerouted: boolean): string {
  if (mode === 'gmail') return 'Live email is on for approved hosts. Every other event stays simulated.';
  if (mode === 'log') return 'Demo build · emails are simulated in-app. Nothing is sent to real inboxes.';
  return rerouted
    ? 'Emails go through a mail service but are all rerouted to one test inbox. Guest replies are entered in this app.'
    : 'Emails go out through a mail service. Guest replies are entered in this app unless inbound email is connected.';
}

/** Runs created before the public release are development and test runs. */
const RELEASE_CUTOFF = Date.parse('2026-12-01T00:00:00Z');

/** Hide automated test events and pre-release development runs from the default list. Their data is kept; only the list view skips them. */
export function isTestEvent(r: { event_id?: unknown; event_name?: unknown; created_at?: unknown }): boolean {
  if (/^gld-/i.test(String(r.event_id ?? ''))) return true;
  const t = r.created_at == null ? NaN : new Date(r.created_at as any).getTime();
  return Number.isFinite(t) && t < RELEASE_CUTOFF;
}

const KINDS: Record<string, string> = { invite: 'Invitation', reminder: 'Reminder', clarify: 'Clarification request', waitlist: 'Waitlist notice', ack: 'Reply received', late: 'Late-reply notice', confirmed: 'Confirmation', not_attending: 'Not-attending notice', escalation: 'VIP escalation', final: 'Final report', problem: 'Problem notice' };
export const kindLabel = (k: string): string => KINDS[k] ?? 'Message';

const INTENTS: Record<string, string> = { coming: 'Coming', declined: 'Declined', opt_out: 'Opted out', unclear: 'Unclear' };
/** How a reply was understood, in plain words. No model names or quota details (those stay in the data and API). */
export function replyReadLabel(e: { intent?: unknown; plus_ones?: unknown; source?: unknown; model?: unknown; note?: unknown }): string {
  const what = INTENTS[String(e.intent)] ?? 'Unclear';
  const plus = Number(e.plus_ones) > 0 ? ` +${Number(e.plus_ones)}` : '';
  return `${what}${plus} · ${e.source === 'gemini' ? 'Read by AI' : 'Read by backup rules'}`;
}

export interface JourneyStep { key: 'upload' | 'invite' | 'replies' | 'headcount' | 'report'; title: string; state: 'done' | 'active' | 'pending'; detail: string }
/** The five stages of an event, from the host's point of view. */
export function journeySteps(i: { run: Record<string, any>; guests: Record<string, any>[]; emails: Record<string, any>[]; open: boolean; hasFinal: boolean }): JourneyStep[] {
  const n = i.guests.length;
  const invitesOut = Math.min(n, i.emails.filter((e) => e.direction === 'out' && e.kind === 'invite' && ['logged', 'sent'].includes(e.status)).length);
  const invitesDone = n > 0 && invitesOut >= n;
  const answered = i.guests.filter((g) => g.status !== 'pending').length;
  const closed = i.run.status === 'closed';
  const repliesDone = !i.open;
  return [
    { key: 'upload', title: 'Guest list uploaded', state: 'done', detail: `${n} guest${n === 1 ? '' : 's'}` },
    { key: 'invite', title: 'Invitations out', state: invitesDone ? 'done' : 'active', detail: `${invitesOut} of ${n} delivered` },
    { key: 'replies', title: 'Replies coming in', state: repliesDone ? 'done' : invitesDone ? 'active' : 'pending', detail: `${answered} of ${n} replied` },
    { key: 'headcount', title: 'Headcount', state: closed ? 'done' : repliesDone ? 'active' : 'pending', detail: closed ? 'Final' : i.open ? 'Updates live' : 'Finalizing' },
    { key: 'report', title: 'Report to host', state: i.hasFinal ? 'done' : closed ? 'active' : 'pending', detail: i.hasFinal ? 'Delivered' : closed ? 'On its way' : 'At close' },
  ];
}
