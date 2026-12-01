import type { ReactNode } from 'react';
import './globals.css';
import { after } from 'next/server';
import { emailMode } from '@/lib/email';
import { getDb } from '@/lib/db';
import { driveIfStale } from '@/lib/drive';
import { modeBanner } from '@/lib/labels';

export const metadata = {
  title: 'Basil & Brass · RSVP and headcount',
  description: 'Upload a guest list. Get a reliable headcount.',
  robots: { index: false, follow: false, nocache: true },
};
export const viewport = { width: 'device-width', initialScale: 1 };
export const dynamic = 'force-dynamic';

export default function RootLayout({ children }: { children: ReactNode }) {
  const mode = emailMode();
  // Any page view keeps the clock running if the scheduled chain ever stalls.
  if (process.env.DATABASE_URL) after(async () => { try { await driveIfStale(getDb(), new Date()); } catch { /* best effort */ } });
  return (
    <html lang="en">
      <body>
        <header className="top">
          <div className="wrap">
            <a className="brand" href="/"><span className="mark" aria-hidden="true">B</span>Basil &amp; Brass</a>
            <span className={'demo' + (mode !== 'log' ? ' live' : '')} role="status"><i aria-hidden="true" />{modeBanner(mode, !!process.env.EMAIL_REROUTE_TO?.trim())}</span>
          </div>
        </header>
        <main className="wrap">{children}</main>
        <footer className="foot"><div className="wrap"><span>Basil &amp; Brass Events · RSVP and headcount</span><a href="/api/version">System status</a></div></footer>
      </body>
    </html>
  );
}
