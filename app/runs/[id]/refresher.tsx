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
    <p className="small">
      {active ? 'This page refreshes every 8 seconds and does any due work (reminders, retries, closing). ' : 'This event is closed. '}
      <button type="button" onClick={checkNow} disabled={busy}>{busy ? 'Working…' : 'Process due work now'}</button>
    </p>
  );
}
