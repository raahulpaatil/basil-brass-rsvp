import type { ReactNode } from 'react';
import './globals.css';
import { emailMode } from '@/lib/email';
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
  return (
    <html lang="en">
      <body>
        <header className="top">
          <div className="wrap">
            <a className="brand" href="/"><span className="mark" aria-hidden="true">B</span>Basil &amp; Brass</a>
            <span className={'demo' + (mode === 'resend' ? ' live' : '')} role="status"><i aria-hidden="true" />{modeBanner(mode, !!process.env.EMAIL_REROUTE_TO?.trim())}</span>
          </div>
        </header>
        <main className="wrap">{children}</main>
        <footer className="foot"><div className="wrap"><span>Basil &amp; Brass Events · RSVP and headcount</span><a href="/api/version">System status</a></div></footer>
      </body>
    </html>
  );
}
