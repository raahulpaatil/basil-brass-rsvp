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
      if (!j.ok) setMsg(j.error ?? 'That reply could not be recorded.');
      else if (j.accepted === false) setMsg(j.reason);
      else {
        const label = ({ coming: 'Coming', declined: 'Declined', opt_out: 'Opted out', unclear: 'Unclear' } as Record<string, string>)[j.interpreted_as] ?? 'Unclear';
        const extra = [j.plus_ones ? `+${j.plus_ones}` : '', ...(j.dietary ?? [])].filter(Boolean).join(', ');
        setMsg(`Understood as ${label}${extra ? ` (${extra})` : ''}.${j.review === 'pending' ? ' Read with backup rules for now; it will be re-checked shortly.' : ''}`);
        setText('');
        router.refresh();
      }
    } catch {
      setMsg('We could not reach the server. Please try again.');
    } finally { setBusy(false); }
  }

  return (
    <form onSubmit={send} className="card">
      <div className="field">
        <select value={guest} onChange={(e) => setGuest(e.target.value)} aria-label="Guest">{guests.map((g) => <option key={g.guest_id} value={g.guest_id}>{g.name}</option>)}</select>
        <input type="text" value={text} onChange={(e) => setText(e.target.value)} aria-label="Reply text" placeholder="e.g. Yes, I’ll bring my wife. She’s vegetarian." />
      </div>
      <div className="row-actions"><button disabled={busy || !text.trim()}>{busy ? 'Reading the reply…' : 'Send this reply'}</button></div>
      <span className="small status-line" role="status">{msg}</span>
    </form>
  );
}
