import { describe, it, expect } from 'vitest';
import { fmtMin, reminderBody, clarifyBody, inviteBody } from '../lib/templates';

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
