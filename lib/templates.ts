/** Every outgoing email body, as pure functions of the situation. Subjects, the [EVENT-ID] prefix and the Ref footer live elsewhere. */
export const SIG = '\n\nWarm regards,\nThe Basil & Brass Events team';
export const firstName = (name: unknown) => String(name ?? '').trim().split(/\s+/)[0] || 'there';
const plural = (n: number, one: string, many: string) => `${n} ${n === 1 ? one : many}`;
const list = (xs: string[]) => (xs.length <= 1 ? xs.join('') : `${xs.slice(0, -1).join(', ')} and ${xs[xs.length - 1]}`);

export function fmtMin(m: number): string {
  if (m >= 120 && m % 60 === 0) return `${m / 60} hours`;
  const n = Math.round(m * 10) / 10;
  return `${n} ${n === 1 ? 'minute' : 'minutes'}`;
}

const within = (minutes?: number) => (minutes && minutes > 0 ? fmtMin(Math.max(1, Math.round(minutes))) : '');

export const inviteBody = (a: { name: string; eventName: string; windowMinutes: number }) =>
  `Dear ${firstName(a.name)},\n\nWe'd love to have you at ${a.eventName}. Could you reply to this email and let us know:\n\n` +
  `1. Whether you can come\n2. Whether you're bringing anyone, and how many guests\n3. Any dietary requirements\n\n` +
  `Please reply within ${fmtMin(a.windowMinutes)}, when we finalise numbers.` + SIG;

/** minutesLeft = time until replies close, so the guest knows exactly how long they have. */
export const reminderBody = (a: { name: string; eventName: string; n: number; minutesLeft?: number }) => {
  const left = within(a.minutesLeft);
  return a.n >= 2
    ? `Dear ${firstName(a.name)},\n\nThis is our last reminder about ${a.eventName}. We finalise numbers ${left ? `in ${left}` : 'shortly'} and can't hold a seat without your reply. Could you tell us if you're coming, how many guests, and any dietary needs?` + SIG
    : `Dear ${firstName(a.name)},\n\nWe haven't heard from you yet about ${a.eventName}, and we finalise numbers ${left ? `in ${left}` : 'soon'}. Could you let us know if you're coming, how many guests, and any dietary needs? A quick "can't make it" helps just as much.` + SIG;
};

export const clarifyBody = (a: { name: string; eventName: string; minutesLeft?: number }) => {
  const left = within(a.minutesLeft);
  return `Dear ${firstName(a.name)},\n\nThanks for your reply. To make sure we have it right for ${a.eventName}, could you confirm:\n\n` +
    `1. Can you come, yes or no?\n2. If yes, how many guests are you bringing?\n3. Any dietary requirements?` + (left ? `\n\nWe finalise numbers in ${left}.` : '') + SIG;
};

export const confirmedBody = (a: { name: string; eventName: string; seats: number; dietary: string[] }) => {
  const guests = a.seats - 1;
  return `Dear ${firstName(a.name)},\n\n` +
    (guests > 0 ? `You're confirmed for ${a.eventName}: ${a.seats} seats, including your ${plural(guests, 'guest', 'guests')}.` : `You're confirmed for ${a.eventName}.`) +
    (a.dietary.length ? ` We've noted the dietary requirements${guests > 0 ? ' for your party' : ''}: ${list(a.dietary)}.` : '') +
    `\n\nIf your plans change, please tell us as early as you can so we can free up your ${a.seats === 1 ? 'seat' : 'seats'}.` + SIG;
};

export const waitlistBody = (a: { name: string; eventName: string; rank: number; party: number }) =>
  `Dear ${firstName(a.name)},\n\nThanks for replying about ${a.eventName}. ` +
  (a.party > 1
    ? `There aren't enough seats left for your party of ${a.party}, so we can't seat you and your ${plural(a.party - 1, 'guest', 'guests')} yet. You're number ${a.rank} on the waitlist. We keep each party together, so we'll write as soon as there's room for all ${a.party} of you.`
    : `The venue is full, so we can't offer you a seat yet. You're number ${a.rank} on the waitlist, and we'll write straight away if one opens up.`) + SIG;

export const notAttendingBody = (a: { name: string; eventName: string; kind: 'declined' | 'unclear'; hostEmail?: string }) =>
  a.kind === 'declined'
    ? `Dear ${firstName(a.name)},\n\nThanks for letting us know you can't make it to ${a.eventName}. We're sorry we'll miss you.` + SIG
    : `Dear ${firstName(a.name)},\n\nWe weren't able to confirm whether you're coming to ${a.eventName}, so we haven't held a seat. If you'd still like to come, please contact the host${a.hostEmail ? ` at ${a.hostEmail}` : ''} directly. Seats may have filled by then.` + SIG;

export const escalationBody = (a: { eventName: string; guestName: string; guestId: string; guestEmail: string }) =>
  `Dear host,\n\nVIP guest ${a.guestName} (${a.guestId}, ${a.guestEmail}) hadn't replied when the RSVP window for ${a.eventName} closed, so they aren't in the headcount. We haven't contacted them again; follow-up is your call.` + SIG;

/** The structured lines (guest | status | seats, Total headcount, dietary counts) are passed in untouched and are machine-read. */
export const finalLiveBody = (a: { eventName: string; total: number; capacity: number; attending: number; waitlisted: number; declined: number; noReply: number; guests: number; structured: string }) => {
  const parts = [[a.attending, 'attending'], [a.waitlisted, 'waitlisted'], [a.declined, 'not attending'], [a.noReply, 'no reply']].filter(([n]) => Number(n) > 0).map(([n, l]) => `${n} ${l}`);
  return `Dear host,\n\nThe RSVP window for ${a.eventName} has closed. ` +
    (a.total === 0
      ? `Nobody is attending${parts.length ? `: ${parts.join(', ')}` : ''}.`
      : `${a.total >= a.capacity ? `The venue is full: ${a.total} of ${plural(a.capacity, 'seat', 'seats')} filled.` : `Final headcount: ${a.total} of ${plural(a.capacity, 'seat', 'seats')} filled.`} Of the ${a.guests} invited: ${parts.join(', ')}.`) +
    `\n\nDetails (guest | status | seats):\n\n` + a.structured + SIG;
};

export const problemBody = (a: { errors: string[] }) =>
  `Dear host,\n\nWe couldn't start your event because of ` + (a.errors.length === 1 ? `a problem with the guest list file: ${a.errors[0]}` : `these problems with the guest list file:\n\n${a.errors.map((e) => '- ' + e).join('\n')}`) +
  `\n\nNo emails were sent to any guest. Once the file is fixed, upload it again and the invitations will go out.` + SIG;

/** Sent right after an accepted reply (live events). Seats are only final when replies close, so this says what we recorded and when the confirmation follows. */
export const ackBody = (a: { name: string; eventName: string; coming: boolean; seats: number; dietary: string[]; minutesLeft?: number }) => {
  const left = within(a.minutesLeft);
  if (!a.coming) return `Dear ${firstName(a.name)},\n\nThanks for letting us know you can't make it to ${a.eventName}. We've noted it.` + SIG;
  const guests = a.seats - 1;
  return `Dear ${firstName(a.name)},\n\nThanks, we've got your RSVP for ${a.eventName}: ` +
    (guests > 0 ? `you and ${plural(guests, 'guest', 'guests')}, ${a.seats} seats in all.` : `one seat for you.`) +
    (a.dietary.length ? ` We've noted the dietary requirements: ${list(a.dietary)}.` : '') +
    ` We'll confirm your ${a.seats === 1 ? 'seat' : 'seats'} once replies close${left ? ` in ${left}` : ''}. If anything changes before then, just reply to this email.` + SIG;
};

/** A live guest wrote after replies had closed: say so once, and point to the host, who can still make room. */
export const lateBody = (a: { name: string; eventName: string; hostEmail?: string }) =>
  `Dear ${firstName(a.name)},\n\nThanks for your reply about ${a.eventName}. Replies had already closed, so we couldn't count it and your seat status is unchanged. If your plans have changed, please contact the host${a.hostEmail ? ` at ${a.hostEmail}` : ''} directly.` + SIG;
