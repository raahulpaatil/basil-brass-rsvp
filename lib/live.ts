/**
 * The real-email guard. A run is "live" (real email, sent from the connected Gmail) only when ALL of these hold:
 *   1. EMAIL_MODE=gmail (the default is log: nothing real is ever sent), and
 *   2. the run's host_email passes the host policy:
 *        REAL_EMAIL_POLICY=open (default): any well-formed host address on a real domain. A host on a reserved or synthetic
 *          domain (host@example.com, the template's placeholder) is a simulation.
 *        REAL_EMAIL_POLICY=allowlist: only REAL_EMAIL_HOSTS (default: the connected Gmail address). This is the closed switch.
 * Even then, a recipient on a reserved or synthetic domain (example.com, .test, ...) is never sent to for real.
 * Because "open" lets any uploader make the connected mailbox send mail, live events are also limited (see the LIVE_* limits below).
 */
export const DEFAULT_GMAIL = 'rahulmp458@gmail.com';

export const gmailAddress = (): string => (process.env.GMAIL_ADDRESS?.trim() || DEFAULT_GMAIL).toLowerCase();

export function liveHosts(): string[] {
  const raw = process.env.REAL_EMAIL_HOSTS?.trim();
  const list = raw ? raw.split(/[,;\s]+/) : [gmailAddress()];
  return list.map((s) => s.trim().toLowerCase()).filter(Boolean);
}

export const gmailMode = (): boolean => (process.env.EMAIL_MODE || 'log').toLowerCase() === 'gmail';

export const livePolicy = (): 'open' | 'allowlist' => ((process.env.REAL_EMAIL_POLICY || 'open').trim().toLowerCase() === 'allowlist' ? 'allowlist' : 'open');

const ADDRESS = /^[^\s@<>",;]+@[^\s@<>",;]+\.[^\s@<>",;]+$/;

export function isLiveHost(host: unknown): boolean {
  if (!gmailMode() || host == null) return false;
  const h = String(host).trim().toLowerCase();
  if (livePolicy() === 'allowlist') return liveHosts().includes(h);
  return ADDRESS.test(h) && !recipientBlocked(h);
}

/** Limits that keep an open live policy from turning the connected mailbox into a spam relay. */
export const liveMaxGuests = (): number => { const n = Number(process.env.LIVE_MAX_GUESTS); return Number.isFinite(n) && n > 0 ? Math.floor(n) : 30; };
export const LIVE_MAX_RUNS_PER_HOST_DAY = 10;
export const LIVE_MAX_PROBLEM_MAILS_PER_HOST_DAY = 3;

export const isLiveRun = (run: { host_email?: unknown } | null | undefined): boolean => isLiveHost(run?.host_email);

const BLOCKED = /(^|\.)(example\.(com|net|org)|example|test|invalid|localhost)$/i;
/** Reserved and synthetic domains are never emailed for real. */
export function recipientBlocked(to: string): boolean {
  const dom = String(to).trim().toLowerCase().split('@').pop() ?? '';
  return !dom || BLOCKED.test(dom);
}
