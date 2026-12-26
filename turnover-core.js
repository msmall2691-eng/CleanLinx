/* ============================================================
   turnover-core.js  —  THROWAWAY SPIKE
   iCal (many hosts) -> one cleaner's schedule
   Plain ES module, no deps. Runs in Node and in the browser.
   ============================================================ */

/* ---------- 1. iCal parsing ---------- */

// RFC 5545 line unfolding: a CRLF followed by space/tab continues the line.
export function unfold(text) {
  return text.replace(/\r\n/g, '\n').replace(/\n[ \t]/g, '');
}

// Parse "20260115" or "20260115T110000Z" -> {y,m,d, hasTime}
function parseIcalDate(raw) {
  const m = /^(\d{4})(\d{2})(\d{2})(?:T(\d{2})(\d{2})(\d{2})(Z)?)?$/.exec(raw.trim());
  if (!m) return null;
  return {
    y: +m[1], m: +m[2], d: +m[3],
    hh: m[4] ? +m[4] : 0, mm: m[5] ? +m[5] : 0,
    hasTime: !!m[4], utc: !!m[7],
  };
}

// Civil date -> "YYYY-MM-DD". We deliberately never build a JS Date from the
// feed. Date objects drag in the runtime's timezone and that is where the
// phantom same-day-turn bugs come from.
export function ymd(p) {
  const pad = (n) => String(n).padStart(2, '0');
  return `${p.y}-${pad(p.m)}-${pad(p.d)}`;
}

// Days between two YYYY-MM-DD strings, via a UTC-noon anchor so DST can't bite.
export function dayDiff(a, b) {
  const A = Date.UTC(+a.slice(0, 4), +a.slice(5, 7) - 1, +a.slice(8, 10), 12);
  const B = Date.UTC(+b.slice(0, 4), +b.slice(5, 7) - 1, +b.slice(8, 10), 12);
  return Math.round((B - A) / 86400000);
}

export function addDays(dstr, n) {
  const t = Date.UTC(+dstr.slice(0, 4), +dstr.slice(5, 7) - 1, +dstr.slice(8, 10), 12)
    + n * 86400000;
  const d = new Date(t);
  const pad = (x) => String(x).padStart(2, '0');
  return `${d.getUTCFullYear()}-${pad(d.getUTCMonth() + 1)}-${pad(d.getUTCDate())}`;
}

export function weekdayShort(dstr) {
  const t = Date.UTC(+dstr.slice(0, 4), +dstr.slice(5, 7) - 1, +dstr.slice(8, 10), 12);
  return ['Sun','Mon','Tue','Wed','Thu','Fri','Sat'][new Date(t).getUTCDay()];
}

/* A reservation is a BLOCK, not a guest, when the summary says so.
   Airbnb exports owner blocks as "Airbnb (Not available)"; Vrbo uses
   "Blocked"/"Unavailable". Treating a block as a guest invents cleans. */
const BLOCK_RE = /not available|unavailable|blocked|owner|maintenance/i;

export function parseFeed(icsText) {
  const text = unfold(icsText);
  const events = [];
  const blocks = text.split(/BEGIN:VEVENT/).slice(1);

  for (const raw of blocks) {
    const body = raw.split(/END:VEVENT/)[0];
    const get = (key) => {
      const re = new RegExp('^' + key + '(?:;[^:\\n]*)?:(.*)$', 'mi');
      const m = re.exec(body);
      return m ? m[1].trim() : null;
    };
    // A cancelled booking can stay in a feed with STATUS:CANCELLED; it is not a stay.
    if ((get('STATUS') || '').toUpperCase() === 'CANCELLED') continue;
    const dtstart = get('DTSTART');
    const dtend = get('DTEND');
    if (!dtstart || !dtend) continue;

    const s = parseIcalDate(dtstart);
    const e = parseIcalDate(dtend);
    if (!s || !e) continue;

    const summary = get('SUMMARY') || '';
    events.push({
      uid: get('UID') || `${ymd(s)}_${ymd(e)}`, // UID is the only safe join key
      summary,
      description: get('DESCRIPTION') || '',
      firstNight: ymd(s),
      // DTEND is EXCLUSIVE. For a date-value event it IS checkout day.
      checkout: ymd(e),
      lastNight: addDays(ymd(e), -1),
      // X-TB-KIND is Turn Board's own mark: the host said this block is a guest.
      isBlock: (get('X-TB-KIND') || '').toLowerCase() === 'guest' ? false : BLOCK_RE.test(summary),
      marked: (get('X-TB-KIND') || '').toLowerCase() === 'guest',
      nights: dayDiff(ymd(s), ymd(e)),
      source: get('X-TB-SOURCE') || '',
      // Turn Board's own mark: another site has a separate booking on these exact dates.
      alsoOn: get('X-TB-ALSO') || '',
    });
  }
  events.sort((a, b) => a.firstNight.localeCompare(b.firstNight));
  return events;
}

/* ---------- 1b. Several calendars for one property ---------- */

/* Which site a calendar link belongs to, from its address. */
export function sourceOf(url) {
  let host = '';
  try { host = new URL(String(url)).hostname.toLowerCase(); } catch { return 'Calendar'; }
  if (/(^|\.)airbnb\./.test(host)) return 'Airbnb';
  if (/(^|\.)(vrbo|homeaway|abritel|fewo-direkt|stayz|bookabach)\./.test(host)) return 'Vrbo';
  if (/(^|\.)booking\.com$/.test(host)) return 'Booking.com';
  return 'Calendar';
}

/* Hosts sync their sites with each other, so a Vrbo guest shows up in the
   Airbnb export as "Airbnb (Not available)", and an Airbnb guest can show up
   in Vrbo's export as "Blocked". Read on its own, that block hides a real
   guest: no clean for their checkout, and no same-day flag before them.

   With every site's link for a property we can tell them apart: a block that
   lines up with a guest stay on another site (within a day at each end, as
   sync can shift a date) is that stay's mirror and is dropped. A block that
   matches nothing is a real owner block. A guest that appears twice with the same
   dates (on two sites, or twice in one export) is one stay, kept once.

   feeds: [{ source, text }] in the order the host added them. */
export function mergeFeeds(feeds) {
  const all = [];
  feeds.forEach((f, i) => {
    for (const ev of parseFeed(f.text || '')) all.push({ ...ev, source: ev.source || f.source || 'Calendar', feed: i });
  });
  const near = (a, b) => Math.abs(dayDiff(a, b)) <= 1;
  const guests = [];
  for (const g of all.filter((e) => !e.isBlock)) {
    const twin = guests.find((o) => o.uid === g.uid
      || (o.firstNight === g.firstNight && o.checkout === g.checkout));
    if (!twin) { guests.push(g); continue; }
    // Same stay on two sites: keep the copy from the site that took the booking,
    // which is the one whose UID carries that site's name (e.g. "...@airbnb.com").
    const own = (e) => new RegExp(e.source.replace(/\W.*$/, ''), 'i').test(e.uid);
    const keep = !own(twin) && own(g) ? g : twin, other = keep === g ? twin : g;
    // Two sites each listing a booking on these dates, under different IDs, may be
    // two guests: one clean either way, but the host is asked to check.
    const alsoOn = other.feed !== keep.feed && other.uid !== keep.uid ? other.source : (twin.alsoOn || '');
    guests[guests.indexOf(twin)] = { ...keep, alsoOn };
  }
  const blocks = [];
  for (const b of all.filter((e) => e.isBlock)) {
    const mirror = guests.some((g) => g.feed !== b.feed && near(b.firstNight, g.firstNight) && near(b.checkout, g.checkout));
    if (mirror) continue;
    if (blocks.some((o) => o.feed !== b.feed && o.firstNight === b.firstNight && o.checkout === b.checkout)) continue;
    blocks.push(b);
  }
  return [...guests, ...blocks]
    .map(({ feed, ...e }) => e)
    .sort((a, b) => a.firstNight.localeCompare(b.firstNight));
}

/* Two guest stays at one property whose nights overlap: a double booking,
   usually one guest on Airbnb and one on Vrbo before the sites synced. A stay
   that checks out the day the next one arrives is a same-day turn, not an
   overlap. Only stays that haven't ended yet (checkout after today) count. */
export function findOverlaps(events, { today = '', ok = {} } = {}) {
  const g = events.filter((e) => !e.isBlock && (!today || e.checkout > today));
  const out = [];
  const one = (e, source) => ({ source: source || e.source || 'Calendar', firstNight: e.firstNight, checkout: e.checkout });
  const add = (o) => { o.key = `${o.a.firstNight}_${o.a.checkout}_${o.b.firstNight}_${o.b.checkout}`; if (!ok[o.key]) out.push(o); };
  // The same dates on two sites (merged into one stay above): possibly two guests.
  for (const e of g) if (e.alsoOn) add({ a: one(e), b: one(e, e.alsoOn), same: true });
  for (let i = 0; i < g.length; i++) {
    for (let j = i + 1; j < g.length; j++) {
      const a = g[i], b = g[j];
      if (a.firstNight < b.checkout && b.firstNight < a.checkout) add({ a: one(a), b: one(b) });
    }
  }
  return out;
}

/* Write merged events back out as one calendar, so everything that reads a
   property's calendar text sees every site at once. */
export function eventsToIcs(events) {
  const d = (s) => s.replace(/-/g, '');
  // Summary and description are still in the feed's own escaped form; only strip line breaks.
  const one = (s) => String(s || '').replace(/[\r\n]+/g, ' ');
  const lines = ['BEGIN:VCALENDAR', 'VERSION:2.0', 'PRODID:-//turn-board//merged//EN'];
  for (const e of events) {
    lines.push('BEGIN:VEVENT', `UID:${e.uid}`, `DTSTART;VALUE=DATE:${d(e.firstNight)}`, `DTEND;VALUE=DATE:${d(e.checkout)}`,
      `SUMMARY:${one(e.summary)}`, `X-TB-SOURCE:${one(e.source).replace(/[^\w. -]/g, '')}`);
    if (e.description) lines.push(`DESCRIPTION:${one(e.description)}`);
    if (e.marked) lines.push('X-TB-KIND:guest');
    if (e.alsoOn) lines.push(`X-TB-ALSO:${one(e.alsoOn).replace(/[^\w. -]/g, '')}`);
    lines.push('END:VEVENT');
  }
  lines.push('END:VCALENDAR');
  return lines.join('\r\n') + '\r\n';
}

/* ---------- 1c. Blocked dates the host has answered ---------- */

/* A property with one calendar link can't tell a real owner block from a
   guest who booked on another site: Airbnb shows both as "Not available".
   So we ask the host, once per blocked range, and remember the answer by its
   dates (block UIDs aren't stable across exports). */
export const blockKey = (e) => `${e.firstNight}_${e.checkout}`;

/* Blocks we'd ask about: upcoming, a normal stay's length, and inside the
   next year. Long or far-off blocks are a site's booking window or a season
   closed off, not a guest. */
export const ASK_MAX_NIGHTS = 28;
export function blocksToAsk(events, { today, answers = {} } = {}) {
  const horizon = addDays(today, 365);
  return events.filter((e) => e.isBlock && !e.marked && e.checkout >= today && e.nights >= 1
      && e.nights <= ASK_MAX_NIGHTS && e.firstNight <= horizon && !answers[blockKey(e)])
    .map((e) => ({ key: blockKey(e), firstNight: e.firstNight, checkout: e.checkout, nights: e.nights }));
}

/* Turn the blocks the host called guest stays into guests, so they get a clean. */
export function applyBlockAnswers(events, answers) {
  if (!answers || !Object.keys(answers).length) return events;
  return events.map((e) => e.isBlock && answers[blockKey(e)] === 'guest'
    ? { ...e, isBlock: false, marked: true, source: 'Another site' } : e);
}

/* ---------- 2. Turnover derivation ---------- */

/* For each guest departure, produce a job with a real time window.
   Same-day turn  -> hard window checkoutTime..checkinTime
   Gap of N days  -> soft window, N days of slack
   Nothing after  -> open window */
export function deriveJobs(property, events) {
  const jobs = [];
  const guests = events.filter((e) => !e.isBlock);

  for (const ev of guests) {
    // Hard windows are driven by the next GUEST arrival. An owner block that
    // starts on checkout day means nobody is arriving, so the clean has slack
    // even though the calendar looks back-to-back. Getting this wrong invents
    // a 4-hour panic that doesn't exist.
    const nextGuest = property.platform === 'residential' ? null : guests
      .filter((o) => o.uid !== ev.uid && o.firstNight >= ev.checkout)
      .sort((a, b) => a.firstNight.localeCompare(b.firstNight))[0];

    const blockedAfter = events.some(
      (o) => o.isBlock && o.firstNight <= ev.checkout && o.checkout > ev.checkout
    ) || events.some((o) => o.isBlock && o.firstNight === ev.checkout);

    let kind, slackDays = null, nextArrival = null;
    if (!nextGuest) {
      kind = 'open';
    } else {
      nextArrival = nextGuest.firstNight;
      slackDays = dayDiff(ev.checkout, nextGuest.firstNight);
      kind = slackDays === 0 ? 'sameday' : slackDays === 1 ? 'next-day' : 'flex';
    }

    jobs.push({
      id: `${property.id}:${ev.uid}`,
      propertyId: property.id,
      property: property.name,
      hostName: property.hostName,
      platform: property.platform,
      cleanerId: property.cleanerId,
      date: ev.checkout,          // the clean happens on checkout day
      kind,
      slackDays,
      nextArrival,
      // The next stay's checkout, so its guest count can be found by its dates.
      nextCheckout: nextGuest ? nextGuest.checkout : null,
      blockedAfter,
      minutes: property.cleanMinutes,
      windowStart: property.checkoutTime,
      windowEnd: kind === 'sameday' ? property.checkinTime : '20:00',
      guestNights: ev.nights,
      stayFrom: ev.firstNight,
      uid: ev.uid,
      source: ev.source || '',
      marked: !!ev.marked,
      // The naive reading — DTEND as "last night" — lands here instead.
      naiveDate: ev.lastNight,
    });
  }
  jobs.sort((a, b) => a.date.localeCompare(b.date));
  return jobs;
}

/* ---------- 3. Cleaner capacity: the bit no host-side tool can see ---------- */

const toMin = (hhmm) => (+hhmm.slice(0, 2)) * 60 + (+hhmm.slice(3, 5));
const toHHMM = (m) => `${String(Math.floor(m / 60)).padStart(2, '0')}:${String(m % 60).padStart(2, '0')}`;

export function analyseDay(cleaner, jobsForDay) {
  const sameday = jobsForDay.filter((j) => j.kind === 'sameday');
  const flex = jobsForDay.filter((j) => j.kind !== 'sameday');
  const travel = cleaner.travelMinutes;

  const work = (list) => list.reduce((s, j) => s + j.minutes, 0);
  const withTravel = (list) => work(list) + Math.max(0, list.length - 1) * travel;

  // Hard window = the tightest same-day window on the plate that day.
  let hardWindow = null;
  if (sameday.length) {
    const start = Math.max(...sameday.map((j) => toMin(j.windowStart)));
    const end = Math.min(...sameday.map((j) => toMin(j.windowEnd)));
    hardWindow = { start, end, span: end - start };
  }

  const samedayNeed = withTravel(sameday);
  const dayCapacity = toMin(cleaner.dayEnd) - toMin(cleaner.dayStart);
  const totalNeed = withTravel(jobsForDay);

  const problems = [];
  if (hardWindow && samedayNeed > hardWindow.span) {
    problems.push({
      severity: 'critical',
      code: 'window-overflow',
      text: `${sameday.length} same-day turns need ${fmtDur(samedayNeed)} inside a ${fmtDur(hardWindow.span)} window (${toHHMM(hardWindow.start)}–${toHHMM(hardWindow.end)}).`,
    });
  }
  if (totalNeed > dayCapacity) {
    problems.push({
      severity: totalNeed > dayCapacity * 1.25 ? 'critical' : 'warning',
      code: 'over-capacity',
      text: `${fmtDur(totalNeed)} of work on a ${fmtDur(dayCapacity)} day.`,
    });
  }
  // Same-day turns for one cleaner spread across more than one host:
  // nobody on either side can see this collision.
  const hosts = new Set(sameday.map((j) => j.hostName));
  if (sameday.length > 1 && hosts.size > 1) {
    problems.push({
      severity: 'warning',
      code: 'cross-host',
      text: `Same-day turns for ${hosts.size} different hosts (${[...hosts].join(', ')}). Neither host can see the other's booking.`,
    });
  }

  return { sameday, flex, hardWindow, samedayNeed, totalNeed, dayCapacity, problems };
}

export function fmtDur(min) {
  const h = Math.floor(min / 60), m = min % 60;
  if (h && m) return `${h}h ${m}m`;
  if (h) return `${h}h`;
  return `${m}m`;
}

/* Times read the way people say them: "11 AM", "3:30 PM", never "15:00".
   A clean has a hard end only when the next guest arrives the same day;
   otherwise it starts after checkout, so we say that rather than invent an
   end time. Shared by the alert email and text so they match the app. */
export function clockLabel(t) {
  const m = /^(\d{1,2}):(\d{2})/.exec(String(t || ''));
  if (!m) return String(t || '');
  let h = +m[1]; const mm = m[2], ap = h >= 12 ? 'PM' : 'AM';
  h = h % 12 || 12;
  return mm === '00' ? `${h} ${ap}` : `${h}:${mm} ${ap}`;
}
export function cleanWindowLabel(job) {
  return job.kind === 'sameday'
    ? `${clockLabel(job.from)} – ${clockLabel(job.to)}`
    : `After ${clockLabel(job.from)}`;
}
/* The next guest is named by date ("Sun, Dec 20"). "Tomorrow" or "in 3 days"
   would be read as counted from today, but the gap is counted from checkout,
   and an alert can arrive weeks before the clean. */
export function arrivalDateLabel(ymd) {
  const m = /^(\d{4})-(\d{2})-(\d{2})/.exec(String(ymd || ''));
  if (!m) return '';
  const d = new Date(Date.UTC(+m[1], +m[2] - 1, +m[3], 12));
  return `${['Sun','Mon','Tue','Wed','Thu','Fri','Sat'][d.getUTCDay()]}, ${['Jan','Feb','Mar','Apr','May','Jun','Jul','Aug','Sep','Oct','Nov','Dec'][d.getUTCMonth()]} ${d.getUTCDate()}`;
}
export function nextGuestLabel(job) {
  if (job.kind === 'sameday') return `Same-day turn · check-in ${clockLabel(job.to)}`;
  const n = arrivalDateLabel(job.next || job.nextArrival);
  return n ? `Next check-in ${n}` : 'No check-in booked yet';
}
export function durationLabel(min) {
  const m = +min || 0, h = Math.floor(m / 60), r = m % 60;
  if (h && r) return `${h} hr ${r} min`;
  if (h) return `${h} hr${h === 1 ? '' : 's'}`;
  return `${r} min`;
}

/* ---------- 4. Cancellation detection by UID diff ---------- */

export function diffSnapshots(prevUids, currentEvents) {
  const now = new Set(currentEvents.map((e) => e.uid));
  const gone = [...prevUids].filter((u) => !now.has(u));
  const added = currentEvents.filter((e) => !prevUids.has(e.uid)).map((e) => e.uid);
  return { cancelled: gone, added };
}

/* ---------- 5. Emit ONE iCal for the cleaner (the inversion) ---------- */

export function jobsToIcs(cleanerName, jobs) {
  const stamp = '20261114T090000Z';
  const esc = (s) => String(s).replace(/([,;\\])/g, '\\$1').replace(/\n/g, '\\n');
  const lines = [
    'BEGIN:VCALENDAR', 'VERSION:2.0',
    'PRODID:-//turnkit spike//cleaner feed//EN',
    'CALSCALE:GREGORIAN', 'METHOD:PUBLISH',
    `X-WR-CALNAME:${esc(cleanerName)} — turnovers`,
    'X-WR-TIMEZONE:America/New_York',
  ];
  for (const j of jobs) {
    const d = j.date.replace(/-/g, '');
    const st = j.windowStart.replace(':', '') + '00';
    const en = j.windowEnd.replace(':', '') + '00';
    lines.push(
      'BEGIN:VEVENT',
      `UID:${esc(j.id)}@turnkit`,
      `DTSTAMP:${stamp}`,
      `DTSTART;TZID=America/New_York:${d}T${st}`,
      `DTEND;TZID=America/New_York:${d}T${en}`,
      `SUMMARY:${esc((j.kind === 'sameday' ? '⚡ ' : '') + j.property)}`,
      `LOCATION:${esc(j.property)}`,
      `DESCRIPTION:${esc(
        `Host: ${j.hostName} (${j.platform})\n` +
        `Clean: ${fmtDur(j.minutes)}\n` +
        (j.kind === 'sameday'
          ? `SAME-DAY TURN — guest arrives ${j.nextArrival}`
          : j.nextArrival ? `Next arrival ${j.nextArrival} (${j.slackDays}d slack)` : 'No arrival booked yet')
      )}`,
      'END:VEVENT'
    );
  }
  lines.push('END:VCALENDAR');
  return lines.join('\r\n');
}

/* ---------- 6. Feed health ---------- */

export function feedHealth(prop, nowIso) {
  const hrs = (Date.parse(nowIso) - Date.parse(prop.lastFetched)) / 3600000;
  if (prop.fetchFailures >= 3) return { level: 'critical', text: `${prop.fetchFailures} failed fetches — feed is dead, data is ${Math.round(hrs)}h stale` };
  if (hrs > 12) return { level: 'critical', text: `No successful fetch for ${Math.round(hrs)}h` };
  if (hrs > 6) return { level: 'warning', text: `Last fetch ${Math.round(hrs)}h ago` };
  return { level: 'ok', text: `Fetched ${Math.round(hrs * 60)}m ago` };
}
