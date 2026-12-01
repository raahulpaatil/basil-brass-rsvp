// Langfuse tracing over OpenTelemetry (OTLP/HTTP JSON). The legacy /api/public/ingestion trace endpoint was
// sunset on Langfuse Cloud on 2026-11-16, so spans go to POST {LANGFUSE_HOST}/api/public/otel/v1/traces with the
// x-langfuse-ingestion-version: 4 header (Langfuse "migration to v4" page).
//
// The export is awaited under a hard time limit so it finishes before a serverless request ends, and it never throws.
// The outcome is returned so the caller can store it. "ok" only means Langfuse's endpoint answered 2xx;
// it is NOT proof that the trace is visible in the Langfuse UI.

export interface TraceOutcome {
  status: 'ok' | 'failed' | 'skipped';
  http?: number;
  error?: string;
  trace_id?: string;
}

export interface GenerationSpan {
  name: string;
  model?: string;
  input: unknown;
  output: unknown;
  startMs: number;
  endMs: number;
  ok: boolean;
  statusMessage?: string;
  metadata?: Record<string, string | number | boolean>;
}

const EXPORT_TIMEOUT_MS = 3000;

/** Remove anything that looks like a credential from text that may be stored or shown. */
export function sanitize(text: unknown, max = 200): string {
  let s = String(text ?? '');
  const secrets = [process.env.LANGFUSE_PUBLIC_KEY, process.env.LANGFUSE_SECRET_KEY, process.env.GEMINI_API_KEY, process.env.RESEND_API_KEY];
  const pk = process.env.LANGFUSE_PUBLIC_KEY, sk = process.env.LANGFUSE_SECRET_KEY;
  if (pk && sk) secrets.push(Buffer.from(`${pk}:${sk}`).toString('base64'));
  for (const secret of secrets) if (secret && secret.length >= 6) s = s.split(secret).join('[redacted]');
  s = s
    .replace(/\b(pk|sk)-lf-[A-Za-z0-9-]+/g, '[redacted]')
    .replace(/AIza[0-9A-Za-z_-]{10,}/g, '[redacted]')
    .replace(/\bre_[A-Za-z0-9_]{12,}/g, '[redacted]')
    .replace(/Basic\s+[A-Za-z0-9+/=]{12,}/g, 'Basic [redacted]')
    .replace(/Bearer\s+[A-Za-z0-9._-]{12,}/g, 'Bearer [redacted]')
    .replace(/\s+/g, ' ')
    .trim();
  return s.slice(0, max);
}

const hex = (bytes: number) => {
  const a = new Uint8Array(bytes);
  crypto.getRandomValues(a);
  return [...a].map((b) => b.toString(16).padStart(2, '0')).join('');
};
const nano = (ms: number) => (BigInt(Math.max(0, Math.round(ms))) * 1_000_000n).toString();
const str = (key: string, value: string) => ({ key, value: { stringValue: value } });

export function buildOtlpBody(span: GenerationSpan, traceId = hex(16), spanId = hex(8)) {
  const attributes = [
    str('langfuse.trace.name', span.name),
    str('langfuse.observation.type', 'generation'),
    str('langfuse.environment', process.env.VERCEL_ENV || 'local'),
    str('langfuse.observation.level', span.ok ? 'DEFAULT' : 'WARNING'),
    str('langfuse.observation.input', JSON.stringify(span.input)),
    str('langfuse.observation.output', JSON.stringify(span.output)),
    ...(span.model ? [str('langfuse.observation.model.name', span.model)] : []),
    ...(span.statusMessage ? [str('langfuse.observation.status_message', sanitize(span.statusMessage, 300))] : []),
    ...Object.entries(span.metadata ?? {}).map(([k, v]) => str(`langfuse.observation.metadata.${k.replace(/[^A-Za-z0-9_]/g, '_')}`, String(v))),
  ];
  return {
    traceId,
    spanId,
    body: {
      resourceSpans: [{
        resource: { attributes: [str('service.name', 'basil-brass-rsvp')] },
        scopeSpans: [{
          scope: { name: 'basil-brass-rsvp', version: '2' },
          spans: [{
            traceId,
            spanId,
            name: span.name,
            kind: 1,
            startTimeUnixNano: nano(span.startMs),
            endTimeUnixNano: nano(span.endMs),
            attributes,
            status: span.ok ? { code: 1 } : { code: 2, message: sanitize(span.statusMessage ?? 'fallback', 200) },
          }],
        }],
      }],
    },
  };
}

/** The reply text itself is sent to Langfuse only when LANGFUSE_CAPTURE_TEXT=1: guest replies are personal data. */
export function replyPreview(text: string): { chars: number; text?: string } {
  return process.env.LANGFUSE_CAPTURE_TEXT === '1' ? { chars: text.length, text: text.slice(0, 500) } : { chars: text.length };
}

export async function exportSpan(span: GenerationSpan, opts: { timeoutMs?: number } = {}): Promise<TraceOutcome> {
  const pk = process.env.LANGFUSE_PUBLIC_KEY;
  const sk = process.env.LANGFUSE_SECRET_KEY;
  if (!pk || !sk) return { status: 'skipped', error: 'Langfuse keys are not configured' };
  const host = (process.env.LANGFUSE_HOST || 'https://cloud.langfuse.com').replace(/\/$/, '');
  const { body, traceId } = buildOtlpBody(span);
  try {
    const res = await fetch(`${host}/api/public/otel/v1/traces`, {
      method: 'POST',
      headers: {
        'content-type': 'application/json',
        authorization: 'Basic ' + Buffer.from(`${pk}:${sk}`).toString('base64'),
        'x-langfuse-ingestion-version': '4',
      },
      body: JSON.stringify(body),
      signal: AbortSignal.timeout(opts.timeoutMs ?? EXPORT_TIMEOUT_MS),
    });
    const text = await res.text().catch(() => '');
    if (!res.ok) return { status: 'failed', http: res.status, error: sanitize(`http ${res.status}: ${text}`, 240), trace_id: traceId };
    // OTLP partial success: HTTP 200 with rejectedSpans > 0 still means the span was dropped.
    try {
      const j = JSON.parse(text || '{}');
      const rejected = Number(j?.partialSuccess?.rejectedSpans ?? 0);
      if (rejected > 0) return { status: 'failed', http: res.status, error: sanitize(`rejected ${rejected} span(s): ${j?.partialSuccess?.errorMessage ?? ''}`, 240), trace_id: traceId };
    } catch { /* body is optional */ }
    return { status: 'ok', http: res.status, trace_id: traceId };
  } catch (e) {
    return { status: 'failed', error: sanitize(e, 200), trace_id: traceId };
  }
}
