import type { Intent } from './classify';

/** One accepted inbound reply, with the reading the classifier gave it. */
export interface ReplyRec {
  id: number;
  rev: number;
  intent: Intent;
  plus_ones: number;
  dietary: string[];
  received_at: Date;
}
export type FoldStatus = 'pending' | 'coming' | 'declined' | 'optout' | 'unclear' | 'unclear_final';
export interface GuestState {
  status: FoldStatus;
  plus_ones: number;
  dietary: string[];
  replied_at: Date | null;
}

/**
 * A guest's state is a pure function of their accepted replies, in arrival (id) order.
 * Always recomputing from the full history means a late re-read of an older reply can never override
 * a newer reply, and an opt-out is permanent.
 *  - opt_out  : permanent; later replies are ignored
 *  - declined : not attending, plus-ones and dietary cleared
 *  - coming   : attending; the first "coming" time fixes reply order for seat priority
 *  - unclear  : only matters while there is no firm answer. 1st = ask once, 2nd = unclear_final (counts as declined)
 */
export function foldReplies(replies: ReplyRec[], baseline?: GuestState): GuestState {
  // A guest who already had a state before reply history was kept (a database upgraded from v1) starts from that state.
  const s: GuestState = baseline ? { ...baseline, dietary: [...baseline.dietary] } : { status: 'pending', plus_ones: 0, dietary: [], replied_at: null };
  for (const r of [...replies].sort((a, b) => a.id - b.id)) {
    if (s.status === 'optout') break;
    if (r.intent === 'opt_out') {
      s.status = 'optout'; s.plus_ones = 0; s.dietary = [];
    } else if (r.intent === 'declined') {
      s.status = 'declined'; s.plus_ones = 0; s.dietary = [];
      s.replied_at = null; // a later yes queues from that later reply, not from the first one
    } else if (r.intent === 'coming') {
      s.status = 'coming'; s.plus_ones = r.plus_ones; s.dietary = r.dietary;
      s.replied_at = s.replied_at ?? r.received_at;
    } else if (s.status === 'pending') {
      s.status = 'unclear';
    } else if (s.status === 'unclear') {
      s.status = 'unclear_final';
    }
  }
  return s;
}
