// Best-effort Langfuse tracing through its public ingestion API. Never throws, never blocks the app.
export async function trace(name: string, input: unknown, output: unknown, meta: Record<string, unknown> = {}) {
  const pk = process.env.LANGFUSE_PUBLIC_KEY;
  const sk = process.env.LANGFUSE_SECRET_KEY;
  if (!pk || !sk) return;
  const host = (process.env.LANGFUSE_HOST || 'https://cloud.langfuse.com').replace(/\/$/, '');
  const id = crypto.randomUUID();
  const now = new Date().toISOString();
  try {
    await fetch(`${host}/api/public/ingestion`, {
      method: 'POST',
      headers: { 'content-type': 'application/json', authorization: 'Basic ' + Buffer.from(`${pk}:${sk}`).toString('base64') },
      body: JSON.stringify({
        batch: [{ id: crypto.randomUUID(), type: 'trace-create', timestamp: now, body: { id, name, input, output, metadata: meta } }],
      }),
      signal: AbortSignal.timeout(4000),
    });
  } catch {
    /* tracing must never break a request */
  }
}
