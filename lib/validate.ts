import * as XLSX from 'xlsx';

export interface EventInfo {
  event_id: string;
  event_name: string;
  venue_capacity: number;
  host_email: string;
  reminder_gap_minutes: number;
  rsvp_window_minutes: number;
}
export interface GuestInfo {
  guest_id: string;
  name: string;
  email: string;
  vip: boolean;
}
export interface ParseResult {
  ok: boolean;
  errors: string[];
  event?: EventInfo;
  guests?: GuestInfo[];
  hostEmail?: string;
  eventId?: string;
}

export const MAX_BYTES = 2 * 1024 * 1024;
export const MAX_GUESTS = 500;
const EMAIL_RE = /^[^\s@<>(),;:"\\]+@[^\s@<>(),;:"\\]+\.[^\s@<>(),;:"\\]{2,}$/;

export function isEmail(v: string): boolean {
  return EMAIL_RE.test(v.trim()) && v.trim().length <= 254;
}

const norm = (s: unknown) => String(s ?? '').trim().toLowerCase().replace(/[\s-]+/g, '_');
const str = (v: unknown) => String(v ?? '').replace(/\s+/g, ' ').trim();

function num(v: unknown): number {
  if (typeof v === 'number') return v;
  const s = String(v ?? '').trim();
  if (s === '' || !/^[+-]?\d+(\.\d+)?$/.test(s)) return NaN;
  return Number(s);
}

function pickRows(ws: XLSX.WorkSheet): Record<string, unknown>[] {
  const rows = XLSX.utils.sheet_to_json<Record<string, unknown>>(ws, { defval: '', raw: true });
  return rows.map((r) => {
    const o: Record<string, unknown> = {};
    for (const [k, v] of Object.entries(r)) o[norm(k)] = v;
    return o;
  });
}

function headers(ws: XLSX.WorkSheet): string[] {
  const h = XLSX.utils.sheet_to_json<unknown[]>(ws, { header: 1, defval: '' })[0] ?? [];
  return (h as unknown[]).map(norm).filter(Boolean);
}

export function parseWorkbook(buf: Buffer, filename = ''): ParseResult {
  const errors: string[] = [];
  const fail = (extra: Partial<ParseResult> = {}): ParseResult => ({ ok: false, errors, ...extra });

  if (!buf || buf.length === 0) {
    errors.push('The uploaded file is empty.');
    return fail();
  }
  if (buf.length > MAX_BYTES) {
    errors.push('The file is too large (limit 2 MB).');
    return fail();
  }
  const isZip = buf[0] === 0x50 && buf[1] === 0x4b;
  if (!isZip || (filename && !/\.xlsx$/i.test(filename))) {
    errors.push('The file is not an Excel .xlsx workbook. Please upload the event template (.xlsx).');
    return fail();
  }

  let wb: XLSX.WorkBook;
  try {
    wb = XLSX.read(buf, { type: 'buffer' });
  } catch {
    errors.push('The file could not be read as an Excel workbook. It may be corrupted.');
    return fail();
  }

  const sheetByName = new Map<string, XLSX.WorkSheet>();
  for (const name of wb.SheetNames) sheetByName.set(norm(name), wb.Sheets[name]);
  const guestWs = sheetByName.get('guests');
  const eventWs = sheetByName.get('event');
  if (!guestWs) errors.push('Missing sheet "Guests".');
  if (!eventWs) errors.push('Missing sheet "Event".');

  let event: EventInfo | undefined;
  let hostEmail: string | undefined;
  let eventId: string | undefined;

  if (eventWs) {
    const need = ['event_id', 'event_name', 'venue_capacity', 'host_email', 'reminder_gap_minutes', 'rsvp_window_minutes'];
    const have = new Set(headers(eventWs));
    const missing = need.filter((c) => !have.has(c));
    const rows = pickRows(eventWs).filter((r) => Object.values(r).some((v) => str(v) !== ''));
    if (missing.length) errors.push(`Sheet "Event" is missing column(s): ${missing.join(', ')}.`);
    if (rows.length === 0) {
      errors.push('Sheet "Event" has no event row.');
    } else {
      const r = rows[0];
      if (rows.length > 1) errors.push(`Sheet "Event" must contain exactly one event row (found ${rows.length}).`);
      const eid = str(r.event_id);
      const ename = str(r.event_name);
      const he = str(r.host_email);
      const cap = num(r.venue_capacity);
      const gap = num(r.reminder_gap_minutes);
      const win = num(r.rsvp_window_minutes);
      if (/^[A-Za-z0-9._-]{1,40}$/.test(eid)) eventId = eid;
      if (he && isEmail(he)) hostEmail = he;
      let evOk = true;
      if (!eid) { errors.push('Event has no event_id.'); evOk = false; }
      else if (!eventId) { errors.push('event_id may only contain letters, numbers, dot, dash and underscore (max 40 characters).'); evOk = false; }
      if (!ename) { errors.push('Event has no event_name.'); evOk = false; }
      if (!Number.isInteger(cap) || cap <= 0) { errors.push('venue_capacity must be a whole number greater than 0.'); evOk = false; }
      else if (cap > 100000) { errors.push('venue_capacity is unrealistically large.'); evOk = false; }
      if (!he) { errors.push('Event has no host_email, so there is nobody to report to.'); evOk = false; }
      else if (!hostEmail) { errors.push(`host_email "${he}" is not a valid email address.`); evOk = false; }
      if (!Number.isFinite(gap) || gap <= 0) { errors.push('reminder_gap_minutes must be a number greater than 0.'); evOk = false; }
      if (!Number.isFinite(win) || win <= 0) { errors.push('rsvp_window_minutes must be a number greater than 0.'); evOk = false; }
      else if (win > 60 * 24 * 30) { errors.push('rsvp_window_minutes must be 30 days or less.'); evOk = false; }
      if (evOk && rows.length === 1) {
        event = { event_id: eid, event_name: ename, venue_capacity: cap, host_email: he, reminder_gap_minutes: gap, rsvp_window_minutes: win };
      }
    }
  }

  const guests: GuestInfo[] = [];
  if (guestWs) {
    const need = ['guest_id', 'name', 'email', 'vip'];
    const have = new Set(headers(guestWs));
    const missing = need.filter((c) => !have.has(c));
    if (missing.length) errors.push(`Sheet "Guests" is missing column(s): ${missing.join(', ')}.`);
    const rows = pickRows(guestWs).filter((r) => Object.values(r).some((v) => str(v) !== ''));
    if (rows.length === 0) {
      errors.push('Sheet "Guests" has no guests.');
    } else if (rows.length > MAX_GUESTS) {
      errors.push(`Sheet "Guests" has more than ${MAX_GUESTS} guests.`);
    } else if (!missing.length) {
      const seen = new Set<string>();
      rows.forEach((r, i) => {
        const line = i + 2;
        const gid = str(r.guest_id);
        const email = str(r.email);
        const vipRaw = str(r.vip).toLowerCase();
        const tag = gid ? ` (${gid})` : '';
        let bad = false;
        if (!gid) { errors.push(`Guests row ${line}: guest_id is empty.`); bad = true; }
        else if (seen.has(gid.toLowerCase())) { errors.push(`Guests row ${line}: duplicate guest_id "${gid}".`); bad = true; }
        else seen.add(gid.toLowerCase());
        if (!email) { errors.push(`Guests row ${line}${tag}: no email address.`); bad = true; }
        else if (!isEmail(email)) { errors.push(`Guests row ${line}${tag}: "${email}" is not a valid email address.`); bad = true; }
        let vip = false;
        if (['yes', 'y', 'true', '1'].includes(vipRaw)) vip = true;
        else if (['', 'no', 'n', 'false', '0'].includes(vipRaw)) vip = false;
        else { errors.push(`Guests row ${line}${tag}: vip must be Yes or No (found "${vipRaw}").`); bad = true; }
        if (!bad) guests.push({ guest_id: gid, name: str(r.name) || gid, email, vip });
      });
    }
  }

  if (errors.length) return fail({ hostEmail, eventId });
  return { ok: true, errors: [], event, guests, hostEmail, eventId };
}
