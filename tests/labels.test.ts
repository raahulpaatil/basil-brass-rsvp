import { describe, it, expect } from 'vitest';
import { guestStatusLabel, emailStatusLabel, runDisplayStatus, modeBanner } from '../lib/labels';

describe('plain-language labels never claim delivery that did not happen', () => {
  it('log mode says recorded, not delivered; resend mode says sent', () => {
    expect(emailStatusLabel({ direction: 'out', status: 'logged', attempts: 1 }, 'log')).toMatch(/not delivered/i);
    expect(emailStatusLabel({ direction: 'out', status: 'logged', attempts: 1 }, 'log')).not.toMatch(/\bsent\b/i);
    expect(emailStatusLabel({ direction: 'out', status: 'sent', attempts: 1 }, 'resend')).toMatch(/sent/i);
  });
  it('failed emails show the retry state and the give-up point', () => {
    expect(emailStatusLabel({ direction: 'out', status: 'failed', attempts: 1 }, 'log')).toMatch(/retrying.*1 of 3/i);
    expect(emailStatusLabel({ direction: 'out', status: 'failed', attempts: 3 }, 'log')).toMatch(/gave up/i);
    expect(emailStatusLabel({ direction: 'out', status: 'cancelled', attempts: 1, error: 'guest opted out' }, 'log')).toMatch(/cancelled.*opted out/i);
  });
  it('inbound replies show how they were read', () => {
    expect(emailStatusLabel({ direction: 'in', status: 'needs_review', attempts: 0 }, 'log')).toMatch(/fallback.*second look/i);
    expect(emailStatusLabel({ direction: 'in', status: 'ignored_window_closed', attempts: 0 }, 'log')).toMatch(/window closed/i);
  });
  it('guest states are readable', () => {
    expect(guestStatusLabel('pending')).toBe('Waiting for reply');
    expect(guestStatusLabel('unclear_final')).toMatch(/counts as declined/i);
    expect(guestStatusLabel('optout')).toMatch(/opted out/i);
  });
});

describe('run status is derived from time, so an expired run never shows as open', () => {
  const run = (status: string, closes: string) => ({ status, closes_at: closes });
  it('open before close, finalizing after close, closed once closed', () => {
    const now = new Date('2026-01-01T01:00:00Z');
    expect(runDisplayStatus(run('open', '2026-01-01T02:00:00Z'), now).label).toBe('Open');
    expect(runDisplayStatus(run('open', '2026-01-01T00:30:00Z'), now)).toMatchObject({ label: 'Window ended, finalizing', open: false });
    expect(runDisplayStatus(run('closed', '2026-01-01T00:30:00Z'), now)).toMatchObject({ label: 'Closed', open: false });
  });
});

describe('mode banner', () => {
  it('log mode says nothing is delivered; resend says real email, and mentions rerouting without printing addresses', () => {
    expect(modeBanner('log', false)).toMatch(/demo build.*simulated.*nothing is sent/i);
    expect(modeBanner('resend', true)).toMatch(/test inbox/i);
    expect(modeBanner('resend', true)).not.toMatch(/@/);
  });
});
