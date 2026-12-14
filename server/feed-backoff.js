/* Retry pacing for calendar links that keep failing.

   A link that fails once or twice is usually a blip, so it is tried again on
   the next scheduled sync. From the third failure in a row the scheduled sync
   waits longer each time: 1h, 2h, 4h, 8h, 16h, then once a day. That keeps an
   abandoned free account with a dead link from being fetched 48 times a day
   forever. A manual "Sync calendars" or re-saving the property always tries
   at once, and the first success resets everything. */

export const BACKOFF_AFTER = 3;           // failures in a row before pacing starts
export const MAX_WAIT_MS = 24 * 3600e3;   // never wait longer than a day

export function retryWaitMs(failures) {
  const f = Number(failures) || 0;
  if (f < BACKOFF_AFTER) return 0;
  return Math.min(MAX_WAIT_MS, 3600e3 * 2 ** (f - BACKOFF_AFTER));
}

/* Should the scheduled sync try this feed now? `st` is the stored feed state
   ({ failures, lastTry }). A feed with no recorded attempt is always due. */
export function feedDue(st, now = Date.now()) {
  const wait = retryWaitMs(st?.failures);
  if (!wait) return true;
  const last = Date.parse(st?.lastTry || '');
  if (!Number.isFinite(last)) return true;
  return now - last >= wait;
}
