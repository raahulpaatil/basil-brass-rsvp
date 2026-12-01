/**
 * The real-email guard. A run is "live" (real email, from the host's Gmail) only when ALL of these hold:
 *   1. EMAIL_MODE=gmail (the default is log: nothing real is ever sent), and
 *   2. the run's host_email is on the approved list (REAL_EMAIL_HOSTS, default: the connected Gmail address).
 * Even then, a recipient on a reserved or synthetic domain (example.com, .test, ...) is never sent to for real.
 * Every other run, in every mode, stays simulated.
 */
export const DEFAULT_GMAIL = 'rahulmp458@gmail.com';

export const gmailAddress = (): string => (process.env.GMAIL_ADDRESS?.trim() || DEFAULT_GMAIL).toLowerCase();

export function liveHosts(): string[] {
  const raw = process.env.REAL_EMAIL_HOSTS?.trim();
  const list = raw ? raw.split(/[,;\s]+/) : [gmailAddress()];
  return list.map((s) => s.trim().toLowerCase()).filter(Boolean);
}

export const gmailMode = (): boolean => (process.env.EMAIL_MODE || 'log').toLowerCase() === 'gmail';

export function isLiveHost(host: unknown): boolean {
  if (!gmailMode() || host == null) return false;
  return liveHosts().includes(String(host).trim().toLowerCase());
}

export const isLiveRun = (run: { host_email?: unknown } | null | undefined): boolean => isLiveHost(run?.host_email);

const BLOCKED = /(^|\.)(example\.(com|net|org)|example|test|invalid|localhost)$/i;
/** Reserved and synthetic domains are never emailed for real. */
export function recipientBlocked(to: string): boolean {
  const dom = String(to).trim().toLowerCase().split('@').pop() ?? '';
  return !dom || BLOCKED.test(dom);
}
