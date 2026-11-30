'use client';
import { useState } from 'react';
import { useRouter } from 'next/navigation';

export default function ReplyForm({ runId, guests }: { runId: string; guests: { guest_id: string; name: string }[] }) {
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
      setMsg(j.accepted === false ? j.reason : j.ok ? `Read as: ${j.interpreted_as}${j.plus_ones ? `, +${j.plus_ones}` : ''}` : j.error ?? 'Failed');
      if (j.ok) { setText(''); router.refresh(); }
    } finally { setBusy(false); }
  }

  return (
    <form onSubmit={send} className="card">
      <div className="row">
        <select value={guest} onChange={(e) => setGuest(e.target.value)}>{guests.map((g) => <option key={g.guest_id} value={g.guest_id}>{g.guest_id} {g.name}</option>)}</select>
        <input type="text" value={text} onChange={(e) => setText(e.target.value)} placeholder='e.g. "Yes, will bring my wife. She is vegetarian."' />
      </div>
      <p><button disabled={busy || !text.trim()}>Send this reply as the guest</button> <span className="small">{msg}</span></p>
      <p className="small">Real replies arrive by email. This box records a reply exactly as if it had arrived by email, for demos.</p>
    </form>
  );
}
