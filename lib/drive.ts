import type { Db } from './db';
import { logTick, needsChain, tickIsStale } from './chain';
import { defaultDeps, tickAll, type Deps } from './engine';

/**
 * Second, independent driver of the clock (the first is the self-scheduled chain in /api/tick): any page view or API request
 * runs one tick if none has run for a minute and an event still needs attention. Returns true if it ran a tick.
 */
export async function driveIfStale(db: Db, now: Date, deps: Deps = defaultDeps): Promise<boolean> {
  if (!(await tickIsStale(db, now, 60)) || !(await needsChain(db, now))) return false;
  const n = await tickAll(db, now, deps);
  await logTick(db, 'page', n, now);
  return true;
}
