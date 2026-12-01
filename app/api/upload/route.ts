import { after } from 'next/server';
import { getDb } from '@/lib/db';
import { handleUpload } from '@/lib/engine';

export const runtime = 'nodejs';
export const dynamic = 'force-dynamic';
export const maxDuration = 60;

export async function POST(req: Request) {
  try {
    const ct = req.headers.get('content-type') || '';
    let buf: Buffer | null = null;
    let filename = '';
    if (ct.includes('multipart/form-data')) {
      const form = await req.formData();
      let file: File | null = null;
      for (const v of form.values()) {
        if (typeof v !== 'string') { file = v as File; break; }
      }
      if (!file) return Response.json({ ok: false, errors: ['No file was uploaded. Send the .xlsx as multipart form field "file".'], guests_emailed: 0 }, { status: 400 });
      buf = Buffer.from(await file.arrayBuffer());
      filename = file.name || '';
    } else {
      buf = Buffer.from(await req.arrayBuffer());
      filename = req.headers.get('x-filename') || '';
    }
    const res = await handleUpload(getDb(), buf, filename, new Date());
    // A new event starts the app's own clock straight away (the chain keeps going while work is due).
    if (res.httpStatus === 200) { const origin = new URL(req.url).origin; after(async () => { await fetch(`${origin}/api/tick`, { method: 'POST', headers: { 'x-tick-source': 'upload' }, signal: AbortSignal.timeout(20_000) }).catch(() => {}); }); }
    return Response.json(res.body, { status: res.httpStatus });
  } catch (e) {
    console.error('upload failed', e);
    return Response.json({ ok: false, errors: ['Something went wrong on our side. Nothing was sent to guests.'], guests_emailed: 0 }, { status: 500 });
  }
}
