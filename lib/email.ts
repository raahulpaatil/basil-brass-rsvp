import type { Db } from './db';

export interface Outgoing {
  runId: string | null;
  guestId?: string | null;
  kind: string;
  to: string;
  subject: string;
  body: string;
}
export interface Mailer {
  send(db: Db, m: Outgoing): Promise<void>;
}

/** Send through Resend when EMAIL_MODE=resend, otherwise just log. Never throws. */
export async function deliver(m: Pick<Outgoing, 'to' | 'subject' | 'body'>): Promise<{ status: string; error: string | null }> {
  const mode = (process.env.EMAIL_MODE || 'log').toLowerCase();
  if (mode !== 'resend') return { status: 'logged', error: null };
  const key = process.env.RESEND_API_KEY;
  if (!key) return { status: 'failed', error: 'RESEND_API_KEY is not set' };
  const reroute = process.env.EMAIL_REROUTE_TO?.trim();
  try {
    const to = reroute || m.to;
    const body = reroute ? `[Test mode: originally addressed to ${m.to}]\n\n${m.body}` : m.body;
    const res = await fetch('https://api.resend.com/emails', {
      method: 'POST',
      headers: { 'content-type': 'application/json', authorization: `Bearer ${key}` },
      body: JSON.stringify({ from: process.env.EMAIL_FROM || 'Basil & Brass Events <onboarding@resend.dev>', to: [to], subject: m.subject, text: body }),
      signal: AbortSignal.timeout(10000),
    });
    if (res.ok) return { status: 'sent', error: null };
    return { status: 'failed', error: `resend ${res.status}: ${(await res.text()).slice(0, 200)}` };
  } catch (e) {
    return { status: 'failed', error: String(e).slice(0, 200) };
  }
}

/** Every email is recorded in the `emails` table (visible in the app). EMAIL_MODE=resend also delivers it. */
export const defaultMailer: Mailer = {
  async send(db, m) {
    const r = await deliver(m);
    await db.query(
      `INSERT INTO emails (run_id, guest_id, direction, kind, to_addr, subject, body, status, error) VALUES ($1,$2,'out',$3,$4,$5,$6,$7,$8)`,
      [m.runId, m.guestId ?? null, m.kind, m.to, m.subject, m.body, r.status, r.error],
    );
  },
};
