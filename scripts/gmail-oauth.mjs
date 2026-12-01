#!/usr/bin/env node
// One-time Gmail consent helper (run on the laptop). Never prints secrets.
//   1. Reads GOOGLE_OAUTH_CLIENT_ID / GOOGLE_OAUTH_CLIENT_SECRET from .env.local (or the environment).
//   2. Prints the consent URL (it contains only the public client id), and listens on http://localhost:PORT/oauth-callback.
//   3. When the host account approves, exchanges the code and writes GOOGLE_OAUTH_REFRESH_TOKEN into .env.local (mode 600).
// Scopes: gmail.send + gmail.readonly. The token is NOT printed and NOT committed (.env.local is git-ignored).
import http from 'node:http';
import fs from 'node:fs';
import crypto from 'node:crypto';

const ENV = '.env.local';
const PORT = Number(process.env.OAUTH_PORT || 8765);
const REDIRECT = `http://localhost:${PORT}/oauth-callback`;
const SCOPES = ['https://www.googleapis.com/auth/gmail.send', 'https://www.googleapis.com/auth/gmail.readonly'];

function readEnv() {
  const out = {};
  if (fs.existsSync(ENV)) for (const l of fs.readFileSync(ENV, 'utf8').split('\n')) { const m = l.match(/^([A-Z0-9_]+)=(.*)$/); if (m) out[m[1]] = m[2].replace(/^"|"$/g, ''); }
  return out;
}
function setEnv(key, value) {
  const lines = fs.existsSync(ENV) ? fs.readFileSync(ENV, 'utf8').split('\n') : [];
  const i = lines.findIndex((l) => l.startsWith(key + '='));
  const line = `${key}="${value}"`;
  if (i >= 0) lines[i] = line; else lines.push(line);
  fs.writeFileSync(ENV, lines.join('\n').replace(/\n*$/, '\n'), { mode: 0o600 });
  fs.chmodSync(ENV, 0o600);
}

const env = { ...readEnv(), ...process.env };
const id = env.GOOGLE_OAUTH_CLIENT_ID, secret = env.GOOGLE_OAUTH_CLIENT_SECRET;
if (!id || !secret) { console.error('GOOGLE_OAUTH_CLIENT_ID / GOOGLE_OAUTH_CLIENT_SECRET are not set in .env.local.'); process.exit(1); }
const hint = env.GMAIL_ADDRESS || 'rahulmp458@gmail.com';
const state = crypto.randomBytes(16).toString('hex');
const url = 'https://accounts.google.com/o/oauth2/v2/auth?' + new URLSearchParams({
  client_id: id, redirect_uri: REDIRECT, response_type: 'code', scope: SCOPES.join(' '),
  access_type: 'offline', prompt: 'consent', login_hint: hint, state,
});

const server = http.createServer(async (req, res) => {
  const u = new URL(req.url, `http://localhost:${PORT}`);
  if (u.pathname !== '/oauth-callback') { res.writeHead(404).end(); return; }
  const done = (code, msg) => { res.writeHead(code, { 'content-type': 'text/plain' }).end(msg); };
  if (u.searchParams.get('state') !== state) return done(400, 'State mismatch. Start again.');
  if (u.searchParams.get('error')) { done(400, 'Consent was not granted: ' + u.searchParams.get('error')); console.error('Consent not granted:', u.searchParams.get('error')); return server.close(() => process.exit(2)); }
  try {
    const r = await fetch('https://oauth2.googleapis.com/token', {
      method: 'POST', headers: { 'content-type': 'application/x-www-form-urlencoded' },
      body: new URLSearchParams({ code: u.searchParams.get('code'), client_id: id, client_secret: secret, redirect_uri: REDIRECT, grant_type: 'authorization_code' }),
    });
    const j = await r.json();
    if (!r.ok || !j.refresh_token) throw new Error(`token exchange failed (${r.status}${j.error ? ' ' + j.error : ''}${j.refresh_token ? '' : ', no refresh token returned'})`);
    setEnv('GOOGLE_OAUTH_REFRESH_TOKEN', j.refresh_token);
    const granted = String(j.scope || '');
    const send = /gmail\.send|gmail\.modify|mail\.google\.com/.test(granted), read = /gmail\.readonly|gmail\.modify|mail\.google\.com/.test(granted);
    console.log(`Consent captured. Refresh token saved to ${ENV} (not shown). Scopes: send=${send} read=${read}.`);
    done(200, 'All set. You can close this tab and go back to the laptop terminal.');
    server.close(() => process.exit(send && read ? 0 : 3));
  } catch (e) {
    console.error(String(e.message || e)); done(500, 'Something went wrong. See the terminal.'); server.close(() => process.exit(4));
  }
});
server.listen(PORT, '127.0.0.1', () => {
  console.log('Open this consent URL on this laptop, signed in as ' + hint + ':\n');
  console.log(url + '\n');
  console.log(`Waiting for the approval on ${REDIRECT} ...`);
});
setTimeout(() => { console.error('Timed out waiting for consent.'); process.exit(5); }, 30 * 60_000);
