import { getDb } from '@/lib/db';
import { handleReply } from '@/lib/engine';

export const runtime = 'nodejs';
export const dynamic = 'force-dynamic';
export const maxDuration = 60;

function addr(s: string): string {
  const m = s.match(/<([^>]+)>/);
  return (m ? m[1] : s).trim();
}

/** Resend inbound-email webhook. Configure the URL as /api/inbound?token=INBOUND_TOKEN. */
export async function POST(req: Request) {
  const want = process.env.INBOUND_TOKEN;
  if (!want || new URL(req.url).searchParams.get('token') !== want) {
    return Response.json({ ok: false, error: 'unauthorized' }, { status: 401 });
  }
  try {
    const j: any = await req.json();
    const data = j?.data ?? j;
    const subject = String(data?.subject ?? '');
    const from = addr(String(data?.from ?? ''));
    let text: string = data?.text ?? '';
    if (!text && data?.email_id && process.env.RESEND_API_KEY) {
      const r = await fetch(`https://api.resend.com/emails/receiving/${data.email_id}`, { headers: { authorization: `Bearer ${process.env.RESEND_API_KEY}` } });
      if (r.ok) { const e: any = await r.json(); text = e.text ?? e.html ?? ''; }
    }
    const m = subject.match(/\[([A-Za-z0-9._-]{1,40})\]/);
    if (!m || !from || !text) return Response.json({ ok: true, ignored: 'no event id in subject, sender or text' });
    // Only the fresh part of the reply: drop quoted history.
    const fresh = text.split(/\n(?:On .* wrote:|-{2,} ?Original Message|From: )/)[0].trim();
    const res = await handleReply(getDb(), { eventId: m[1], from, body: fresh || text }, new Date());
    return Response.json(res);
  } catch (e) {
    console.error('inbound failed', e);
    return Response.json({ ok: false }, { status: 500 });
  }
}
