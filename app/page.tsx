import { getDb, ensureSchema } from '@/lib/db';
import { settleExpiredRuns } from '@/lib/engine';
import { runDisplayStatus } from '@/lib/labels';
import UploadForm from './upload-form';

export const dynamic = 'force-dynamic';

export default async function Home() {
  const now = new Date();
  let runs: any[] = [];
  let dbError = false;
  try {
    const db = getDb();
    await ensureSchema(db);
    // Runs whose window has passed are closed here, so the list never shows an expired run as open.
    await settleExpiredRuns(db, new Date());
    runs = await db.query(`SELECT id, event_id, event_name, status, closes_at, created_at FROM runs ORDER BY created_at DESC LIMIT 12`);
  } catch { dbError = true; }
  return (
    <>
      <h1>Basil &amp; Brass Events</h1>
      <p className="sub">Upload one event&apos;s guest list. The system emails the guests, reads their replies, and sends the host one reliable headcount.</p>
      <div className="card">
        <h2 style={{ marginTop: 0 }}>Start an event</h2>
        <UploadForm />
        <p className="small">Use the template: <a href="/BasilBrass_Input_Template.xlsx">BasilBrass_Input_Template.xlsx</a> (sheets <b>Guests</b> and <b>Event</b>). API: <code>POST /api/upload</code> with the file as multipart field <code>file</code>.</p>
      </div>
      <h2>Recent events</h2>
      {dbError && <p className="err">The database is not reachable right now.</p>}
      <div className="card">
        {runs.length === 0 ? <p className="small">No events yet.</p> : (
          <table><thead><tr><th>Event</th><th>Status</th><th>Window closes</th></tr></thead><tbody>
            {runs.map((r) => (
              <tr key={r.id}><td><a href={`/runs/${r.id}`}>[{r.event_id}] {r.event_name}</a></td><td><span className="pill">{runDisplayStatus(r, now).label}</span></td><td>{new Date(r.closes_at).toISOString().replace('T', ' ').slice(0, 19)} UTC</td></tr>
            ))}
          </tbody></table>
        )}
      </div>
      <p className="small"><a href="/api/version">version and status</a></p>
    </>
  );
}
