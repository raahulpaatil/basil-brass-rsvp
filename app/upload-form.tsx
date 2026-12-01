'use client';
import { useState } from 'react';

export default function UploadForm() {
  const [busy, setBusy] = useState(false);
  const [errors, setErrors] = useState<string[]>([]);
  const [note, setNote] = useState('');

  async function onSubmit(e: React.FormEvent<HTMLFormElement>) {
    e.preventDefault();
    setErrors([]); setNote('');
    const form = e.currentTarget;
    const file = (form.elements.namedItem('file') as HTMLInputElement).files?.[0];
    if (!file) { setErrors(['Choose an .xlsx file first.']); return; }
    setBusy(true);
    try {
      const fd = new FormData();
      fd.append('file', file);
      const res = await fetch('/api/upload', { method: 'POST', body: fd });
      const j = await res.json();
      if (res.ok && j.ok) { window.location.href = j.page_url; return; }
      setErrors(j.errors ?? ['Upload failed.']);
      setNote(
        (j.host_notified
          ? j.email_mode === 'log'
            ? 'A problem email for the host was recorded (demo mode: it was not actually delivered). '
            : 'The host was emailed about this. '
          : 'The host email in the file is not valid, so nobody was notified. ') + 'Nothing was sent to guests.',
      );
    } catch {
      setErrors(['Could not reach the server. Try again.']);
    } finally { setBusy(false); }
  }

  return (
    <form onSubmit={onSubmit}>
      <input type="file" name="file" accept=".xlsx" />
      <p><button disabled={busy}>{busy ? 'Starting…' : 'Upload guest list and start RSVP'}</button></p>
      {errors.length > 0 && (
        <div className="err"><strong>This file cannot be used:</strong><ul>{errors.map((x, i) => <li key={i}>{x}</li>)}</ul><p>{note}</p></div>
      )}
    </form>
  );
}
