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
      isBlock: BLOCK_RE.test(summary),
      nights: dayDiff(ymd(s), ymd(e)),
    });
  }
  events.sort((a, b) => a.firstNight.localeCompare(b.firstNight));
  return events;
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
    const nextGuest = guests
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
      blockedAfter,
      minutes: property.cleanMinutes,
      windowStart: property.checkoutTime,
      windowEnd: kind === 'sameday' ? property.checkinTime : '20:00',
      guestNights: ev.nights,
      uid: ev.uid,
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
