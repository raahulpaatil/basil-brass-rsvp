import { notFound } from 'next/navigation';
import { getDb } from '@/lib/db';
import { getRunView } from '@/lib/engine';
import { emailStatusLabel, guestStatusLabel, runDisplayStatus } from '@/lib/labels';
import Refresher from './refresher';
import ReplyForm from './reply-form';

export const dynamic = 'force-dynamic';

const ts = (x: unknown) => new Date(String(x)).toISOString().replace('T', ' ').slice(0, 19) + ' UTC';
const diet = (s: unknown) => { try { return (JSON.parse(String(s || '[]')) as string[]).join(', '); } catch { return ''; } };

export default async function RunPage({ params }: { params: Promise<{ id: string }> }) {
  const { id } = await params;
  const now = new Date();
  const v = await getRunView(getDb(), id, now).catch(() => null);
  if (!v) notFound();
  const { run, guests, emails, attention, projected } = v;
  const mode = v.email_mode as 'log' | 'resend';
  const st = runDisplayStatus(run, now);
  const finalMail = emails.find((e) => e.kind === 'final' && e.direction === 'out');
  const minsLeft = Math.max(0, Math.ceil((new Date(String(run.closes_at)).getTime() - now.getTime()) / 60000));
  const problems: string[] = [];
  if (attention.failed_emails) problems.push(`${attention.failed_emails} email(s) failed and will be retried automatically (up to 3 attempts).`);
  if (attention.gave_up_emails) problems.push(`${attention.gave_up_emails} email(s) could not be delivered after 3 attempts. See the email log.`);
  if (attention.queued_emails) problems.push(`${attention.queued_emails} email(s) are queued and will go out on the next check.`);
  if (attention.replies_awaiting_second_look) problems.push(`${attention.replies_awaiting_second_look} reply(ies) were read by fallback rules because Gemini was unavailable. They are re-read automatically, so the headcount below may still change.`);
  if (attention.replies_second_look_failed) problems.push(`${attention.replies_second_look_failed} reply(ies) keep their fallback reading (Gemini never became available). Check them in the email log.`);
  if (st.open && attention.replies_kept_from_before_v2) problems.push(`${attention.replies_kept_from_before_v2} reply(ies) were recorded by the version before this upgrade and are kept as they were read. Check them in the email log; a guest can simply reply again to change their answer.`);
  if (st.open && attention.vip_without_reply.length) problems.push(`VIP ${attention.vip_without_reply.join(', ')} has not replied. If that stays true at close you get an escalation email and they are not counted.`);
  if (run.status === 'closed' && attention.final_report !== 'delivered') problems.push(`Final headcount report: ${attention.final_report}.`);
  return (
    <>
      <p><a href="/">← All events</a></p>
      <h1>[{run.event_id}] {run.event_name}</h1>
      <p className="sub">
        <span className="pill">{st.label}</span> capacity {run.capacity} seats · reminder gap {run.reminder_gap_minutes} min · window {run.rsvp_window_minutes} min · {st.open ? `closes in about ${minsLeft} min (${ts(run.closes_at)})` : `closed ${ts(run.closed_at ?? run.closes_at)}`} · host {run.host_email}
      </p>
      <Refresher active={st.open} />

      {problems.length > 0 && (
        <div className={'card attn' + (attention.gave_up_emails ? ' bad' : '')}><strong>Needs attention</strong><ul>{problems.map((p, i) => <li key={i}>{p}</li>)}</ul></div>
      )}

      {finalMail ? (
        <div className="card"><h2 style={{ marginTop: 0 }}>Final headcount report{mode === 'log' ? ' (recorded, not delivered: demo mode)' : ''}</h2><p className="small">To: {finalMail.to_addr} · Subject: {finalMail.subject}</p><pre>{finalMail.body}</pre></div>
      ) : (
        <div className="card"><strong>If the window closed now:</strong> {projected.total_headcount} of {run.capacity} seats used{projected.waitlisted.length ? `, waitlisted: ${projected.waitlisted.join(', ')}` : ''}. <span className="small">(Projection only; the host gets the official report when the window closes.)</span></div>
      )}

      <h2>Guests</h2>
      <div className="card"><table><thead><tr><th>ID</th><th>Name</th><th>VIP</th><th>Status</th><th>Plus-ones</th><th>Dietary</th><th>Reminders</th><th>Final</th></tr></thead><tbody>
        {guests.map((g) => (
          <tr key={g.guest_id}><td>{g.guest_id}</td><td>{g.name}</td><td>{g.vip ? 'VIP' : ''}</td><td>{guestStatusLabel(g.status)}</td><td>{g.plus_ones}</td><td>{diet(g.dietary)}</td><td>{g.reminders_sent}/2</td><td>{g.final_status ? `${g.final_status} | ${g.final_seats}` : '…'}</td></tr>
        ))}
      </tbody></table></div>

      {st.open && <><h2>Demo: enter a guest&apos;s reply</h2><ReplyForm runId={run.id} guests={guests.map((g) => ({ guest_id: g.guest_id, name: g.name, status: g.status }))} /></>}

      <h2>{mode === 'log' ? `Email log (simulated mailbox, nothing was delivered) (${emails.length})` : `Email log (${emails.length})`}</h2>
      <div className="card">
        {emails.map((e) => (
          <div key={e.id} className={'mail' + (e.direction === 'in' ? ' in' : '')}>
            <div className="small">{ts(e.created_at)} · {e.direction === 'in' ? `reply from ${e.to_addr} (entered in this app)` : `to ${e.to_addr}`} · {e.kind} · <b>{emailStatusLabel(e, mode)}</b>{e.error && e.status !== 'cancelled' ? ` · ${e.error}` : ''}</div>
            {e.direction === 'in' && e.intent && <div className="small">Read as {e.intent}{e.plus_ones ? ` +${e.plus_ones}` : ''} by {e.source === 'gemini' ? `Gemini${e.model ? ` (${e.model})` : ''}` : 'fallback rules'}{e.note ? ` · ${e.note}` : ''}</div>}
            <div><b>{e.subject}</b></div>
            <pre>{e.body}</pre>
          </div>
        ))}
      </div>
    </>
  );
}
