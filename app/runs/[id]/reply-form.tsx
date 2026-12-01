'use client';
import { useState } from 'react';
import { useRouter } from 'next/navigation';

export default function ReplyForm({ runId, guests }: { runId: string; guests: { guest_id: string; name: string; status: string }[] }) {
  const router = useRouter();
  const [guest, setGuest] = useState(guests[0]?.guest_id ?? '');
  const [text, setText] = useState('');
  const [msg, setMsg] = useState('');
  const [busy, setBusy] = useState(false);

  async function send(e: React.FormEvent) {
    e.preventDefault();
    setBusy(true); setMsg('');
    try {
      const res = await fetch('/api/replies', { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ run_id: runId, guest_id: guest, body: text }) });
      const j = await res.json();
      if (!j.ok) setMsg(j.error ?? 'Failed');
      else if (j.accepted === false) setMsg(j.reason);
      else {
        const who = j.source === 'gemini' ? `Gemini${j.model ? ` (${j.model})` : ''}` : 'fallback rules';
        const wait = j.retry_after_s ? ` Retry in about ${j.retry_after_s}s.` : '';
        setMsg(`Read as: ${j.interpreted_as}${j.plus_ones ? `, +${j.plus_ones}` : ''}${j.dietary?.length ? `, ${j.dietary.join(', ')}` : ''}, by ${who}.${j.review === 'pending' ? ` Gemini was unavailable (${j.llm_note}); a second look is queued.${wait}` : ''}`);
        setText('');
        router.refresh();
      }
    } catch {
      setMsg('Could not reach the server. Try again.');
    } finally { setBusy(false); }
  }

  return (
    <form onSubmit={send} className="card">
      <div className="row">
        <select value={guest} onChange={(e) => setGuest(e.target.value)} aria-label="Guest">{guests.map((g) => <option key={g.guest_id} value={g.guest_id}>{g.guest_id} {g.name}</option>)}</select>
        <input type="text" value={text} onChange={(e) => setText(e.target.value)} aria-label="Reply text" placeholder='e.g. "Yes, will bring my wife. She is vegetarian."' />
      </div>
      <p><button disabled={busy || !text.trim()}>{busy ? 'Reading the reply…' : 'Submit this reply as the guest'}</button> <span className="small" role="status">{msg}</span></p>
      <p className="small">Demo box. It stands in for an inbound email: nothing is emailed to the guest, and in this build guests cannot reply by email. The reply is read and counted exactly as an emailed reply would be (<code>POST /api/replies</code> does the same).</p>
    </form>
  );
}
