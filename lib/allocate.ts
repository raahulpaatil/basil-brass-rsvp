export type GuestStatus = 'pending' | 'coming' | 'declined' | 'optout' | 'unclear' | 'unclear_final';
export type FinalStatus = 'ATTENDING' | 'DECLINED' | 'WAITLISTED' | 'NO_REPLY';

export interface AllocInput {
  guest_id: string;
  position: number;
  vip: boolean;
  status: GuestStatus;
  plus_ones: number;
  replied_at: Date | null;
}
export interface AllocOutput {
  guest_id: string;
  status: FinalStatus;
  seats: number;
  /** Waitlisted guests only: 1 = first in line (VIP first, then reply order). */
  waitlist_rank?: number;
}

/**
 * Seat rules from the brief:
 * - plus-ones take seats; capacity covers guests and plus-ones together
 * - VIPs first, then everyone else in the order they replied
 * - anyone who does not fit is waitlisted (a party is seated whole or not at all)
 * - the pass continues after a waitlisted party: a later, smaller party may take seats the bigger one could not use.
 *   The run is closed when this runs, so nobody ahead could use those seats anyway; leaving them empty helps no one.
 * - no reply = NO_REPLY; declined, opted out, or still unclear after one clarification = DECLINED (not attending)
 */
export function allocate(guests: AllocInput[], capacity: number): AllocOutput[] {
  const out = new Map<string, AllocOutput>();
  const coming: AllocInput[] = [];
  for (const g of guests) {
    if (g.status === 'coming') coming.push(g);
    else if (g.status === 'pending') out.set(g.guest_id, { guest_id: g.guest_id, status: 'NO_REPLY', seats: 0 });
    else out.set(g.guest_id, { guest_id: g.guest_id, status: 'DECLINED', seats: 0 });
  }
  coming.sort((a, b) => {
    if (a.vip !== b.vip) return a.vip ? -1 : 1;
    const ta = a.replied_at ? a.replied_at.getTime() : Number.MAX_SAFE_INTEGER;
    const tb = b.replied_at ? b.replied_at.getTime() : Number.MAX_SAFE_INTEGER;
    if (ta !== tb) return ta - tb;
    return a.position - b.position;
  });
  let left = capacity;
  let rank = 0;
  for (const g of coming) {
    const party = 1 + Math.max(0, Math.floor(g.plus_ones || 0));
    if (party <= left) {
      left -= party;
      out.set(g.guest_id, { guest_id: g.guest_id, status: 'ATTENDING', seats: party });
    } else {
      out.set(g.guest_id, { guest_id: g.guest_id, status: 'WAITLISTED', seats: 0, waitlist_rank: ++rank });
    }
  }
  return guests.map((g) => out.get(g.guest_id)!);
}
