import { after } from 'next/server';
import { getDb } from '@/lib/db';
import { driveIfStale } from '@/lib/drive';
import { getRunView } from '@/lib/engine';

export const runtime = 'nodejs';
export const dynamic = 'force-dynamic';

export async function GET(_req: Request, ctx: { params: Promise<{ id: string }> }) {
  try {
    const { id } = await ctx.params;
    after(async () => { try { await driveIfStale(getDb(), new Date()); } catch { /* best effort */ } });
    const v = await getRunView(getDb(), id, new Date());
    if (!v) return Response.json({ ok: false, error: 'Run not found.' }, { status: 404 });
    return Response.json({ ok: true, ...v });
  } catch (e) {
    console.error('run view failed', e);
    return Response.json({ ok: false }, { status: 500 });
  }
}
