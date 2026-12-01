#!/usr/bin/env node
// Verifies the Gmail connection without printing any secret: scopes granted, a real inbox read, and (with --send-test) one
// real email from the host mailbox to ITSELF. Reads GOOGLE_OAUTH_* from .env.local or the environment.
import fs from 'node:fs';
const ENV = '.env.local';
const env = { ...process.env };
if (fs.existsSync(ENV)) for (const l of fs.readFileSync(ENV, 'utf8').split('\n')) { const m = l.match(/^([A-Z0-9_]+)=(.*)$/); if (m && !env[m[1]]) env[m[1]] = m[2].replace(/^"|"$/g, ''); }
const need = ['GOOGLE_OAUTH_CLIENT_ID', 'GOOGLE_OAUTH_CLIENT_SECRET', 'GOOGLE_OAUTH_REFRESH_TOKEN'];
const missing = need.filter((k) => !env[k]);
if (missing.length) { console.error('Missing: ' + missing.join(', ')); process.exit(1); }
const me = (env.GMAIL_ADDRESS || 'rahulmp458@gmail.com').toLowerCase();

const t = await fetch('https://oauth2.googleapis.com/token', { method: 'POST', headers: { 'content-type': 'application/x-www-form-urlencoded' }, body: new URLSearchParams({ client_id: env.GOOGLE_OAUTH_CLIENT_ID, client_secret: env.GOOGLE_OAUTH_CLIENT_SECRET, refresh_token: env.GOOGLE_OAUTH_REFRESH_TOKEN, grant_type: 'refresh_token' }) });
const tj = await t.json();
if (!t.ok) { console.error(`Token refresh failed: ${t.status} ${tj.error ?? ''}`); process.exit(2); }
const scope = String(tj.scope || '');
const send = /gmail\.send|gmail\.modify|mail\.google\.com/.test(scope), read = /gmail\.readonly|gmail\.modify|mail\.google\.com/.test(scope);
console.log(`Scopes: send=${send} read=${read}`);
const auth = { authorization: `Bearer ${tj.access_token}` };
const prof = await fetch('https://gmail.googleapis.com/gmail/v1/users/me/profile', { headers: auth });
const pj = await prof.json();
console.log(`Mailbox: ${prof.ok ? pj.emailAddress : 'unreadable (' + prof.status + ')'}${prof.ok && String(pj.emailAddress).toLowerCase() !== me ? '  <-- NOT the expected host mailbox' : ''}`);
const list = await fetch('https://gmail.googleapis.com/gmail/v1/users/me/messages?maxResults=1&q=in:inbox', { headers: auth });
console.log(`Inbox read: ${list.ok ? 'OK (HTTP 200)' : 'FAILED (HTTP ' + list.status + ')'}`);
if (process.argv.includes('--send-test')) {
  const body = Buffer.from(`This is a connection test from the Basil & Brass RSVP app (${new Date().toISOString()}). Nothing else is needed.`).toString('base64');
  const raw = [`From: "Basil & Brass Events" <${me}>`, `To: ${me}`, 'Subject: Basil & Brass: Gmail connection test', 'MIME-Version: 1.0', 'Content-Type: text/plain; charset=UTF-8', 'Content-Transfer-Encoding: base64', '', body].join('\r\n');
  const s = await fetch('https://gmail.googleapis.com/gmail/v1/users/me/messages/send', { method: 'POST', headers: { ...auth, 'content-type': 'application/json' }, body: JSON.stringify({ raw: Buffer.from(raw).toString('base64url') }) });
  console.log(`Test email to ${me}: ${s.ok ? 'SENT (HTTP 200)' : 'FAILED (HTTP ' + s.status + ')'}`);
  if (!s.ok) process.exit(3);
}
process.exit(send && read && list.ok ? 0 : 4);
