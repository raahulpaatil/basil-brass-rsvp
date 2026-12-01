'use client';
import { useState } from 'react';

export default function UploadForm() {
  const [busy, setBusy] = useState(false);
  const [errors, setErrors] = useState<string[]>([]);
  const [note, setNote] = useState('');
  const [picked, setPicked] = useState('');

  async function send(file: File) {
    setErrors([]); setNote(''); setBusy(true);
    try {
      const fd = new FormData();
      fd.append('file', file);
      const res = await fetch('/api/upload', { method: 'POST', body: fd });
      const j = await res.json();
      if (res.ok && j.ok) { window.location.href = j.page_url; return; }
      setErrors(j.errors ?? ['The upload did not go through.']);
      setNote(
        (j.host_notified
          ? j.email_mode === 'log' || (j.email_mode === 'gmail' && !j.live)
            ? 'A problem notice to the host was recorded in this demo (nothing was actually emailed). '
            : 'The host was emailed about this. '
          : 'The host email in the file is not valid, so nobody was notified. ') + 'No invitations were sent to guests.',
      );
    } catch {
      setErrors(['We could not reach the server. Please try again.']);
    } finally { setBusy(false); }
  }

  function onSubmit(e: React.FormEvent<HTMLFormElement>) {
    e.preventDefault();
    const file = (e.currentTarget.elements.namedItem('file') as HTMLInputElement).files?.[0];
    if (!file) { setErrors(['Choose an .xlsx guest list first.']); return; }
    void send(file);
  }

  async function useSample() {
    setErrors([]);
    try {
      const r = await fetch('/BasilBrass_Sample_Event.xlsx');
      const b = await r.blob();
      await send(new File([b], 'BasilBrass_Sample_Event.xlsx', { type: b.type }));
    } catch { setErrors(['We could not load the sample. Please try again.']); }
  }

  return (
    <form onSubmit={onSubmit}>
      <label className="drop">
        <input type="file" name="file" accept=".xlsx" onChange={(e) => setPicked(e.target.files?.[0]?.name ?? '')} />
        <strong>{picked || 'Choose your guest list'}</strong>
        <span>{picked ? 'Ready to go. Press “Send invitations”.' : 'An .xlsx file with a Guests sheet and an Event sheet'}</span>
      </label>
      <div className="row-actions">
        <button disabled={busy}>{busy ? 'Starting your event…' : 'Send invitations'}</button>
        <button type="button" className="ghost" disabled={busy} onClick={useSample}>Try the sample event</button>
      </div>
      <p className="small" style={{ marginBottom: 0 }}>New here? Download the <a href="/BasilBrass_Input_Template.xlsx">blank template</a>, or press the sample button to see a full 10-minute event with eight guests.</p>
      {errors.length > 0 && (
        <div className="err" role="alert" style={{ marginTop: 14 }}><strong>This file can&apos;t be used yet:</strong><ul>{errors.map((x, i) => <li key={i}>{x}</li>)}</ul>{note && <p>{note}</p>}</div>
      )}
    </form>
  );
}
