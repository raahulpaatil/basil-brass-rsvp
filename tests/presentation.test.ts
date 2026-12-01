import { describe, it, expect } from 'vitest';
import fs from 'node:fs';
import { isTestEvent, journeySteps, replyReadLabel, modeBanner, emailStatusLabel } from '../lib/labels';
import { parseWorkbook } from '../lib/validate';
import robots from '../app/robots';
// @ts-ignore plain JS config file without types
import nextConfig from '../next.config.mjs';

describe('test events stay out of the default event list (data is kept, only hidden)', () => {
  it('hides golden-harness runs and shows normal events', () => {
    expect(isTestEvent({ event_id: 'GLD-2026-L1', event_name: 'Golden GLD-2026-L1' })).toBe(true);
    expect(isTestEvent({ event_id: 'gld-x', event_name: 'Anything' })).toBe(true);
    expect(isTestEvent({ event_id: 'EV-01', event_name: 'Golden Gala Night' })).toBe(false);
    expect(isTestEvent({ event_id: 'EV-01', event_name: 'Annual Client Dinner' })).toBe(false);
    expect(isTestEvent({ event_id: 'EV-01', event_name: 'Annual Client Dinner', created_at: '2026-12-01T05:00:00Z' })).toBe(false);
  });
  it('also hides development runs created before the public release (kept in the database)', () => {
    expect(isTestEvent({ event_id: 'EV-01', event_name: 'Annual Client Dinner', created_at: '2026-11-30T21:14:00Z' })).toBe(true);
    expect(isTestEvent({ event_id: 'P2', event_name: 'Golden P2', created_at: new Date('2026-11-30T20:35:00Z') })).toBe(true);
  });
});

describe('search engines are told to stay away', () => {
  it('robots.txt disallows everything and pages carry X-Robots-Tag noindex', async () => {
    expect(robots().rules).toMatchObject({ userAgent: '*', disallow: '/' });
    const h = await (nextConfig as any).headers();
    const all = JSON.stringify(h);
    expect(all).toMatch(/X-Robots-Tag/);
    expect(all).toMatch(/noindex/);
  });
});

describe('product copy stays honest and free of developer wording', () => {
  it('demo notice says emails are simulated and nothing is sent', () => {
    expect(modeBanner('log', false)).toMatch(/demo build.*simulated.*nothing is sent/i);
    expect(modeBanner('log', false)).not.toMatch(/api|POST|gemini|log mode/i);
  });
  it('simulated emails are labelled simulated, never sent', () => {
    const l = emailStatusLabel({ direction: 'out', status: 'logged', attempts: 1 }, 'log');
    expect(l).toMatch(/simulated/i);
    expect(l).toMatch(/not delivered/i);
    expect(l).not.toMatch(/demo mode|\bsent\b/i);
  });
  it('reply reading is described plainly, with no model names or quota notes', () => {
    const ai = replyReadLabel({ intent: 'coming', plus_ones: 1, source: 'gemini', model: 'gemini-3.8-flash', note: null });
    expect(ai).toMatch(/Coming/);
    expect(ai).not.toMatch(/gemini|429|model/i);
    const rules = replyReadLabel({ intent: 'declined', plus_ones: 0, source: 'rules', model: null, note: 'gemini 429 backing off' });
    expect(rules).toMatch(/Declined/);
    expect(rules).toMatch(/backup/i);
    expect(rules).not.toMatch(/gemini|429/i);
  });
});

describe('journey steps tell the host where the event stands', () => {
  const run = (o: any = {}) => ({ status: 'open', closes_at: '2030-01-01T00:00:00Z', ...o });
  const g = (status: string) => ({ status });
  const inv = (status: string) => ({ direction: 'out', kind: 'invite', status });
  it('open event with invitations out and some replies', () => {
    const s = journeySteps({ run: run(), guests: [g('coming'), g('pending'), g('declined')], emails: [inv('logged'), inv('logged'), inv('logged')], open: true, hasFinal: false });
    expect(s.map((x) => x.key)).toEqual(['upload', 'invite', 'replies', 'headcount', 'report']);
    expect(s.map((x) => x.state)).toEqual(['done', 'done', 'active', 'pending', 'pending']);
    expect(s[1].detail).toMatch(/3 of 3/);
    expect(s[2].detail).toMatch(/2 of 3/);
  });
  it('invitations still queued keeps step 2 active', () => {
    const s = journeySteps({ run: run(), guests: [g('pending'), g('pending')], emails: [inv('logged'), inv('queued')], open: true, hasFinal: false });
    expect(s[1].state).toBe('active');
    expect(s[1].detail).toMatch(/1 of 2/);
  });
  it('closed event with report is all done', () => {
    const s = journeySteps({ run: run({ status: 'closed' }), guests: [g('coming')], emails: [inv('logged')], open: false, hasFinal: true });
    expect(s.every((x) => x.state === 'done')).toBe(true);
  });
  it('closed without report yet makes the report step active', () => {
    const s = journeySteps({ run: run({ status: 'closed' }), guests: [g('coming')], emails: [inv('logged')], open: false, hasFinal: false });
    expect(s.map((x) => x.state)).toEqual(['done', 'done', 'done', 'done', 'active']);
  });
});

describe('sample event for first-time visitors', () => {
  it('parses cleanly, uses only example.com addresses and has a mix of guests', () => {
    const buf = fs.readFileSync(new URL('../public/BasilBrass_Sample_Event.xlsx', import.meta.url));
    const r = parseWorkbook(buf, 'BasilBrass_Sample_Event.xlsx');
    expect(r.errors).toEqual([]);
    expect(r.guests!.length).toBeGreaterThanOrEqual(6);
    expect(r.guests!.every((x: any) => /@example\.com$/.test(x.email))).toBe(true);
    expect(r.event!.host_email).toMatch(/@example\.com$/);
  });
});
