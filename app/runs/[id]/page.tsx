import { notFound } from 'next/navigation';
import { getDb } from '@/lib/db';
import { getRunView } from '@/lib/engine';
import Refresher from './refresher';
import ReplyForm from './reply-form';

export const dynamic = 'force-dynamic';

const ts = (x: unknown) => new Date(String(x)).toISOString().replace('T', ' ').slice(0, 19) + ' UTC';

export default async function RunPage({ params }: { params: Promise<{ id: string }> }) {
  const { id } = await params;
  const v = await getRunView(getDb(), id, new Date()).catch(() => null);
  if (!v) notFound();
  const { run, guests, emails } = v;
  const open = run.status === 'open';
  const finalMail = emails.find((e) => e.kind === 'final');
  return (
    <>
      <Refresher active={open} />
      <p><a href="/">← All events</a></p>
      <h1>[{run.event_id}] {run.event_name}</h1>
      <p className="sub">
        <span className="pill">{open ? 'RSVP window open' : 'Window closed'}</span> capacity {run.capacity} seats · reminder gap {run.reminder_gap_minutes} min · window {run.rsvp_window_minutes} min · closes {ts(run.closes_at)} · host {run.host_email}
      </p>

      {finalMail && (
        <div className="card"><h2 style={{ marginTop: 0 }}>Final headcount sent to the host</h2><p className="small">Subject: {finalMail.subject}</p><pre>{finalMail.body}</pre></div>
      )}

      <h2>Guests</h2>
      <div className="card"><table><thead><tr><th>ID</th><th>Name</th><th>VIP</th><th>Reply so far</th><th>Plus-ones</th><th>Reminders</th><th>Final</th></tr></thead><tbody>
        {guests.map((g) => (
          <tr key={g.guest_id}><td>{g.guest_id}</td><td>{g.name}</td><td>{g.vip ? 'VIP' : ''}</td><td>{g.status}</td><td>{g.plus_ones}</td><td>{g.reminders_sent}/2</td><td>{g.final_status ? `${g.final_status} | ${g.final_seats}` : '…'}</td></tr>
        ))}
      </tbody></table></div>

      {open && <><h2>Simulate a guest reply</h2><ReplyForm runId={run.id} guests={guests.map((g) => ({ guest_id: g.guest_id, name: g.name }))} /></>}

      <h2>Email log ({emails.length})</h2>
      <div className="card">
        {emails.map((e) => (
          <div key={e.id} className={'mail' + (e.direction === 'in' ? ' in' : '')}>
            <div className="small">{ts(e.created_at)} · {e.direction === 'in' ? `reply from ${e.to_addr}` : `to ${e.to_addr}`} · {e.kind} · <b>{e.status}</b>{e.error ? ` · ${e.error}` : ''}</div>
            <div><b>{e.subject}</b></div>
            <pre>{e.body}</pre>
          </div>
        ))}
      </div>
    </>
  );
}
