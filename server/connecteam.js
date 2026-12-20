/* Connecteam scheduler client.
   POST https://api.connecteam.com/scheduler/v1/schedulers/{schedulerId}/shifts
   - answers { requestId, data: { shifts: [{ id, title, startTime, endTime, ... }] } }
   DELETE https://api.connecteam.com/scheduler/v1/schedulers/{schedulerId}/shifts/{shiftId}
   - removes one shift (used for cancelled bookings, and for moved ones before resending)
   - X-API-KEY header
   - body is an ARRAY of shifts, 1..500 per call
   - startTime/endTime are epoch SECONDS (values > 1e12 are rejected as ms)
   - title OR jobId required; a published non-open shift needs >=1 assignedUserIds
   - a shift may not exceed 24h
*/
const MAX_BATCH = 500;
const TIMEOUT_MS = 20000;
const MAX_SHIFT_SECONDS = 24 * 3600;

/* Wall-clock in a named zone -> epoch seconds, without a date library.
   Guess the instant as if UTC, measure the zone's offset there, correct,
   then re-measure once in case the correction crossed a DST boundary. */
function tzOffsetMs(utcMs, tz) {
  const f = new Intl.DateTimeFormat('en-US', { timeZone: tz, hour12: false,
    year: 'numeric', month: '2-digit', day: '2-digit',
    hour: '2-digit', minute: '2-digit', second: '2-digit' });
  const p = Object.fromEntries(
    f.formatToParts(new Date(utcMs)).filter(x => x.type !== 'literal').map(x => [x.type, x.value]));
  return Date.UTC(+p.year, +p.month - 1, +p.day, +p.hour % 24, +p.minute, +p.second) - utcMs;
}
export function zonedToEpochSeconds(date, hhmm, tz) {
  const [h, m] = hhmm.split(':').map(Number);
  const guess = Date.UTC(+date.slice(0, 4), +date.slice(5, 7) - 1, +date.slice(8, 10), h, m);
  let t = guess - tzOffsetMs(guess, tz);
  const again = tzOffsetMs(t, tz);
  if (again !== tzOffsetMs(guess, tz)) t = guess - again;
  return Math.floor(t / 1000);
}

/* A turnover job -> one Connecteam shift. */
export function jobToShift(job, cfg) {
  const tz = job.timezone || cfg.timezone || 'America/New_York';
  const startTime = zonedToEpochSeconds(job.date, job.from, tz);
  let endTime = zonedToEpochSeconds(job.date, job.to, tz);
  if (endTime <= startTime) endTime = startTime + 3600;           // guard inverted windows
  if (endTime - startTime > MAX_SHIFT_SECONDS) endTime = startTime + MAX_SHIFT_SECONDS;

  const userIds = (cfg.userIdByDoor && cfg.userIdByDoor[job.doorId]) || [];
  const assignedUserIds = Array.isArray(userIds) ? userIds : [userIds];
  // A published, non-open shift MUST carry an assignee. With nobody mapped,
  // send it as a draft rather than have the whole batch rejected.
  const isPublished = assignedUserIds.length > 0 && cfg.publish !== false;

  const notes = [];
  if (job.kind === 'sameday') notes.push(`<b>SAME-DAY TURN</b> — guest arrives ${job.next}. Hard stop ${job.to}.`);
  if (job.linen && job.linen.status === 'offsite')
    notes.push(`<b>PICK UP LINEN FIRST</b> — clean linen is at ${job.linen.where || 'the laundromat'}.`
      + (job.linen.note ? ` ${job.linen.note}` : ''));
  if (job.blocked) notes.push('Owner block follows this checkout — no guest arriving, so there is slack.');

  const shift = {
    startTime, endTime, timezone: tz,
    title: `${job.kind === 'sameday' ? '⚡ ' : ''}Turnover — ${job.door}`,
    isPublished,
    isOpenShift: false,
    assignedUserIds,
    color: job.kind === 'sameday' ? '#A8402C' : '#1F5C52',
  };
  if (notes.length) shift.notes = notes.map(html => ({ html }));
  return shift;
}

export function validateShift(s) {
  const errs = [];
  if (!Number.isInteger(s.startTime) || s.startTime <= 0) errs.push('startTime must be a positive integer');
  if (!Number.isInteger(s.endTime) || s.endTime <= 0) errs.push('endTime must be a positive integer');
  if (s.startTime > 1e12 || s.endTime > 1e12) errs.push('timestamps look like milliseconds; must be epoch seconds');
  if (s.endTime <= s.startTime) errs.push('endTime must be after startTime');
  if (s.endTime - s.startTime > MAX_SHIFT_SECONDS) errs.push('shift exceeds 24h');
  if (!s.title && !s.jobId) errs.push('title or jobId required');
  if (s.isPublished && !s.isOpenShift && !(s.assignedUserIds || []).length)
    errs.push('a published non-open shift needs at least one assignedUserIds');
  if (s.isOpenShift && (s.assignedUserIds || []).length)
    errs.push('an open shift must have empty assignedUserIds');
  return errs;
}

export async function pushShifts(jobs, cfg, { dryRun = false, fetchImpl = fetch } = {}) {
  const shifts = jobs.map(j => jobToShift(j, cfg));
  const problems = [];
  shifts.forEach((s, i) => validateShift(s).forEach(e => problems.push(`shift ${i} (${jobs[i].door} ${jobs[i].date}): ${e}`)));
  if (problems.length) return { ok: false, sent: 0, problems, shifts };
  if (!shifts.length) return { ok: true, sent: 0, batches: 0, problems: [], shifts };

  const batches = [];
  for (let i = 0; i < shifts.length; i += MAX_BATCH) batches.push(shifts.slice(i, i + MAX_BATCH));

  if (dryRun) return { ok: true, dryRun: true, sent: shifts.length, batches: batches.length, problems: [], shifts };

  const base = cfg.baseUrl || 'https://api.connecteam.com';
  const url = `${base}/scheduler/v1/schedulers/${cfg.schedulerId}/shifts`
    + `?notifyUsers=${cfg.notifyUsers === false ? 'false' : 'true'}`;
  const results = [];
  const ids = new Array(shifts.length).fill(null);
  let sent = 0;
  for (const batch of batches) {
    const r = await fetchImpl(url, {
      method: 'POST',
      headers: { 'X-API-KEY': cfg.apiKey, 'Content-Type': 'application/json' },
      body: JSON.stringify(batch),
      signal: AbortSignal.timeout(TIMEOUT_MS),
    });
    const text = await r.text();
    let body; try { body = JSON.parse(text) } catch { body = text }
    // Batches already accepted stay counted in `sent`, so a retry doesn't resend them.
    if (!r.ok) return { ok: false, sent, problems: [`HTTP ${r.status}: ${text.slice(0, 400)}`], results, shifts, ids };
    results.push(body);
    // Match the created IDs back by start time and title: the docs don't promise order.
    const created = Array.isArray(body?.data?.shifts) ? body.data.shifts : [];
    const used = new Set();
    batch.forEach((sh, i) => {
      const k = created.findIndex((c, ci) => !used.has(ci) && c && c.startTime === sh.startTime && c.title === sh.title);
      if (k !== -1) { used.add(k); ids[sent + i] = String(created[k].id || '') || null; }
    });
    sent += batch.length;
  }
  return { ok: true, sent: shifts.length, batches: batches.length, problems: [], results, shifts, ids };
}

/* Remove one shift. A shift that is already gone counts as removed. */
export async function deleteShift(shiftId, cfg, { fetchImpl = fetch } = {}) {
  const base = cfg.baseUrl || 'https://api.connecteam.com';
  const url = `${base}/scheduler/v1/schedulers/${cfg.schedulerId}/shifts/${encodeURIComponent(shiftId)}`
    + `?notifyUsers=${cfg.notifyUsers === false ? 'false' : 'true'}`;
  try {
    const r = await fetchImpl(url, { method: 'DELETE', headers: { 'X-API-KEY': cfg.apiKey },
      signal: AbortSignal.timeout(TIMEOUT_MS) });
    const text = await r.text();
    if (r.ok || r.status === 404) return { ok: true, status: r.status };
    return { ok: false, status: r.status, error: `HTTP ${r.status}: ${text.slice(0, 300)}` };
  } catch (e) {
    return { ok: false, status: 0, error: String(e?.message || e) };
  }
}
