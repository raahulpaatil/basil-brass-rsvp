import { describe, it, expect } from 'vitest';
import fs from 'node:fs';
import * as T from '../lib/templates';
import { buildFinalReport } from '../lib/report';
import type { AllocOutput } from '../lib/allocate';

/**
 * Renders every outgoing email in realistic situations to results/email-samples.md, for an independent reviewer.
 * Also guards the machine-read lines of the host report. Run:  npx vitest run tests/email-samples.test.ts
 */
interface Sample { id: string; type: string; situation: string; to: string; subject: string; body: string }
const out: Sample[] = [];
let ref = 100;
const add = (type: string, situation: string, to: string, subject: string, body: string) => out.push({ id: `S${String(out.length + 1).padStart(2, '0')}`, type, situation, to, subject, body: `${body}\n\n--\nRef BB-${++ref}` });

const EV = 'Rooftop Supper Club';
const ID = 'RSC-07';

// 1 invitation
add('Invitation', 'Guest invited, 30-minute reply window', 'guest', `[${ID}] Please RSVP: ${EV}`, T.inviteBody({ name: 'Priya Nair', eventName: EV, windowMinutes: 30 }));
add('Invitation', 'Guest invited, 3-hour reply window', 'guest', `[${ID}] Please RSVP: ${EV}`, T.inviteBody({ name: 'Marcus Alvarez', eventName: EV, windowMinutes: 180 }));
// 2 reminders
add('Reminder', 'First reminder, no reply yet', 'guest', `[${ID}] Reminder: please RSVP for ${EV}`, T.reminderBody({ name: 'Priya Nair', eventName: EV, n: 1, minutesLeft: 18 }));
add('Reminder', 'Second (final) reminder, no reply yet', 'guest', `[${ID}] Reminder: please RSVP for ${EV}`, T.reminderBody({ name: 'Priya Nair', eventName: EV, n: 2, minutesLeft: 6 }));
// 3 clarification
add('Clarification request', 'Guest answered "Maybe, let me check"', 'guest', `[${ID}] Quick check on your RSVP`, T.clarifyBody({ name: 'Dev Mehta', eventName: EV, minutesLeft: 12 }));
// 4 confirmed
add('Confirmation', 'Confirmed solo, no dietary needs', 'guest', `[${ID}] You are confirmed: ${EV}`, T.confirmedBody({ name: 'Priya Nair', eventName: EV, seats: 1, dietary: [] }));
add('Confirmation', 'Confirmed with +2 guests, vegetarian and gluten-free', 'guest', `[${ID}] You are confirmed: ${EV}`, T.confirmedBody({ name: 'Marcus Alvarez', eventName: EV, seats: 3, dietary: ['vegetarian', 'gluten-free'] }));
add('Confirmation', 'VIP confirmed with +1, no dietary needs', 'guest', `[${ID}] You are confirmed: ${EV}`, T.confirmedBody({ name: 'Ananya Iyer', eventName: EV, seats: 2, dietary: [] }));
// 5 waitlist
add('Waitlist notice', 'Waitlisted, position 3, party of 3 (guest +2)', 'guest', `[${ID}] You are on the waitlist`, T.waitlistBody({ name: 'Rohan Gupta', eventName: EV, rank: 3, party: 3 }));
add('Waitlist notice', 'Waitlisted, position 1, solo guest', 'guest', `[${ID}] You are on the waitlist`, T.waitlistBody({ name: 'Sara Khan', eventName: EV, rank: 1, party: 1 }));
// 6 not attending
add('Decline acknowledgement', 'Guest declined', 'guest', `[${ID}] Your RSVP for ${EV}`, T.notAttendingBody({ name: 'Kabir Shah', eventName: EV, kind: 'declined' }));
add('Could-not-confirm notice', 'Guest still unclear after the clarification, so no seat held', 'guest', `[${ID}] Your RSVP for ${EV}`, T.notAttendingBody({ name: 'Dev Mehta', eventName: EV, kind: 'unclear', hostEmail: 'events@rooftopsupperclub.example' }));
// 7 escalation
add('VIP escalation (host)', 'VIP never replied before the window closed', 'host', `[${ID}] ESCALATION [G004]`, T.escalationBody({ eventName: EV, guestName: 'Ananya Iyer', guestId: 'G004', guestEmail: 'ananya.iyer@gmail.com' }));
// 8 final headcount
const rows = (...r: [string, AllocOutput['status'], number, number?][]): AllocOutput[] => r.map(([guest_id, status, seats, waitlist_rank]) => ({ guest_id, status, seats, ...(waitlist_rank ? { waitlist_rank } : {}) }));
const diet = (m: Record<string, string[]>) => new Map(Object.entries(m));
function finalSample(situation: string, capacity: number, result: AllocOutput[], d: Map<string, string[]>) {
  const rep = buildFinalReport(ID, result, d);
  const count = (st: string) => result.filter((x) => x.status === st).length;
  add('Final headcount (host)', situation, 'host', rep.subject, T.finalLiveBody({ eventName: EV, total: rep.total, capacity, attending: count('ATTENDING'), waitlisted: count('WAITLISTED'), declined: count('DECLINED'), noReply: count('NO_REPLY'), guests: result.length, structured: rep.body }));
  return rep;
}
const mixed = finalSample('Full house with waitlist, declines, a no-reply and a dietary mix', 12,
  rows(['G001', 'ATTENDING', 3], ['G002', 'ATTENDING', 1], ['G003', 'ATTENDING', 2], ['G004', 'NO_REPLY', 0], ['G005', 'WAITLISTED', 0, 1], ['G006', 'WAITLISTED', 0, 2], ['G007', 'DECLINED', 0], ['G008', 'ATTENDING', 6]),
  diet({ G001: ['vegetarian', 'gluten-free'], G002: ['vegan'], G003: ['vegetarian'], G008: ['nut allergy'] }));
const empty = finalSample('Nobody attending (everyone declined)', 10, rows(['G001', 'DECLINED', 0], ['G002', 'DECLINED', 0]), diet({}));
// 9 invalid file
add('Invalid-file error (host)', 'Guests sheet missing', 'host', '[RSC-07] Problem with your guest list file', T.problemBody({ errors: ['Missing sheet "Guests".'] }));
add('Invalid-file error (host)', 'Several problems in one file', 'host', '[RSC-07] Problem with your guest list file', T.problemBody({ errors: ['Guests row 4 (G003): no email address.', 'Guests row 7 (G006): "priya.at.gmail.com" is not a valid email address.', 'venue_capacity must be a whole number greater than 0.'] }));

describe('email samples', () => {
  it('renders every template and keeps the machine-read host report lines exactly', () => {
    expect(mixed.body).toBe(['G001 | ATTENDING | 3', 'G002 | ATTENDING | 1', 'G003 | ATTENDING | 2', 'G004 | NO_REPLY | 0', 'G005 | WAITLISTED | 0', 'G006 | WAITLISTED | 0', 'G007 | DECLINED | 0', 'G008 | ATTENDING | 6', '', 'Total headcount: 12', '', 'Dietary requirements:', 'vegetarian: 2', 'gluten-free: 1', 'nut allergy: 1', 'vegan: 1'].join('\n'));
    const finalMail = out.find((s) => s.situation.startsWith('Full house'))!;
    expect(finalMail.body).toContain(mixed.body);
    expect(out.find((s) => s.situation.startsWith('Nobody'))!.body).toContain('G001 | DECLINED | 0\nG002 | DECLINED | 0\n\nTotal headcount: 0\n\nDietary requirements:\nnone');
    expect(empty.total).toBe(0);
    for (const s of out) {
      expect(s.subject).toMatch(/^\[RSC-07\]/);
      expect(s.body).toMatch(/\n--\nRef BB-\d+$/);
      expect(s.body).not.toMatch(/[—–]/);                       // no em or en dashes
    }
    const md = ['# Outgoing email samples', '', `Rendered from lib/templates.ts. ${out.length} samples. Guest names, addresses and event data are invented. The "Ref BB-n" footer is added by the sender.`, '',
      ...out.flatMap((s) => [`## ${s.id} · ${s.type}`, `Situation: ${s.situation}`, `To: ${s.to}`, `Subject: ${s.subject}`, '', '```', s.body, '```', ''])].join('\n');
    fs.mkdirSync('results', { recursive: true });
    fs.writeFileSync('results/email-samples.md', md);
  });
});
