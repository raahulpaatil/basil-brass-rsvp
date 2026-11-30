# Basil & Brass RSVP and headcount agent

Upload one event's guest list (.xlsx). The app emails each guest, sends up to two reminders, reads replies (Gemini flash with a rules fallback), allocates seats, and emails the host one final headcount.

Stack: Next.js on Vercel, Neon Postgres, Resend, Google Gemini flash, Langfuse tracing. No secrets in this repo; see `.env.example`.

## Endpoints
- `POST /api/upload` multipart field `file`. Invalid file: host is emailed the reasons, guests get nothing.
- `POST /api/replies` JSON `{event_id | run_id, guest_id | from, body}` records a guest reply.
- `POST /api/inbound?token=INBOUND_TOKEN` Resend inbound webhook.
- `GET /api/tick` sends due reminders and closes windows (idempotent).
- `GET /api/runs/:id`, `GET /api/version`.

## Rules
VIP first, then reply order. Plus-ones take seats. A party is seated whole or waitlisted. Maybe/unclear after one clarification = DECLINED. No reply = NO_REPLY. Opt-outs stop all further email. Final email subject `[EV-01] Final headcount`, lines `G001 | ATTENDING | 2`, `Total headcount: N`, `Dietary requirements:`.

## Test mode
`EMAIL_MODE=log` (default) records every email in the app and sends nothing. `EMAIL_MODE=resend` also sends via Resend; set `EMAIL_REROUTE_TO` to force all mail to one test inbox.

## Run
`npm install && npm test && npm run dev`. Timers: Vercel Hobby cron is daily, so reminders also fire on any page or API hit and from any external 5-minute pinger hitting `/api/tick` (for example cron-job.org).
