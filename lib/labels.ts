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

export function emailStatusLabel(e: MailLike, mode: 'log' | 'resend'): string {
  const attempts = Number(e.attempts ?? 0);
  if (e.direction === 'in') {
    switch (e.status) {
      case 'pending_read': return 'Received, being read';
      case 'received': return 'Received';
      case 'needs_review': return 'Read by fallback rules; second look pending';
      case 'reviewed': return 'Re-read by Gemini';
      case 'review_failed': return 'Fallback reading kept (second look failed)';
      case 'review_expired': return 'Fallback reading kept (window closed before a second look)';
      case 'ignored_window_closed': return 'Ignored: window closed';
      case 'ignored_opted_out': return 'Ignored: guest opted out';
      default: return e.status;
    }
  }
  switch (e.status) {
    case 'logged': return mode === 'log' ? 'Recorded, not delivered (demo mode)' : 'Recorded';
    case 'sent': return 'Sent via Resend';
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

export function modeBanner(mode: 'log' | 'resend', rerouted: boolean): string {
  if (mode === 'log') return 'Demo mode: no real email is sent. The email log on each event is a simulated mailbox, and guest replies are entered in this app, not received by email.';
  return rerouted
    ? 'Email mode: messages are sent through Resend, but every message is rerouted to one test inbox. Guest replies are still entered in this app.'
    : 'Email mode: messages are sent through Resend. Guest replies are still entered in this app unless inbound email is connected.';
}
