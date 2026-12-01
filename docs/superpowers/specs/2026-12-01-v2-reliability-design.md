# Basil & Brass RSVP v2: reliability, honest demo mode, strict golden tests

Status: DRAFT for Rahul's review. Written with `superpowers:brainstorming` and `product-management:product-brainstorming`. Nothing is committed, pushed or deployed.

## 1. Understanding (please correct)

**Said by Rahul:** fix live Gemini classification (source=gemini); smooth the host and guest journeys and label demo/log mode; audit the feedback loops; rebuild the golden harness with strict expectations; keep everything on free tiers; never expose credentials or send real email; do not push or deploy yet. Later additions: Gemini hit HTTP 429 live, Langfuse shows zero traces (legacy ingestion ended 2026-11-16), home lists expired runs as open, and the reply simulator wrongly says real replies arrive by email.

**Assumed by me:** the deliverable is a trustworthy demo for a rubric-style review, not a production service. Success means: a reviewer can run the golden set and see per-case evidence; no test can pass by accident; the UI never claims something that did not happen.

**Classification: architectural.** I first treated this as bounded. Fixing the loops safely needs a new state model and an email outbox, which change how components fit together, so the path was upgraded.

## 2. Product lens

**Jobs to be done**
- Host: "When I have invited N people to a venue with a seat limit, I want one headcount I can trust by the deadline, without chasing anyone, so I can order food and seats."
- Guest: "When I get an invitation, I want to answer in my own words in under a minute and be sure it was understood."

**Riskiest assumptions, ranked, with the cheapest test**
1. *Gemini free tier is available at demo volume.* Live evidence says no (429). Design for degraded mode: the host must still get a correct, labelled result. Test: golden run records `source` per reply.
2. *"Trace accepted" means "trace visible".* It does not. We record the HTTP outcome and never claim Langfuse is verified until a trace is observed.
3. *Guests reply by email.* In this build they do not. Label it everywhere; keep `/api/inbound` documented as unconnected.
4. *The host trusts a headcount that contains machine guesses.* Surface "read by fallback rules, second look pending" per reply in the UI. The final email format is fixed by the rubric, so flags live in the UI, not the email.
5. *Timers run by themselves.* They do not on Vercel Hobby (daily cron). Page hits and an external pinger drive progress; the home page now settles expired runs too.

**Reverse brainstorm: how would we make the host's headcount wrong?** A stale re-read overwrites a newer reply. A reply is applied after the run closed. An opted-out guest gets a retried reminder. A crash between "count the reminder" and "queue the email" loses the reminder. A crash after closing loses the final email. Two requests recompute one guest at once and the older result wins. Each of these is a requirement below.

## 3. Approaches

- **A. Patch in place.** Add guards to each UPDATE. Smallest diff, but every guard is a new place for a race and the clarification can still be lost.
- **B. Derive guest state from reply history, plus an email outbox (recommended).** Each reply keeps its reading; guest state is a pure function of the ordered replies; emails are queued rows delivered by a retrying drain. Stale re-reads, opt-out stickiness and "lost clarification" become properties of one function and one table.
- **C. Add a job queue service.** More moving parts and a likely paid tier. Rejected.

## 4. Design (approach B)

**State model.** `lib/fold.ts` is a pure function: replies in arrival order give `{status, plus_ones, dietary, replied_at}`. Rules are exactly the rubric: opt-out is permanent; decline clears plus-ones; a later clear answer wins; unclear once triggers one clarification, unclear twice counts as declined; the first "coming" time fixes seat priority. Guest rows are a cache of this function, written by a guarded statement that (a) requires the run to be open (row lock, so close cannot interleave) and (b) is monotonic by a revision number, so an older computation can never overwrite a newer one.

**Outbox.** Every email is first inserted as `queued`, then delivered by a drain with a deadline and 3 attempts, with backoff and an idempotency key. Stuck `sending` rows are reclaimed. Queued reminders, invites and clarifications are cancelled if the guest opted out or the run closed. Clarify, waitlist, escalation and final emails are unique per guest and run, so retries cannot duplicate them. Reminder counting and queueing are one SQL statement, so neither can happen without the other.

**Review loop.** A reply read by fallback rules is stored `needs_review` with a backoff time. The loop re-reads it with Gemini, stores the new reading, and recomputes the guest. Only the full history decides, so it cannot beat a newer reply. A correction to "unclear" queues the one clarification if none exists. At close, one bounded last pass runs, and leftovers become `review_expired` (visible, not silent).

**Close.** Claim the run, then an idempotent finalize (allocate, queue waitlist, escalation and final emails). A closed run with no final email is finalized again by the next tick.

**Gemini.** Total time budget per reply (14 s), per-call limit, two concurrent calls per instance, no retry against a rate-limited model (cooldown from the API's retry hint), next model on 404/429, thinking-setting fallback, parsing that ignores thought parts and code fences. Failures carry a sanitized reason, quota name and retry-after seconds, shown in the API and UI.

**Tracing.** OTLP/HTTP JSON to `/api/public/otel/v1/traces` with Basic auth and `x-langfuse-ingestion-version: 4`, awaited with a 3 s limit, outcome stored in a `traces` table and summarised in `/api/version`. Reply text is not sent unless `LANGFUSE_CAPTURE_TEXT=1`.

**Host journey.** Persistent banner states the mode (log mode: "nothing is delivered"). Run page shows a "needs attention" panel (failed or queued emails, replies awaiting a second look, VIPs without reply, final report status), a projected headcount, plain-language guest states, and the email log labelled "simulated mailbox". Home derives status from time, so expired runs never show as open.

**Guest journey.** The reply box is labelled as a demo stand-in. It shows how the reply was read and by what (Gemini or fallback), and rejects late replies with the reason.

**Golden harness.** Per-case streaming output, JSON and Markdown results written as it goes, request timeouts, realistic windows (minutes, not seconds), bounded parallelism, strict evidence checks (exact final-email format, exact counts, no emails after opt-out or close, rejected uploads leave no run). Natural-language cases require `source=gemini`. No injection strings against live tools; that test is local and uses a mocked model.

## 5. Product decisions (delegated by Rahul on 2026-12-01)

Decided from a product-lead point of view, using the product-management brainstorming lens (user promise, fairness, failure modes, operations) and test-first implementation. These are *our* policies for this app. They do not claim to be how any real ticketing company works.

### 5.1 A reply that arrived in time but is still being read at the deadline

- **User promise:** "If your reply reached us before the window closed, it counts."
- **Fairness:** arrival time is the guest's doing; reading time is ours (model latency, quota). Penalising guests for our slowness is the unfair option.
- **Options considered:** (a) drop it and tell the guest (previous behaviour); (b) count it, closing waits for in-flight reads; (c) extend every window by a grace period for everyone.
- **Failure modes:** (a) a correct "yes" silently loses a seat on a bad-model day, and the host's headcount is wrong. (b) closing is delayed by at most 60 s per run and a dead read must not block it forever. (c) changes the stated deadline for all guests, which is worse than (b).
- **Decision: (b).** Closing is refused while a reply with `received_at` before the deadline is still `pending_read` and younger than 60 s (checked in the atomic close claim too). After 60 s the read is treated as dead: the close pass first tries the model, and if there is no time or no model it reads the reply with the deterministic fallback rules and **counts it**, recording `source=rules` and an explanatory note. Nothing that arrived in time is dropped. A reply that *arrives* after the deadline is still rejected.
- **Operational trade-off:** a run can close up to about a minute after its deadline; the final email still lists the same format. If the read is rules-only the guest does not get a clarification chance at close (it counts as declined if unclear).
- **Known limit:** a reply landing in the very same instant as the close transaction can still be told "closed at the same moment" and not counted. Stated to the guest.

### 5.2 Whole-party waitlisting and smaller later parties

- **User promise:** "A party sits together or not at all, in a fair order, and no seat is left empty needlessly."
- **Fairness:** order is VIP first, then reply time. A bigger party that does not fit is waitlisted whole. Seats it could not use are not held back: the run is closed, so nobody ahead can take them.
- **Options considered:** (a) first-fit backfill (current); (b) strict queue: once someone is waitlisted nobody behind is seated; (c) allow splitting a party.
- **Failure modes:** (a) a later small party beats an earlier big party, which can feel unfair, mitigated by telling waitlisted guests their rank and why. (b) wastes seats and hurts the host. (c) breaks "party sits together" and the brief.
- **Decision: (a).** Behaviour unchanged; now pinned by tests and the live harness case `L12`. Waitlist emails keep the same subject and now state the guest's waitlist rank (VIP first, then reply order) and that parties are seated whole. The final report format is unchanged.
- **Operational trade-off:** none; allocation stays one deterministic pass.

### 5.3 Replies still awaiting a second look when a v1 database is upgraded

- **User promise:** "An upgrade never changes an answer you already had accepted."
- **Fairness:** a guest should not lose or gain a seat because we deployed.
- **Options considered:** (a) re-read them with the model; (b) keep the old reading and retire the review, show it to the host; (c) auto-decline or auto-accept.
- **Failure modes:** (a) the v1 reading is already folded into the stored state and v1 kept no structured reading, so re-applying a re-read on top would double-count (an "unclear" read twice becomes a decline) or override a newer answer. Undoing that needs history that does not exist. (c) guesses.
- **Decision: (b).** Retired as `review_expired` with the note "recorded before v2". Open runs show these in "Needs attention" with the text and the way out: the guest can simply reply again (new replies build on the preserved state), or the host can judge from the email log. Closed runs are untouched.
- **Operational trade-off:** a misread v1 reply on an open run is fixed by the guest or host, not automatically. Runs created after the upgrade get full second-look handling.

## 6. Out of scope / caveats

No paid services, no account changes, no deploy. Langfuse visibility cannot be verified from here without account access. Gemini quota is outside our control; the app degrades and labels rather than hides it.
