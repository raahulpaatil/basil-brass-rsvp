'use client';
import { useEffect, useState } from 'react';
import { useRouter } from 'next/navigation';

export default function Refresher({ active }: { active: boolean }) {
  const router = useRouter();
  const [busy, setBusy] = useState(false);
  useEffect(() => {
    if (!active) return;
    const t = setInterval(() => router.refresh(), 8000);
    return () => clearInterval(t);
  }, [active, router]);
  async function checkNow() {
    setBusy(true);
    try { await fetch('/api/tick', { method: 'POST' }); } finally { setBusy(false); router.refresh(); }
  }
  return (
    <div className="live-bar">
      <span className="small">{active ? 'Live: this page updates itself every few seconds, and reminders go out on schedule.' : 'This event is closed. The numbers below are final.'}</span>
      {active && <button type="button" className="ghost small-btn" onClick={checkNow} disabled={busy}>{busy ? 'Checking…' : 'Check for updates now'}</button>}
    </div>
  );
}
