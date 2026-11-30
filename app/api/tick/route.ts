import { getDb } from '@/lib/db';
import { tickAll } from '@/lib/engine';

export const runtime = 'nodejs';
export const dynamic = 'force-dynamic';
export const maxDuration = 60;

/** Sends due reminders and closes windows. Safe to call as often as you like: it only acts on what is due. */
async function run() {
  try {
    const n = await tickAll(getDb(), new Date());
    return Response.json({ ok: true, open_runs_checked: n, at: new Date().toISOString() });
  } catch (e) {
    console.error('tick failed', e);
    return Response.json({ ok: false }, { status: 500 });
  }
}
export const GET = run;
export const POST = run;
