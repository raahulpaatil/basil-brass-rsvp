import { sanitize } from './trace';
import { gmailAddress } from './live';

/**
 * Gmail REST client (no SDK). Credentials come ONLY from env, so the OAuth client can be dropped in with no code change:
 *   GOOGLE_OAUTH_CLIENT_ID, GOOGLE_OAUTH_CLIENT_SECRET, GOOGLE_OAUTH_REFRESH_TOKEN
 * Scopes needed: gmail.send (send) and gmail.readonly (read the inbox, and check "already sent" on a retry).
 * gmail.modify is deliberately NOT needed: polling never marks mail read; de-duplication is kept in our own table.
 */
export const SCOPE_SEND = 'https://www.googleapis.com/auth/gmail.send';
export const SCOPE_READ = 'https://www.googleapis.com/auth/gmail.readonly';
const API = 'https://gmail.googleapis.com/gmail/v1/users/me';

export function gmailConfigured(): boolean {
  return !!(process.env.GOOGLE_OAUTH_CLIENT_ID && process.env.GOOGLE_OAUTH_CLIENT_SECRET && process.env.GOOGLE_OAUTH_REFRESH_TOKEN);
}

export function scopesOk(granted: string): { send: boolean; read: boolean } {
  const s = granted.split(/\s+/);
  const full = s.includes('https://mail.google.com/');
  const modify = s.includes('https://www.googleapis.com/auth/gmail.modify');
  return { send: full || modify || s.includes(SCOPE_SEND), read: full || modify || s.includes(SCOPE_READ) };
}

let cached: { token: string; exp: number; scope: string } | null = null;
export function resetGmailTokenCache() { cached = null; }

async function token(): Promise<{ token: string; scope: string }> {
  if (!gmailConfigured()) throw new Error('Gmail is not configured (GOOGLE_OAUTH_* env vars are missing)');
  if (cached && cached.exp > Date.now() + 60_000) return cached;
  const res = await fetch('https://oauth2.googleapis.com/token', {
    method: 'POST',
    headers: { 'content-type': 'application/x-www-form-urlencoded' },
    body: new URLSearchParams({
      client_id: process.env.GOOGLE_OAUTH_CLIENT_ID!, client_secret: process.env.GOOGLE_OAUTH_CLIENT_SECRET!,
      refresh_token: process.env.GOOGLE_OAUTH_REFRESH_TOKEN!, grant_type: 'refresh_token',
    }),
    signal: AbortSignal.timeout(10_000),
  });
  if (!res.ok) throw new Error(sanitize(`google token ${res.status}: ${await res.text()}`, 160));
  const j: any = await res.json();
  cached = { token: String(j.access_token), exp: Date.now() + Number(j.expires_in ?? 3000) * 1000, scope: String(j.scope ?? '') };
  return cached;
}

async function api(path: string, init: RequestInit = {}): Promise<any> {
  const t = await token();
  const res = await fetch(`${API}${path}`, { ...init, headers: { ...(init.headers as Record<string, string>), authorization: `Bearer ${t.token}`, 'content-type': 'application/json' }, signal: AbortSignal.timeout(15_000) });
  if (!res.ok) throw new Error(sanitize(`gmail ${res.status}: ${await res.text()}`, 160));
  return res.json();
}

/** Which scopes did the stored refresh token actually get? (never returns the token itself) */
export async function grantedScopes(): Promise<{ send: boolean; read: boolean }> {
  resetGmailTokenCache();
  return scopesOk((await token()).scope);
}

/* ---------- building and parsing messages ---------- */

const clean = (s: string) => s.replace(/[\r\n]+/g, ' ').trim();
const encSubject = (s: string) => (/^[\x20-\x7e]*$/.test(s) ? s : `=?UTF-8?B?${Buffer.from(s, 'utf8').toString('base64')}?=`);

export interface RawIn { from: string; fromName?: string; to: string; subject: string; body: string; ref: string }
export function buildRaw(m: RawIn): string {
  if (/[\r\n<>,;]/.test(m.to)) throw new Error('invalid recipient');
  const body = `${m.body}\n\n--\nRef ${m.ref}`;
  const wrapped = Buffer.from(body, 'utf8').toString('base64').replace(/(.{76})/g, '$1\r\n');
  const name = m.fromName ? `"${clean(m.fromName).replace(/"/g, '')}" ` : '';
  return [
    `From: ${name}<${m.from}>`,
    `To: ${m.to}`,
    `Subject: ${encSubject(clean(m.subject))}`,
    'MIME-Version: 1.0',
    'Content-Type: text/plain; charset=UTF-8',
    'Content-Transfer-Encoding: base64',
    '',
    wrapped,
  ].join('\r\n');
}

export interface GmailMsg { id: string; from: string; subject: string; text: string; messageId: string; auto: boolean; at: number }

const dec = (d?: string) => (d ? Buffer.from(d, 'base64url').toString('utf8') : '');
function findPart(p: any, mime: string): string {
  if (!p) return '';
  if (p.mimeType === mime && p.body?.data) return dec(p.body.data);
  for (const c of p.parts ?? []) { const r = findPart(c, mime); if (r) return r; }
  return '';
}
const stripHtml = (h: string) => h.replace(/<(script|style)[\s\S]*?<\/\1>/gi, '').replace(/<br\s*\/?>|<\/p>|<\/div>/gi, '\n').replace(/<[^>]+>/g, '').replace(/&nbsp;/g, ' ').replace(/&amp;/g, '&').replace(/&lt;/g, '<').replace(/&gt;/g, '>');

export function parseMessage(m: any): GmailMsg {
  const hs: Record<string, string> = {};
  for (const h of m.payload?.headers ?? []) hs[String(h.name).toLowerCase()] = String(h.value);
  const from = (hs.from?.match(/<([^>]+)>/)?.[1] ?? hs.from ?? '').trim().toLowerCase();
  let text = findPart(m.payload, 'text/plain') || (m.payload?.body?.data && (m.payload.mimeType ?? 'text/plain') === 'text/plain' ? dec(m.payload.body.data) : '');
  if (!text) text = stripHtml(findPart(m.payload, 'text/html') || dec(m.payload?.body?.data));
  // Only genuine out-of-office style replies and bounces count as automatic. Some mail platforms (agent mailboxes) stamp EVERY message
  // they send with Auto-Submitted: auto-generated, so that value alone is not a reason to skip a guest's reply.
  const auto = (hs['auto-submitted'] ?? '').toLowerCase().startsWith('auto-replied') || /^(bulk|junk|list)$/i.test(hs.precedence ?? '')
    || /mailer-daemon|postmaster|no-?reply/i.test(from) || /^\s*(automatic reply|auto(matic)?[- ]?reply|out of office|undeliverable|delivery status notification)\b/i.test(hs.subject ?? '');
  return { id: String(m.id), from, subject: hs.subject ?? '', text: text.trim(), messageId: hs['message-id'] ?? '', auto, at: Number(m.internalDate) || 0 };
}

/* ---------- operations ---------- */

export async function sendMail(m: { to: string; subject: string; body: string; ref: string }): Promise<{ id: string }> {
  const raw = buildRaw({ from: gmailAddress(), fromName: 'Basil & Brass Events', ...m });
  const j = await api('/messages/send', { method: 'POST', body: JSON.stringify({ raw: Buffer.from(raw, 'utf8').toString('base64url') }) });
  return { id: String(j.id) };
}

/** Retry safety: did an email carrying this reference already leave this mailbox? */
export async function alreadySent(ref: string): Promise<boolean> {
  const j = await api(`/messages?${new URLSearchParams({ q: `in:sent "${ref}"`, maxResults: '1' })}`);
  return Array.isArray(j.messages) && j.messages.length > 0;
}

/** Newest first, across pages, so a burst of replies (a big guest list answering at once) is never cut off at the first page. */
export async function listInboxIds(max = 25, pages = 1): Promise<string[]> {
  const out: string[] = [];
  let token: string | undefined;
  for (let i = 0; i < pages; i++) {
    const params = new URLSearchParams({ q: 'in:inbox newer_than:3d', maxResults: String(max) });
    if (token) params.set('pageToken', token);
    const j = await api(`/messages?${params}`);
    out.push(...(j.messages ?? []).map((x: any) => String(x.id)));
    token = j.nextPageToken;
    if (!token) break;
  }
  return out;
}

export async function getMessage(id: string): Promise<GmailMsg> {
  return parseMessage(await api(`/messages/${encodeURIComponent(id)}?format=full`));
}

/** Read-only probe used by the local check script: how many inbox messages are visible. */
export async function inboxCount(): Promise<number> {
  const j = await api('/messages?maxResults=1&q=in:inbox');
  return Array.isArray(j.messages) ? j.messages.length : 0;
}
