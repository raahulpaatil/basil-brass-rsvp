import { notFound } from 'next/navigation';
import { getDb } from '@/lib/db';
import { getRunView } from '@/lib/engine';
import { emailStatusLabel, guestStatusLabel, journeySteps, kindLabel, replyReadLabel, runDisplayStatus } from '@/lib/labels';
import Refresher from './refresher';
import ReplyForm from './reply-form';

export const dynamic = 'force-dynamic';

const ts = (x: unknown) => new Date(String(x)).toLocaleString('en-GB', { timeZone: 'UTC', day: 'numeric', month: 'short', hour: '2-digit', minute: '2-digit', second: '2-digit' }) + ' UTC';
const diet = (s: unknown) => { try { return (JSON.parse(String(s || '[]')) as string[]).join(', '); } catch { return ''; } };
const finalLabel = (s: unknown) => ({ ATTENDING: 'Attending', WAITLISTED: 'Waitlisted', DECLINED: 'Not attending', NOT_ATTENDING: 'Not attending' } as Record<string, string>)[String(s)] ?? String(s);

export default async function RunPage({ params }: { params: Promise<{ id: string }> }) {
  const { id } = await params;
  const now = new Date();
  const v = await getRunView(getDb(), id, now).catch(() => null);
  if (!v) notFound();
  const { run, guests, emails, attention, projected } = v;
  const mode = v.email_mode as 'log' | 'resend' | 'gmail';
  const live = !!v.live;
  const st = runDisplayStatus(run, now);
  const finalMail = emails.find((e) => e.kind === 'final' && e.direction === 'out');
  const minsLeft = Math.max(0, Math.ceil((new Date(String(run.closes_at)).getTime() - now.getTime()) / 60000));
  const nameOf = new Map(guests.map((g) => [g.guest_id as string, g.name as string]));
  const steps = journeySteps({ run, guests, emails, open: st.open, hasFinal: !!finalMail });
  const cap = Number(run.capacity);
  const used = Number(projected.total_headcount);
  const pct = cap > 0 ? Math.min(100, Math.round((used / cap) * 100)) : 0;

  const problems: string[] = [];
  if (attention.failed_emails) problems.push(`${attention.failed_emails} message(s) hit a problem and will be retried automatically (up to 3 tries).`);
  if (attention.gave_up_emails) problems.push(`${attention.gave_up_emails} message(s) could not be delivered after 3 tries. See Messages below.`);
  if (attention.inbox_problem) problems.push(`The host inbox could not be checked for guest replies (${attention.inbox_problem}). Replies already received are safe; new ones will be picked up once this clears.`);
  if (attention.queued_emails) problems.push(`${attention.queued_emails} message(s) are waiting to go out and will send on the next check.`);
  if (attention.replies_awaiting_second_look) problems.push(`${attention.replies_awaiting_second_look} reply(ies) were read with our backup rules because the AI reader was unavailable. They are re-read automatically, so the headcount may still change.`);
  if (attention.replies_second_look_failed) problems.push(`${attention.replies_second_look_failed} reply(ies) keep their backup reading because the AI reader never became available. Review them in Messages below.`);
  if (st.open && attention.replies_kept_from_before_v2) problems.push(`${attention.replies_kept_from_before_v2} reply(ies) were recorded before a recent upgrade and are kept as originally read. Review them in Messages below; a guest can simply reply again to change their answer.`);
  if (st.open && attention.vip_without_reply.length) problems.push(`VIP ${attention.vip_without_reply.map((g: string) => nameOf.get(g) ?? g).join(', ')} has not replied. If that is still true when replies close, you get an escalation email and they are not counted.`);
  if (run.status === 'closed' && attention.final_report !== 'delivered') problems.push(`Final report to the host: ${attention.final_report === 'pending' ? 'being prepared' : attention.final_report === 'queued' ? 'waiting to go out' : attention.final_report}.`);

  return (
    <>
      <a className="back" href="/">← All events</a>
      <header className="rise">
        <p className="eyebrow">Event {run.event_id}</p>
        <h1 className="display" style={{ fontSize: 'clamp(34px,6vw,60px)' }}>{run.event_name}</h1>
        <div className="meta">
          <span className={'pill ' + (st.open ? 'open' : 'closed')}>{st.label}</span>
          {live ? <span className="pill live">Live email · real inbox</span> : <span className="pill demo-run">Demo run · emails simulated</span>}
          <span className="chip">{cap} seats</span>
          <span className="chip">{st.open ? `Replies close in about ${minsLeft} min` : `Closed ${ts(run.closed_at ?? run.closes_at)}`}</span>
          <span className="chip">Host: {run.host_email}</span>
        </div>
      </header>

      <ol className="journey" aria-label="Event progress">
        {steps.map((s, i) => (
          <li key={s.key} className={s.state} aria-current={s.state === 'active' ? 'step' : undefined}>
            <span className="dot">{s.state === 'done' ? '✓' : i + 1}</span>
            <h3>{s.title}</h3>
            <p>{s.detail}</p>
          </li>
        ))}
      </ol>
      <Refresher active={st.open} />

      {problems.length > 0 && (
        <div className={'card attn' + (attention.gave_up_emails ? ' bad' : '')} style={{ marginTop: 28 }}><h3>Needs attention</h3><ul>{problems.map((p, i) => <li key={i}>{p}</li>)}</ul></div>
      )}

      <section style={{ marginTop: 28 }} aria-labelledby="hc">
        <div className="card">
          <p className="eyebrow">{finalMail ? 'Final headcount' : 'Headcount so far'}</p>
          <div className="count" id="hc"><div className="num">{used}<small>of {cap} seats</small></div></div>
          <div className="bar" role="img" aria-label={`${used} of ${cap} seats used`}><i style={{ width: pct + '%' }} /></div>
          <p className="small" style={{ marginBottom: 0 }}>{finalMail ? 'This is the number in the report below.' : 'If replies closed right now. The official count is sent to the host when they close.'}{projected.waitlisted.length ? ` Waitlisted: ${projected.waitlisted.map((g: string) => nameOf.get(g) ?? g).join(', ')}.` : ''}</p>
        </div>
        {finalMail && (
          <div className="card">
            <p className="eyebrow">Report to the host{live ? ' · sent from the host Gmail' : ' · simulated email'}</p>
            <h3>{finalMail.subject}</h3>
            <p className="small" style={{ margin: '4px 0 0' }}>To {finalMail.to_addr}</p>
            <pre>{finalMail.body}</pre>
          </div>
        )}
      </section>

      <section aria-labelledby="gl">
        <h2 id="gl">Guest list</h2>
        <div className="card tablewrap"><table><thead><tr><th>Guest</th><th></th><th>Reply</th><th>Plus-ones</th><th>Dietary</th><th>Reminders</th><th>Final</th></tr></thead><tbody>
          {guests.map((g) => (
            <tr key={g.guest_id}>
              <td data-l="Guest"><b>{g.name}</b></td>
              <td>{g.vip ? <span className="tag vip">VIP</span> : null}</td>
              <td data-l="Reply" className={'s-' + g.status}>{guestStatusLabel(g.status)}</td>
              <td data-l="Plus-ones">{g.plus_ones || '–'}</td>
              <td data-l="Dietary">{diet(g.dietary) || '–'}</td>
              <td data-l="Reminders">{g.reminders_sent} of 2</td>
              <td data-l="Final">{g.final_status ? `${finalLabel(g.final_status)}${Number(g.final_seats) ? ` · ${g.final_seats} seat${Number(g.final_seats) === 1 ? '' : 's'}` : ''}` : 'Decided at close'}</td>
            </tr>
          ))}
        </tbody></table></div>
      </section>

      {st.open && live && (
        <section aria-labelledby="tr">
          <h2 id="tr">Guests reply by email</h2>
          <p className="small" style={{ margin: '8px 0 14px' }}>Invitations were sent from the host&apos;s Gmail. When a guest replies, it is read from that inbox automatically (about once a minute while this page is open), matched to the guest, and the headcount above updates. When replies close, every guest gets their outcome by email and the host gets the report.</p>
        </section>
      )}

      {st.open && !live && (
        <section aria-labelledby="tr">
          <h2 id="tr">Try a guest reply</h2>
          <p className="small" style={{ margin: '8px 0 14px' }}>In a live event guests answer by email. In this demo, type a reply on a guest&apos;s behalf and watch the headcount move.</p>
          <ReplyForm runId={run.id} guests={guests.map((g) => ({ guest_id: g.guest_id, name: g.name, status: g.status }))} />
        </section>
      )}

      <section aria-labelledby="ms">
        <details className="msgs card" open>
          <summary><span><h2 id="ms" style={{ fontSize: 26 }}>Messages ({emails.length})</h2><span className="small">{live ? 'Everything sent and received for this event. These emails are real: they went out from, and replies are read from, the host Gmail.' : 'Everything sent and received for this event. Emails are simulated in this demo; nothing reaches a real inbox.'}</span></span></summary>
          {emails.map((e) => (
            <div key={e.id} className={'mail' + (e.direction === 'in' ? ' in' : '')}>
              <div className="small"><span className="who">{e.direction === 'in' ? `Reply from ${nameOf.get(e.guest_id) ?? e.to_addr}` : `${kindLabel(e.kind)} to ${nameOf.get(e.guest_id) ?? e.to_addr}`}</span> · {ts(e.created_at)} · {emailStatusLabel(e, mode)}</div>
              {e.direction === 'in' && e.intent && <div className="small">{replyReadLabel(e)}</div>}
              <div><b>{e.subject}</b></div>
              <pre>{e.body}</pre>
            </div>
          ))}
        </details>
      </section>
    </>
  );
}
