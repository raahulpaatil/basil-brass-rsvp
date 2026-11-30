import type { AllocOutput } from './allocate';

const NONE = new Set(['', 'none', 'no', 'nil', 'na', 'n/a', 'nothing', 'no restrictions', 'no requirements']);

export function normalizeDietary(list: string[]): string[] {
  const out: string[] = [];
  for (const raw of list) {
    const s = String(raw ?? '').trim().toLowerCase().replace(/\s+/g, ' ');
    if (!NONE.has(s)) out.push(s.slice(0, 60));
  }
  return out;
}

export function buildFinalReport(eventId: string, rows: AllocOutput[], dietaryByGuest: Map<string, string[]>) {
  const lines = rows.map((r) => `${r.guest_id} | ${r.status} | ${r.seats}`);
  const total = rows.reduce((n, r) => n + (r.status === 'ATTENDING' ? r.seats : 0), 0);
  const counts = new Map<string, number>();
  for (const r of rows) {
    if (r.status !== 'ATTENDING') continue;
    for (const d of normalizeDietary(dietaryByGuest.get(r.guest_id) ?? [])) counts.set(d, (counts.get(d) ?? 0) + 1);
  }
  const dietLines = [...counts.entries()].sort((a, b) => b[1] - a[1] || a[0].localeCompare(b[0])).map(([k, v]) => `${k}: ${v}`);
  const body = [
    ...lines,
    '',
    `Total headcount: ${total}`,
    '',
    'Dietary requirements:',
    ...(dietLines.length ? dietLines : ['none']),
  ].join('\n');
  return { subject: `[${eventId}] Final headcount`, body, total };
}
