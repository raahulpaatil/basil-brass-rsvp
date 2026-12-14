# Basil & Brass RSVP and headcount agent

Upload one event's guest list (.xlsx). The app emails each guest, sends up to two reminders, reads replies (Gemini flash with a rules fallback), allocates seats, and emails the host one final headcount.

Stack: Next.js on Vercel, Neon Postgres, Resend (optional), Google Gemini flash, Langfuse tracing (optional). No secrets in this repo; see `.env.example`.

## What is real and what is demo (read this first)
- **Demo/log mode (`EMAIL_MODE=log`, the default and what production runs).** No email leaves the app. The "email log" on each event is a simulated mailbox. Every page shows a banner saying so.
- **Guests cannot reply by email in this build.** A guest's reply is entered in the run page ("Demo: enter a guest's reply") or posted to `POST /api/replies`. `POST /api/inbound` (Resend inbound webhook) exists in the code but is not connected in demo mode.
- Gemini reads the reply when it is available. When it is not (quota, outage), simple replies are read by fallback rules and flagged for a second look (see below). The UI and API say which reader was used.

## Real email: who can trigger it
With `EMAIL_MODE=gmail`, an event is **live** (real email from the connected Gmail, replies read from its inbox) when its Event sheet `host_email` is any real address (`REAL_EMAIL_POLICY=open`, the default). A host on `example.com`-style domains, like the template's placeholder `host@example.com`, is a simulation. Guests on reserved domains are never emailed for real. Because this lets any uploader use the mailbox, live events are limited: at most 30 real guest addresses per event (`LIVE_MAX_GUESTS`), 10 live events per host address per day, 3 bad-file notices per host address per day, and 450 guest emails per 24 hours overall. `REAL_EMAIL_POLICY=allowlist` closes it again to `REAL_EMAIL_HOSTS`. A guest who has declined or opted out is never emailed again. Live runs are hidden from the public event list; the upload redirect links straight to the run page.

## Endpoints
- `POST /api/upload` multipart field `file`. Invalid file: the host is notified of the reasons (when the Event sheet has a valid host email), guests get nothing.
- `POST /api/replies` JSON `{event_id | run_id, guest_id | from, body}` records a guest reply. Response includes `interpreted_as`, `plus_ones`, `dietary`, `source` (`gemini` or `rules`), `model`, and when Gemini was unavailable `llm_note` (sanitized: model, HTTP status, quota name) and `retry_after_s`.
- `GET|POST /api/tick` does all due work: delivers/retries emails, sends reminders, re-reads fallback-read replies, closes windows, finishes unfinished final reports. Idempotent.
- `GET /api/runs/:id` run, guests, emails, `attention` (what needs the host), `projected` headcount.
- `GET /api/version` mode, commit, which integrations are configured, replies by reader (24 h), trace-export outcomes (24 h). Never contains secrets.
- `POST /api/inbound?token=INBOUND_TOKEN` Resend inbound webhook (not connected in demo mode).

## Rules (unchanged from the brief)
VIP first, then reply order. Plus-ones take seats. A party is seated whole or waitlisted. Maybe/unclear gets one clarification, then DECLINED. No reply = NO_REPLY. Opt-outs stop all further email. Max 2 reminders. Late replies are recorded but not counted. Final email subject `[EV-01] Final headcount`, lines `G001 | ATTENDING | 2`, `Total headcount: N`, `Dietary requirements:`. A VIP with no reply at close triggers an escalation email to the host.

## How the feedback loops work (v2)
- **Arrival order is fixed first.** A reply gets a durable row (`pending_read`) the moment it arrives, before the slow model call. Order is by that row, so a slow older reply can never overtake a newer one. A request that dies mid-read leaves a visible pending row, recovered after 60 s by the same loop that does second looks. A reply that arrived before the deadline always counts: closing waits for in-flight reads (up to 60 s), and any still unread at close are read by the fallback rules.
- **Guest state is derived.** A guest's state is recomputed from the ordered reply history (`lib/fold.ts`). A later reply beats an earlier one and a re-read of an older reply cannot override a newer one. Writes are blocked once the run is closed (row lock), cannot go backwards (revision check), and an opt-out is permanent (`optout_at`), whatever any reply row says later.
- **Upgrading from v1.** On first start the schema step copies each existing guest's state as a baseline that new replies build on (so a new "maybe" cannot erase an accepted "yes"), makes v1 opt-outs permanent, and retires v1 replies that were waiting for a second look (shown as "recorded before v2", not re-read). Nothing is inferred from old email text. Covered by `tests/migration.test.ts` on a real v1 schema.
- **Outbox.** Every email is queued, then delivered with up to 3 attempts and a growing delay. Crashed sends are reclaimed. A queued or failed email is cancelled when it has become wrong: any email after an opt-out, a reminder once the guest has answered at all, a clarification once the answer is firm, anything after close. The same check is repeated atomically at claim time. Clarify, waitlist, escalation and final emails are unique per guest and run. In Resend mode the email id is the idempotency key.
- **Second look.** A reply read by fallback rules is re-read by Gemini later (backoff, never a tight retry loop, at most 4 tries). A better reading corrects the guest, including queuing the one clarification that was missed. At close there is one last bounded re-read; leftovers are marked `review_expired` and shown.
- **Closing is crash-safe.** Closing is idempotent; a closed run without its final report is finished by the next tick. Reminder counting and queuing are one SQL statement.
- **One deadline per request.** Reply: 14 s model budget. Page view: 25 s. Tick: 40 s. Homepage: 8 s and no model work (a run with replies still awaiting a read is closed by the next tick instead). The deadline is passed down to every nested step; waiting for a model slot counts against it; a close with no time left is postponed. Backlog stays queued for the next tick.
- Timers: Vercel Hobby cron is daily, so progress also happens on any page or API hit and from an external 5-minute pinger hitting `/api/tick` (for example cron-job.org). The home page closes expired runs when it loads.

## Tests
- `npm run typecheck`, `npm test` (unit and engine tests on an in-memory Postgres; Gemini and Langfuse are **mocked** here), `npm run build`.
- `npm run golden:selftest` proves the golden harness fails when the app is wrong (local mock only).
- `BASE=https://your-app.vercel.app npm run golden` runs the golden set against a deployed app in log mode (refuses to run otherwise). It streams each case, writes `results/golden-<run>.json` and `.md` after every case, and can continue with `--resume results/golden-<run>.json`. A full run takes about 15 minutes because RSVP windows are realistic (3 to 4 minutes). Natural-language cases require `source=gemini`. Use `--include-template` to also start a run from the official template. No prompt-injection strings are sent to the live app.

## Langfuse
Traces use OpenTelemetry (OTLP/HTTP JSON) to `{LANGFUSE_HOST}/api/public/otel/v1/traces` with Basic auth and `x-langfuse-ingestion-version: 4`; the legacy ingestion endpoint was sunset on Langfuse Cloud on 2026-11-16. The export is awaited for up to 3 s per reply and its outcome is stored (`traces` table, summarised in `/api/version`). "Accepted" means Langfuse answered 2xx; it does not prove the trace is visible. Guest reply text is not sent unless `LANGFUSE_CAPTURE_TEXT=1`.

## Test mode
`EMAIL_MODE=log` (default) records every email in the app and sends nothing. `EMAIL_MODE=resend` also sends via Resend; set `EMAIL_REROUTE_TO` to force all mail to one test inbox.

## Run
`npm install && npm test && npm run dev`.

## Known limits
- Gemini free-tier quota is outside the app's control. The app degrades to fallback rules, labels it, and re-reads later.
- Product decisions (delegated, see the design spec section 5): a reply that arrived before the deadline counts even if still being read (closing waits up to 60 s, then the rules read it); a bigger party that does not fit is waitlisted whole and a later smaller party may take the leftover seats (golden case L12); replies awaiting a second look at upgrade time are kept as read and shown to the host.
- A reply landing in the same instant as the close transaction can still be told it was not counted.
- Cooldown memory for rate-limited models is per serverless instance (best effort).
