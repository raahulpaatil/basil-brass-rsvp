import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';
import { classifyReply, __resetClassifierState } from '../lib/classify';

const ok = { candidates: [{ content: { parts: [{ text: '{"intent":"coming","plus_ones":1,"dietary":[]}' }] } }] };
let seen: string[] = [];
function stub(rules: Record<string, number>) {
  vi.stubGlobal('fetch', vi.fn(async (_u: string, init: RequestInit) => {
    const key = String((init.headers as any)['x-goog-api-key']); seen.push(key);
    const status = rules[key] ?? 200;
    return new Response(status === 200 ? JSON.stringify(ok) : JSON.stringify({ error: { code: status, message: 'nope' } }), { status });
  }));
}
beforeEach(() => { __resetClassifierState(); seen = []; vi.stubEnv('GEMINI_API_KEY', 'main-key'); vi.stubEnv('GEMINI_API_KEY_BACKUP', 'backup-key'); vi.stubEnv('LANGFUSE_PUBLIC_KEY', ''); vi.stubEnv('LANGFUSE_SECRET_KEY', ''); });
afterEach(() => { vi.unstubAllGlobals(); vi.unstubAllEnvs(); });

describe('backup Gemini key failover', () => {
  it('main key works: backup is never called', async () => {
    stub({});
    const r = await classifyReply('Yes with my wife');
    expect(r.source).toBe('gemini'); expect(seen).toEqual(['main-key']);
  });
  it('main key rate limited on every model: the backup key reads the reply', async () => {
    stub({ 'main-key': 429 });
    const r = await classifyReply('Yes with my wife');
    expect(r.source).toBe('gemini'); expect(seen).toContain('backup-key');
  });
  it('main key rejected (403): the backup key reads the reply', async () => {
    stub({ 'main-key': 403 });
    const r = await classifyReply('Yes with my wife');
    expect(r.source).toBe('gemini'); expect(seen).toEqual(['main-key', 'backup-key']);
  });
  it('both keys failing falls back to the rules reader, naming the backup in the note', async () => {
    stub({ 'main-key': 403, 'backup-key': 429 });
    const r = await classifyReply('Yes with my wife');
    expect(r.source).toBe('rules'); expect(r.note).toMatch(/backup key/);
  });
  it('no backup configured behaves as before', async () => {
    vi.stubEnv('GEMINI_API_KEY_BACKUP', ''); stub({ 'main-key': 403 });
    expect((await classifyReply('Yes')).source).toBe('rules');
  });
});
