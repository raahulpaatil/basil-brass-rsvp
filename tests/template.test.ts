import { describe, it, expect } from 'vitest';
import fs from 'node:fs';
import { parseWorkbook } from '../lib/validate';

// The official template is checked offline so the live golden run does not have to start a real run with it.
describe('official input template', () => {
  it('parses cleanly into an event and guests', () => {
    const buf = fs.readFileSync(new URL('../public/BasilBrass_Input_Template.xlsx', import.meta.url));
    const r = parseWorkbook(buf, 'BasilBrass_Input_Template.xlsx');
    expect(r.errors).toEqual([]);
    expect(r.ok).toBe(true);
    expect(r.guests!.length).toBeGreaterThan(0);
    expect(r.event!.venue_capacity).toBeGreaterThan(0);
  });
});
