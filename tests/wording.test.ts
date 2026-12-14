import { describe, it, expect } from 'vitest';
import { fmtMin, reminderBody, clarifyBody, inviteBody, waitlistBody } from '../lib/templates';

describe('time wording in guest emails', () => {
  it('says "1 minute", never "1 minutes"', () => {
    expect(fmtMin(1)).toBe('1 minute');
    expect(fmtMin(2)).toBe('2 minutes');
    expect(fmtMin(1.5)).toBe('1.5 minutes');
    expect(fmtMin(180)).toBe('3 hours');
  });
  it('the last reminder with one minute left reads correctly', () => {
    const b = reminderBody({ name: 'Ananya Rao', eventName: 'Rooftop Supper Club', n: 2, minutesLeft: 1 });
    expect(b).toMatch(/We finalise numbers in 1 minute and/);
    expect(b).not.toMatch(/1 minutes/);
  });
  it('clarification and invitation use the same singular', () => {
    expect(clarifyBody({ name: 'Rohan', eventName: 'X', minutesLeft: 1 })).toMatch(/in 1 minute\./);
    expect(inviteBody({ name: 'Neha', eventName: 'X', windowMinutes: 1 })).toMatch(/within 1 minute,/);
  });
});

describe('waitlist wording', () => {
  it('a party that does not fit is not told the venue is full (seats may still be free)', () => {
    const b = waitlistBody({ name: 'Kabir Singh', eventName: 'Rooftop Supper Club', rank: 1, party: 4 });
    expect(b).not.toMatch(/venue is full/i);
    expect(b).toMatch(/aren't enough seats left for your party of 4,/);
    expect(b).toMatch(/you and your 3 guests/);
    expect(b).toMatch(/number 1 on the waitlist/);
  });
  it('a solo guest is only waitlisted when no seat is left, so "full" stays true there', () => {
    expect(waitlistBody({ name: 'Sara Khan', eventName: 'X', rank: 1, party: 1 })).toMatch(/The venue is full/);
  });
});
