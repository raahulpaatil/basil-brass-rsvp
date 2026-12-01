import { describe, it, expect } from 'vitest';
import { foldReplies, type ReplyRec } from '../lib/fold';

let n = 0;
const r = (intent: ReplyRec['intent'], extra: Partial<ReplyRec> = {}): ReplyRec => ({
  id: ++n, rev: n, intent, plus_ones: 0, dietary: [], received_at: new Date(2026, 0, 1, 0, n), ...extra,
});

describe('foldReplies: guest state is a pure function of ordered replies', () => {
  it('no replies means pending', () => {
    expect(foldReplies([]).status).toBe('pending');
  });

  it('coming keeps plus-ones, dietary and the first coming time', () => {
    const a = r('coming', { plus_ones: 1, dietary: ['vegan'] });
    const b = r('coming', { plus_ones: 2, dietary: ['vegan', 'halal'] });
    const s = foldReplies([a, b]);
    expect(s).toMatchObject({ status: 'coming', plus_ones: 2, dietary: ['vegan', 'halal'] });
    expect(s.replied_at).toEqual(a.received_at);
  });

  it('decline clears plus-ones and dietary; a later yes wins (changed mind)', () => {
    const s1 = foldReplies([r('coming', { plus_ones: 2, dietary: ['vegan'] }), r('declined')]);
    expect(s1).toMatchObject({ status: 'declined', plus_ones: 0, dietary: [] });
    const s2 = foldReplies([r('declined'), r('coming', { plus_ones: 1 })]);
    expect(s2).toMatchObject({ status: 'coming', plus_ones: 1 });
  });

  it('first unclear asks once, second unclear is final, further unclear changes nothing', () => {
    expect(foldReplies([r('unclear')]).status).toBe('unclear');
    expect(foldReplies([r('unclear'), r('unclear')]).status).toBe('unclear_final');
    expect(foldReplies([r('unclear'), r('unclear'), r('unclear')]).status).toBe('unclear_final');
  });

  it('unclear then a clear answer resolves it, both yes and no', () => {
    expect(foldReplies([r('unclear'), r('coming', { plus_ones: 1 })]).status).toBe('coming');
    expect(foldReplies([r('unclear'), r('declined')]).status).toBe('declined');
    expect(foldReplies([r('unclear'), r('unclear'), r('coming')]).status).toBe('coming');
  });

  it('an unclear reply never overrides an earlier firm answer', () => {
    expect(foldReplies([r('coming', { plus_ones: 1 }), r('unclear')])).toMatchObject({ status: 'coming', plus_ones: 1 });
    expect(foldReplies([r('declined'), r('unclear')]).status).toBe('declined');
  });

  it('opt-out is permanent: nothing after it counts', () => {
    const s = foldReplies([r('coming', { plus_ones: 2 }), r('opt_out'), r('coming', { plus_ones: 5 })]);
    expect(s).toMatchObject({ status: 'optout', plus_ones: 0, dietary: [] });
  });

  it('order comes from reply id, not array order, so a late re-read of an older reply cannot beat a newer one', () => {
    const older = r('coming', { plus_ones: 1 });
    const newer = r('declined');
    expect(foldReplies([newer, older]).status).toBe('declined');
    // the older reply is re-read and changes reading: still older, still loses
    expect(foldReplies([newer, { ...older, intent: 'unclear' }]).status).toBe('declined');
  });

  it('re-reading the only reply from coming to unclear moves the guest to unclear (the lost-clarification case)', () => {
    const only = r('coming', { plus_ones: 1 });
    expect(foldReplies([only]).status).toBe('coming');
    expect(foldReplies([{ ...only, intent: 'unclear', plus_ones: 0 }]).status).toBe('unclear');
  });
});
