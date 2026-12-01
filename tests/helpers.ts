import { PGlite } from '@electric-sql/pglite';
import type { Db } from '../lib/db';
import type { Classification, ClassifyOpts } from '../lib/classify';
import { startRun, type Deps } from '../lib/engine';

export const t0 = new Date('2026-01-01T00:00:00Z');
export const at = (sec: number) => new Date(t0.getTime() + sec * 1000);
export const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

export async function mkDb(): Promise<Db> {
  const p = new PGlite();
  return { query: async (t, params = []) => (await p.query(t, params)).rows as any[] };
}
export const cls = (intent: Classification['intent'], plus_ones = 0, dietary: string[] = []): Classification => ({ intent, plus_ones, dietary, source: 'gemini', model: 'test-model' });
/** A reading produced when the language model was unavailable and the rules took over. */
export const fb = (intent: Classification['intent'], plus_ones = 0, retry_after_s?: number): Classification => ({ intent, plus_ones, dietary: [], source: 'rules', note: 'gemini: 429 rate limited', ...(retry_after_s ? { retry_after_s } : {}) });

export interface Rig {
  db: Db;
  deps: Deps;
  reading: Map<string, Classification>;
  deliveries: { id: number; to: string; subject: string }[];
  failing: { on: (to: string, subject: string) => boolean };
  classifyCalls: { text: string; opts?: ClassifyOpts }[];
  classifyDelayMs: number;
}
export function rig(db: Db): Rig {
  const r: Rig = { db, reading: new Map(), deliveries: [], failing: { on: () => false }, classifyCalls: [], classifyDelayMs: 0, deps: null as any };
  r.deps = {
    deliver: async (m) => {
      r.deliveries.push({ id: m.id, to: m.to, subject: m.subject });
      return r.failing.on(m.to, m.subject) ? { status: 'failed', error: 'smtp down' } : { status: 'logged', error: null };
    },
    classify: async (text, opts) => {
      r.classifyCalls.push({ text, opts });
      if (r.classifyDelayMs) await sleep(r.classifyDelayMs);
      return r.reading.get(text) ?? cls('unclear');
    },
  };
  return r;
}
export const ev = (over: Record<string, unknown> = {}) => ({ event_id: 'EV-01', event_name: 'Test', venue_capacity: 10, host_email: 'host@example.com', reminder_gap_minutes: 10, rsvp_window_minutes: 60, ...over });
export const guest = (n: number, vip = false) => ({ guest_id: `G00${n}`, name: `Guest ${n}`, email: `g${n}@example.com`, vip });
export async function setup(n = 3, evOver: Record<string, unknown> = {}, vipIdx: number[] = []) {
  const db = await mkDb();
  const r = rig(db);
  const id = await startRun(db, ev(evOver), Array.from({ length: n }, (_, i) => guest(i + 1, vipIdx.includes(i + 1))), t0, r.deps);
  return { db, r, id, deps: r.deps };
}
export const emails = (db: Db, id: string, where = '') => db.query(`SELECT * FROM emails WHERE run_id=$1 ${where} ORDER BY id`, [id]);
export const guestRow = async (db: Db, id: string, g: string) => (await db.query(`SELECT * FROM guests WHERE run_id=$1 AND guest_id=$2`, [id, g]))[0];
export const runRow = async (db: Db, id: string) => (await db.query(`SELECT * FROM runs WHERE id=$1`, [id]))[0];
export function deferred<T>() { let resolve!: (v: T) => void; const promise = new Promise<T>((r) => (resolve = r)); return { promise, resolve }; }
export async function until(fn: () => Promise<boolean>, ms = 2000) {
  const end = Date.now() + ms;
  while (Date.now() < end) { if (await fn()) return; await sleep(10); }
  throw new Error('condition not met in time');
}
