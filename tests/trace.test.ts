import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';
import { exportSpan, buildOtlpBody, replyPreview, sanitize, type GenerationSpan } from '../lib/trace';

const PK = ['pk', 'lf-fake-public-0000'].join('-'); // fakes built at runtime
const SK = ['sk', 'lf-fake-secret-1111'].join('-');
const span: GenerationSpan = {
  name: 'classify-reply', model: 'gemini-3.8-flash', input: { chars: 12 }, output: { intent: 'coming' },
  startMs: 1_700_000_000_000, endMs: 1_700_000_000_450, ok: true,
};

let seen: { url: string; init: RequestInit }[] = [];
function stub(res: () => Response | Promise<Response>) {
  seen = [];
  vi.stubGlobal('fetch', vi.fn(async (url: string, init: RequestInit) => { seen.push({ url, init }); return res(); }));
}
const attr = (body: any, key: string) => body.resourceSpans[0].scopeSpans[0].spans[0].attributes.find((a: any) => a.key === key)?.value.stringValue;

beforeEach(() => {
  vi.stubEnv('LANGFUSE_PUBLIC_KEY', PK);
  vi.stubEnv('LANGFUSE_SECRET_KEY', SK);
  vi.stubEnv('LANGFUSE_HOST', 'https://cloud.langfuse.com/');
  vi.stubEnv('LANGFUSE_CAPTURE_TEXT', '');
});
afterEach(() => { vi.unstubAllGlobals(); vi.unstubAllEnvs(); });

describe('Langfuse OTEL export (legacy /api/public/ingestion is sunset)', () => {
  it('builds an OTLP/JSON span with valid ids, nanosecond times and Langfuse attributes', () => {
    const { body, traceId, spanId } = buildOtlpBody(span);
    const s = body.resourceSpans[0].scopeSpans[0].spans[0];
    expect(traceId).toMatch(/^[0-9a-f]{32}$/);
    expect(spanId).toMatch(/^[0-9a-f]{16}$/);
    expect(s.startTimeUnixNano).toBe('1700000000000000000');
    expect(s.endTimeUnixNano).toBe('1700000000450000000');
    expect(attr(body, 'langfuse.observation.type')).toBe('generation');
    expect(attr(body, 'langfuse.observation.model.name')).toBe('gemini-3.8-flash');
    expect(attr(body, 'langfuse.trace.name')).toBe('classify-reply');
    expect(JSON.parse(attr(body, 'langfuse.observation.output'))).toEqual({ intent: 'coming' });
  });

  it('posts to the OTEL traces endpoint with Basic auth and the v4 ingestion header', async () => {
    stub(() => new Response('{}', { status: 200 }));
    const out = await exportSpan(span);
    expect(out).toMatchObject({ status: 'ok', http: 200 });
    expect(seen).toHaveLength(1);
    expect(seen[0].url).toBe('https://cloud.langfuse.com/api/public/otel/v1/traces');
    const h = seen[0].init.headers as Record<string, string>;
    expect(h.authorization).toBe('Basic ' + Buffer.from(`${PK}:${SK}`).toString('base64'));
    expect(h['x-langfuse-ingestion-version']).toBe('4');
    expect(h['content-type']).toBe('application/json');
    expect(seen[0].init.method).toBe('POST');
  });

  it('is skipped, without any network call, when keys are missing', async () => {
    vi.stubEnv('LANGFUSE_SECRET_KEY', '');
    stub(() => new Response('{}'));
    expect(await exportSpan(span)).toMatchObject({ status: 'skipped' });
    expect(seen).toHaveLength(0);
  });

  it('records a rejected export as failed, with no credentials or auth header in the error', async () => {
    const auth = Buffer.from(`${PK}:${SK}`).toString('base64');
    stub(() => new Response(`{"message":"Invalid credentials ${PK} ${SK} Basic ${auth}"}`, { status: 401 }));
    const out = await exportSpan(span);
    expect(out.status).toBe('failed');
    expect(out.http).toBe(401);
    const text = JSON.stringify(out);
    for (const secret of [PK, SK, auth]) expect(text).not.toContain(secret);
  });

  it('treats OTLP partial success (spans rejected inside a 200) as failed', async () => {
    stub(() => new Response(JSON.stringify({ partialSuccess: { rejectedSpans: 1, errorMessage: 'bad span' } }), { status: 200 }));
    expect(await exportSpan(span)).toMatchObject({ status: 'failed', http: 200 });
  });

  it('never throws on a network error and gives up within the time limit', async () => {
    vi.stubGlobal('fetch', vi.fn((_u: string, init: RequestInit) => new Promise((_r, rej) => init.signal?.addEventListener('abort', () => rej(new Error('aborted'))))));
    const t0 = Date.now();
    const out = await exportSpan(span, { timeoutMs: 150 });
    expect(Date.now() - t0).toBeLessThan(1500);
    expect(out.status).toBe('failed');
  });

  it('does not send the guest reply text unless explicitly enabled', () => {
    expect(replyPreview('I am vegan and bringing my wife')).toEqual({ chars: 31 });
    vi.stubEnv('LANGFUSE_CAPTURE_TEXT', '1');
    expect(replyPreview('hello')).toEqual({ chars: 5, text: 'hello' });
  });

  it('sanitize removes key-shaped strings and configured secrets', () => {
    vi.stubEnv('GEMINI_API_KEY', 'my-custom-secret-value');
    const s = sanitize(`x ${['AIza', 'SyABCDEFGHIJKLMNOP'].join('')} y my-custom-secret-value z ${PK} ${SK} Bearer abcdefghijklmnop`);
    for (const bad of ['AIzaSy', 'my-custom-secret-value', PK, SK, 'abcdefghijklmnop']) expect(s).not.toContain(bad);
  });
});
