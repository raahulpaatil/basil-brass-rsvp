import { sanitize } from './trace';

export interface Outgoing {
  runId: string | null;
  guestId?: string | null;
  kind: string;
  to: string;
  subject: string;
  body: string;
}

/** What actually transports a queued email. Injected in tests. Must never throw. */
export type Deliver = (m: { id: number; to: string; subject: string; body: string }) => Promise<{ status: 'logged' | 'sent' | 'failed'; error: string | null }>;

export function emailMode(): 'log' | 'resend' {
  return (process.env.EMAIL_MODE || 'log').toLowerCase() === 'resend' ? 'resend' : 'log';
}

/**
 * EMAIL_MODE=log (default): nothing leaves the app, the email is only recorded.
 * EMAIL_MODE=resend: sent through Resend. The email row id is the idempotency key, so a retry after a crash cannot double-send.
 */
export const deliverEmail: Deliver = async (m) => {
  if (emailMode() !== 'resend') return { status: 'logged', error: null };
  const key = process.env.RESEND_API_KEY;
  if (!key) return { status: 'failed', error: 'RESEND_API_KEY is not set' };
  const reroute = process.env.EMAIL_REROUTE_TO?.trim();
  try {
    const to = reroute || m.to;
    const body = reroute ? `[Test mode: originally addressed to ${m.to}]\n\n${m.body}` : m.body;
    const res = await fetch('https://api.resend.com/emails', {
      method: 'POST',
      headers: { 'content-type': 'application/json', authorization: `Bearer ${key}`, 'Idempotency-Key': `basil-brass-email-${m.id}` },
      body: JSON.stringify({ from: process.env.EMAIL_FROM || 'Basil & Brass Events <onboarding@resend.dev>', to: [to], subject: m.subject, text: body }),
      signal: AbortSignal.timeout(10000),
    });
    if (res.ok) return { status: 'sent', error: null };
    return { status: 'failed', error: sanitize(`resend ${res.status}: ${await res.text()}`, 200) };
  } catch (e) {
    return { status: 'failed', error: sanitize(e, 200) };
  }
};
