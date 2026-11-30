import type { ReactNode } from 'react';

export const metadata = { title: 'Basil & Brass RSVP and headcount', description: 'Upload a guest list. Get a reliable headcount.' };

const css = `
:root{--bg:#faf7f2;--ink:#1d2320;--mut:#667068;--line:#e3ddd0;--acc:#2f5d3a;--brass:#b08a3e;--bad:#a8341f;--card:#fff}
*{box-sizing:border-box}body{margin:0;background:var(--bg);color:var(--ink);font:15px/1.5 system-ui,-apple-system,Segoe UI,Roboto,sans-serif}
a{color:var(--acc)}main{max-width:980px;margin:0 auto;padding:28px 18px 80px}
h1{font-size:26px;margin:0 0 4px}h2{font-size:18px;margin:28px 0 10px}.sub{color:var(--mut);margin:0 0 22px}
.card{background:var(--card);border:1px solid var(--line);border-radius:12px;padding:18px;margin:12px 0}
button,.btn{background:var(--acc);color:#fff;border:0;border-radius:8px;padding:9px 16px;font-size:15px;cursor:pointer}button:disabled{opacity:.5}
input[type=text],textarea,select,input[type=file]{width:100%;padding:8px;border:1px solid var(--line);border-radius:8px;font:inherit;background:#fff}
table{width:100%;border-collapse:collapse;font-size:14px}th,td{text-align:left;padding:7px 8px;border-bottom:1px solid var(--line);vertical-align:top}th{color:var(--mut);font-weight:600}
.pill{display:inline-block;padding:1px 9px;border-radius:99px;font-size:12px;border:1px solid var(--line);background:#f3efe6}
.ok{color:var(--acc)}.err{color:var(--bad)}pre{white-space:pre-wrap;background:#f3efe6;border-radius:8px;padding:10px;margin:6px 0;font-size:13px}
.mail{border-left:3px solid var(--brass);padding-left:10px;margin:10px 0}.mail.in{border-color:var(--acc)}.small{font-size:12px;color:var(--mut)}
.row{display:grid;grid-template-columns:1fr 1fr;gap:10px}@media(max-width:640px){.row{grid-template-columns:1fr}}
`;

export default function RootLayout({ children }: { children: ReactNode }) {
  return (
    <html lang="en">
      <head><style dangerouslySetInnerHTML={{ __html: css }} /></head>
      <body><main>{children}</main></body>
    </html>
  );
}
