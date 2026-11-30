import { getDb } from '@/lib/db';
import { handleReply } from '@/lib/engine';

export const runtime = 'nodejs';
export const dynamic = 'force-dynamic';
export const maxDuration = 60;

/** POST { event_id | run_id, guest_id | from, body | message | text }  Records a guest's reply as if it had arrived by email. */
export async function POST(req: Request) {
  try {
    let j: any = {};
    try { j = await req.json(); } catch { return Response.json({ ok: false, error: 'Body must be JSON.' }, { status: 400 }); }
    const body = j.body ?? j.message ?? j.text ?? j.reply;
    if (typeof body !== 'string') return Response.json({ ok: false, error: 'Missing reply text (body).' }, { status: 400 });
    if (!j.guest_id && !j.from && !j.email) return Response.json({ ok: false, error: 'Give guest_id or from (the guest email).' }, { status: 400 });
    const r = await handleReply(getDb(), { runId: j.run_id, eventId: j.event_id, guestId: j.guest_id, from: j.from ?? j.email, body }, new Date());
    return Response.json(r, { status: r.ok ? 200 : (r as any).code ?? 400 });
  } catch (e) {
    console.error('reply failed', e);
    return Response.json({ ok: false, error: 'Something went wrong on our side.' }, { status: 500 });
  }
}
