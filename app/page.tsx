import { getDb, ensureSchema } from '@/lib/db';
import { settleExpiredRuns } from '@/lib/engine';
import { isTestEvent, runDisplayStatus } from '@/lib/labels';
import { liveHosts } from '@/lib/live';
import UploadForm from './upload-form';

export const dynamic = 'force-dynamic';

const when = (x: unknown) => new Date(String(x)).toLocaleString('en-GB', { timeZone: 'UTC', day: 'numeric', month: 'short', hour: '2-digit', minute: '2-digit' }) + ' UTC';

const HOW = [
  ['Upload', 'Drop in your guest list as a spreadsheet. We check it before anything goes out.'],
  ['Invite', 'Every guest gets an invitation, then up to two reminders if they stay quiet.'],
  ['Replies', 'Natural replies like “we’re in, plus my wife, she’s vegan” are read and counted.'],
  ['Report', 'When the window closes the host gets one clear headcount with dietary needs.'],
];

export default async function Home({ searchParams }: { searchParams: Promise<{ tests?: string }> }) {
  const sp = await searchParams;
  const now = new Date();
  let runs: any[] = [];
  let dbError = false;
  try {
    const db = getDb();
    await ensureSchema(db);
    // Runs whose window has passed are closed here, so the list never shows an expired run as open.
    await settleExpiredRuns(db, new Date());
    runs = await db.query(`SELECT id, event_id, event_name, host_email, status, closes_at, created_at FROM runs ORDER BY created_at DESC LIMIT 80`);
  } catch { dbError = true; }
  // Runs hosted from the real mailbox hold real names and emails, so the public list never shows them (their direct links still work).
  const realHosts = new Set(liveHosts());
  runs = runs.filter((r) => !realHosts.has(String(r.host_email ?? '').trim().toLowerCase()));
  if (sp.tests !== '1') runs = runs.filter((r) => !isTestEvent(r));
  runs = runs.slice(0, 12);
  return (
    <>
      <section className="hero">
        <p className="eyebrow rise">RSVP &amp; headcount for events</p>
        <h1 className="display rise d1">Every reply, <em>counted.</em></h1>
        <p className="lead rise d2">Upload one event&apos;s guest list. We invite the guests, read what they write back, and hand the host a single, reliable headcount.</p>
        <div className="cta rise d3"><a className="btn" href="#start">Start an event</a><a className="btn ghost" href="#how">See how it works</a></div>
      </section>

      <section id="how" aria-labelledby="how-h">
        <p className="eyebrow">How it works</p>
        <h2 id="how-h">From a spreadsheet to a final count</h2>
        <div className="steps4">
          {HOW.map(([t, d], i) => <div className="how" key={t}><b>{i + 1}</b><h3>{t}</h3><p>{d}</p></div>)}
        </div>
      </section>

      <section id="start" aria-labelledby="start-h">
        <p className="eyebrow">Step 1</p>
        <h2 id="start-h">Start an event</h2>
        <div className="card" style={{ marginTop: 20 }}>
          <UploadForm />
        </div>
      </section>

      <section aria-labelledby="ev-h">
        <p className="eyebrow">Your events</p>
        <h2 id="ev-h">Recent events</h2>
        {dbError && <p className="err">We can&apos;t reach the event store right now. Please try again in a moment.</p>}
        {runs.length === 0 ? <div className="empty">No events yet. Try the sample event above to see the whole journey in a few minutes.</div> : (
          <div className="events">
            {runs.map((r) => {
              const st = runDisplayStatus(r, now);
              return (
                <a className="ev" key={r.id} href={`/runs/${r.id}`}>
                  <span className={'pill ' + (st.open ? 'open' : 'closed')}>{st.label}</span>
                  <h3>{r.event_name}</h3>
                  <p className="small">{st.open ? 'Replies close' : 'Closed'} {when(r.closes_at)}</p>
                </a>
              );
            })}
          </div>
        )}
      </section>
    </>
  );
}
