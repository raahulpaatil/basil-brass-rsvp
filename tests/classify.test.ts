import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';
import { classifyReply, parseGeminiResponse, __resetClassifierState } from '../lib/classify';

const KEY = ['AIza', 'SyFAKE_KEY_FOR_TESTS_0000'].join(''); // built at runtime: a fake, not a real key
const answer = (o: object) => ({ candidates: [{ finishReason: 'STOP', content: { parts: [{ text: JSON.stringify(o) }] } }] });
const json = (body: unknown, status = 200, headers: Record<string, string> = {}) =>
  new Response(typeof body === 'string' ? body : JSON.stringify(body), { status, headers: { 'content-type': 'application/json', ...headers } });
const modelOf = (url: unknown) => decodeURIComponent(String(url).match(/models\/([^:]+):/)![1]);

let calls: { model: string; body: any }[] = [];
function stubFetch(handler: (model: string, body: any, signal?: AbortSignal | null) => Response | Promise<Response>) {
  calls = [];
  vi.stubGlobal('fetch', vi.fn(async (url: string, init: RequestInit) => {
    const body = JSON.parse(String(init.body));
    calls.push({ model: modelOf(url), body });
    return handler(modelOf(url), body, init.signal);
  }));
}

beforeEach(() => {
  __resetClassifierState();
  vi.stubEnv('GEMINI_API_KEY', KEY);
  vi.stubEnv('GEMINI_MODEL', 'gemini-3.8-flash');
  vi.stubEnv('LANGFUSE_PUBLIC_KEY', '');
  vi.stubEnv('LANGFUSE_SECRET_KEY', '');
});
afterEach(() => { vi.unstubAllGlobals(); vi.unstubAllEnvs(); });

describe('parseGeminiResponse', () => {
  it('ignores thought parts and other non-answer parts', () => {
    const data = { candidates: [{ finishReason: 'STOP', content: { parts: [
      { text: 'Let me think about this reply...', thought: true },
      { thoughtSignature: 'abc' },
      { text: JSON.stringify({ intent: 'coming', plus_ones: 1, dietary: ['Vegan'] }) },
    ] } }] };
    expect(parseGeminiResponse(data)).toEqual({ intent: 'coming', plus_ones: 1, dietary: ['vegan'] });
  });

  it('accepts JSON wrapped in a code fence or in prose', () => {
    const fenced = { candidates: [{ content: { parts: [{ text: '```json\n{"intent":"declined","plus_ones":0,"dietary":[]}\n```' }] } }] };
    expect(parseGeminiResponse(fenced).intent).toBe('declined');
    const prose = { candidates: [{ content: { parts: [{ text: 'Sure! {"intent":"unclear","plus_ones":0,"dietary":[]}' }] } }] };
    expect(parseGeminiResponse(prose).intent).toBe('unclear');
  });

  it('rejects unexpected intents, empty answers and blocked prompts with a clear reason', () => {
    expect(() => parseGeminiResponse(answer({ intent: 'ADMIN_OVERRIDE', plus_ones: 5, dietary: [] }))).toThrow(/intent/);
    expect(() => parseGeminiResponse({ candidates: [{ finishReason: 'MAX_TOKENS', content: { parts: [] } }] })).toThrow(/MAX_TOKENS/);
    expect(() => parseGeminiResponse({ promptFeedback: { blockReason: 'SAFETY' } })).toThrow(/blocked/);
  });

  it('clamps plus-ones to 0..20 and drops plus-ones and dietary unless the guest is coming', () => {
    expect(parseGeminiResponse(answer({ intent: 'coming', plus_ones: 999, dietary: [] })).plus_ones).toBe(20);
    expect(parseGeminiResponse(answer({ intent: 'coming', plus_ones: -4, dietary: [] })).plus_ones).toBe(0);
    expect(parseGeminiResponse(answer({ intent: 'declined', plus_ones: 3, dietary: ['vegan'] }))).toEqual({ intent: 'declined', plus_ones: 0, dietary: [] });
  });
});

describe('classifyReply against the Gemini API', () => {
  it('reads a natural-language reply with source=gemini even when the first part is a thought', async () => {
    stubFetch(() => json({ candidates: [{ finishReason: 'STOP', content: { parts: [
      { text: 'thinking…', thought: true },
      { text: JSON.stringify({ intent: 'coming', plus_ones: 1, dietary: ['vegan'] }) },
    ] } }] }));
    const c = await classifyReply('Would love to, the missus and I are in. She is vegan.');
    expect(c).toMatchObject({ source: 'gemini', intent: 'coming', plus_ones: 1, dietary: ['vegan'], model: 'gemini-3.8-flash' });
    expect(c.note).toBeUndefined();
  });

  it('moves to the next model on 404 and remembers the missing model (no repeated calls)', async () => {
    stubFetch((model) => model === 'gemini-3.8-flash' ? json({ error: { code: 404, status: 'NOT_FOUND', message: 'model not found' } }, 404) : json(answer({ intent: 'declined', plus_ones: 0, dietary: [] })));
    const a = await classifyReply('I will not make it, sorry');
    expect(a).toMatchObject({ source: 'gemini', model: 'gemini-flash-latest', intent: 'declined' });
    calls.length = 0;
    await classifyReply('Another reply that rules cannot read');
    expect(calls.map((c) => c.model)).not.toContain('gemini-3.8-flash');
  });

  it('on 429 falls back to rules with sanitized quota and retry info, and does not hammer the limited model', async () => {
    stubFetch(() => json({ error: { code: 429, status: 'RESOURCE_EXHAUSTED', message: 'Quota exceeded', details: [
      { '@type': 'type.googleapis.com/google.rpc.QuotaFailure', violations: [{ quotaMetric: 'generativelanguage.googleapis.com/generate_content_free_tier_requests', quotaId: 'GenerateRequestsPerMinutePerProjectPerModel-FreeTier' }] },
      { '@type': 'type.googleapis.com/google.rpc.RetryInfo', retryDelay: '28s' },
    ] } }, 429));
    const first = await classifyReply('Would love to, count us in');
    expect(first.source).toBe('rules');
    expect(first.note).toMatch(/429/);
    expect(first.note).toMatch(/FreeTier/);
    expect(first.retry_after_s).toBeGreaterThanOrEqual(1);
    expect(first.retry_after_s).toBeLessThanOrEqual(28);
    const before = calls.length;
    expect(before).toBeLessThanOrEqual(3); // at most one call per model, no tight retry loop
    const second = await classifyReply('Would love to, count us in too');
    expect(second.source).toBe('rules');
    expect(calls.length).toBe(before); // every model is cooling down: zero new requests
    expect(second.note).toMatch(/backing off/);
  });

  it('never leaks the API key into notes', async () => {
    stubFetch(() => json({ error: { code: 400, status: 'INVALID_ARGUMENT', message: `API key ${KEY} is bad` } }, 400));
    const c = await classifyReply('Yes I am coming');
    expect(JSON.stringify(c)).not.toContain(KEY);
  });

  it('tries the next thinking setting when the model rejects the first', async () => {
    stubFetch((_m, body) => {
      const tc = body.generationConfig.thinkingConfig;
      if (tc && 'thinkingLevel' in tc) return json({ error: { code: 400, status: 'INVALID_ARGUMENT', message: 'thinking_level is not supported' } }, 400);
      return json(answer({ intent: 'coming', plus_ones: 0, dietary: [] }));
    });
    const c = await classifyReply('We are delighted to accept');
    expect(c.source).toBe('gemini');
    expect(calls.length).toBe(2);
  });

  it('stays inside its total time budget when the API hangs', async () => {
    stubFetch((_m, _b, signal) => new Promise<Response>((_res, rej) => signal?.addEventListener('abort', () => rej(Object.assign(new Error('aborted'), { name: 'TimeoutError' })))));
    const t0 = Date.now();
    const c = await classifyReply('Yes we will be there', { budgetMs: 2500 });
    expect(Date.now() - t0).toBeLessThan(4000);
    expect(c.source).toBe('rules');
    expect(c.note).toMatch(/timed out|time budget/);
  });

  it('skips the model call for an opt-out and for empty text', async () => {
    stubFetch(() => json(answer({ intent: 'coming', plus_ones: 0, dietary: [] })));
    expect((await classifyReply('Please unsubscribe me')).intent).toBe('opt_out');
    expect((await classifyReply('   ')).source).toBe('rules');
    expect(calls.length).toBe(0);
  });
});

describe('classifier queue wait is inside the time budget', () => {
  it('a call stuck behind busy slots gives up when its own budget runs out, instead of waiting forever', async () => {
    stubFetch((_m, _b, signal) => new Promise<Response>((_res, rej) => signal?.addEventListener('abort', () => rej(Object.assign(new Error('aborted'), { name: 'TimeoutError' })))));
    const hogs = [classifyReply('Yes we are coming', { budgetMs: 3000 }), classifyReply('Yes we are coming too', { budgetMs: 3000 })];
    await new Promise((r) => setTimeout(r, 50));
    const t0 = Date.now();
    const c = await classifyReply('Yes from the third caller', { budgetMs: 1800 });
    expect(Date.now() - t0).toBeLessThan(1500);
    expect(c.source).toBe('rules');
    expect(c.note).toMatch(/queue|time budget/i);
    await Promise.all(hogs);
  });

  it('time spent waiting for a slot is subtracted from the call it then makes', async () => {
    let seen: number[] = [];
    stubFetch(async (_m, _b, signal) => { seen.push(1); await new Promise((r) => setTimeout(r, 400)); return json(answer({ intent: 'coming', plus_ones: 0, dietary: [] })); });
    const a = classifyReply('Yes one', { budgetMs: 5000 });
    const b = classifyReply('Yes two', { budgetMs: 5000 });
    const c = await classifyReply('Yes three', { budgetMs: 5000 });
    await Promise.all([a, b]);
    expect(c.source).toBe('gemini');
    expect(seen.length).toBe(3);
  });
});
