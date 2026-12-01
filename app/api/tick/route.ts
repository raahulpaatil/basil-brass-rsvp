import { after } from 'next/server';
import { getDb } from '@/lib/db';
import { tickAll } from '@/lib/engine';
import { claimChainSlot, logTick, needsChain, noteTick, recentTicks } from '@/lib/chain';

export const runtime = 'nodejs';
export const dynamic = 'force-dynamic';
export const maxDuration = 60;

const HOP_MS = 50_000; // the next hop is scheduled about a minute after this one started

/**
 * Sends due reminders, picks up guest replies and closes windows. Safe to call as often as you like: it only acts on what is due.
 * While work is due soon, each tick also schedules ONE next tick about a minute later (waitUntil), so the app keeps its own clock.
 * Callers may label themselves with the x-tick-source header (the GitHub pinger does); every tick is logged with its source.
 * GET /api/tick?status=1 shows the recent ticks without running one.
 */
async function run(req: Request) {
  const started = Date.now();
  const url = new URL(req.url);
  try {
    if (req.method === 'GET' && url.searchParams.get('status')) {
      return Response.json({ ok: true, recent_ticks: await recentTicks(getDb(), 20) });
    }
    const source = (req.headers.get('x-tick-source') || (req.method === 'GET' ? 'get' : 'post')).replace(/[^\w.-]/g, '').slice(0, 30) || 'unknown';
    const db = getDb();
    let n = 0; let tickError: unknown = null;
    try { n = await tickAll(db, new Date()); } catch (e) { tickError = e; console.error('tick work failed', e); }
    const tickId = await logTick(db, source, n).catch(() => 0);
    let chained = false;
    try {
      const needed = await needsChain(db, new Date());
      const claimed = needed && (await claimChainSlot(db, new Date()));
      if (tickId) await noteTick(db, tickId, !needed ? 'no work due' : !claimed ? 'slot taken' : 'next hop scheduled').catch(() => {});
      if (needed && claimed) {
        chained = true;
        const origin = url.origin;
        after(async () => {
          await new Promise((r) => setTimeout(r, Math.max(0, HOP_MS - (Date.now() - started))));
          if (tickId) await noteTick(db, tickId, 'next hop scheduled; firing request').catch(() => {});
          for (let i = 0; i < 3; i++) {
            let status = 'error';
            const ok = await fetch(`${origin}/api/tick`, { method: 'POST', headers: { 'x-tick-source': 'chain' }, signal: AbortSignal.timeout(12_000) })
              .then(async (r) => { status = `HTTP ${r.status}${r.ok ? '' : ' ' + (await r.text().catch(() => '')).replace(/\s+/g, ' ').slice(0, 60)}`; return r.ok || r.status < 500; })
              .catch((e) => { status = 'fetch failed: ' + String((e as Error)?.message ?? e).slice(0, 60); return false; });
            if (tickId) await noteTick(db, tickId, `hop request attempt ${i + 1}: ${status}`).catch(() => {});
            if (ok) break;
            await new Promise((r) => setTimeout(r, 2000));
          }
        });
      }
    } catch (e) { console.error('chain scheduling failed', e); if (tickId) await noteTick(db, tickId, 'scheduling error: ' + String((e as Error)?.message ?? e)).catch(() => {}); }
    if (tickError) return Response.json({ ok: false, next_tick_scheduled: chained }, { status: 500 });
    return Response.json({ ok: true, open_runs_checked: n, at: new Date().toISOString(), source, next_tick_scheduled: chained });
  } catch (e) {
    console.error('tick failed', e);
    return Response.json({ ok: false }, { status: 500 });
  }
}
export const GET = run;
export const POST = run;
