import { after } from 'next/server';
import { getDb } from '@/lib/db';
import { tickAll } from '@/lib/engine';
import { claimChainSlot, logTick, needsChain, noteTick, recentTicks, runChainLoop } from '@/lib/chain';

export const runtime = 'nodejs';
export const dynamic = 'force-dynamic';
export const maxDuration = 300;

const HOP_MS = 270_000;      // one hop lives about 4.5 minutes and ticks every 30 s on its own, then hands over (Vercel allows 300 s)
const LOCAL_TICK_MS = 30_000;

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
          if (tickId) await noteTick(db, tickId, 'long-lived hop started').catch(() => {});
          await runChainLoop(db, {
            now: () => new Date(),
            sleep: (ms) => new Promise((r) => setTimeout(r, ms)),
            tick: () => tickAll(db, new Date()),
            handover: async () => {
              let status = 'error';
              await fetch(`${origin}/api/tick`, { method: 'POST', headers: { 'x-tick-source': 'chain' }, signal: AbortSignal.timeout(12_000) })
                .then((r) => { status = `HTTP ${r.status}`; }).catch((e) => { status = 'fetch failed: ' + String((e as Error)?.message ?? e).slice(0, 60); });
              if (tickId) await noteTick(db, tickId, `handover to next hop: ${status}`).catch(() => {});
            },
          }, { startedAt: started, intervalMs: LOCAL_TICK_MS, durationMs: HOP_MS });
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
