/* A sample calendar, so anyone can watch the board work before they own a
   real Airbnb link.

   Two things make this honest rather than a mock-up:

   1. It is a real iCal document, written the way Airbnb writes one — exclusive
      DTEND, `SUMMARY:Reserved`, no guest name (Airbnb stripped those in 2019),
      blocks as `Airbnb (Not available)`. It goes through the same parser and
      the same turnover derivation as a live feed, so what you see on the board
      is what the real code decided, not a picture of it.

   2. Every date is counted from today, so the sample never rots. A fixed feed
      would be a page of history a week after it was written, and the board
      would look empty — the exact impression we are trying to avoid.

   The three units are chosen to show the cases that matter, including the two
   the board exists to tell apart: a same-day turn, which is a rush, and a
   checkout into the owner's own block, which looks identical on a calendar and
   is not a rush at all. */

import { addDays } from '../turnover-core.js';

const todayUTC = () => new Date().toISOString().slice(0, 10);
const compact = (d) => d.replace(/-/g, '');

/* Airbnb's own export has no guest name and no times — just the dates and the
   word "Reserved". Anything that imitates it has to be this sparse or it is
   testing a feed nobody actually serves. */
function vevent({ uid, start, end, summary, desc }) {
  return [
    'BEGIN:VEVENT',
    `DTSTART;VALUE=DATE:${compact(start)}`,
    `DTEND;VALUE=DATE:${compact(end)}`,
    `UID:${uid}`,
    `SUMMARY:${summary}`,
    desc ? `DESCRIPTION:${desc}` : null,
    'END:VEVENT',
  ].filter(Boolean).join('\r\n');
}

/* `nights` is how many nights the guest stays. DTEND is the morning they leave,
   which is first night + nights — exclusive, the way the spec means it. Getting
   this wrong by one is the classic iCal bug and would schedule every clean a
   day early, with the guest still in the bed. */
const stay = (uid, startOffset, nights, base) => vevent({
  uid: `${uid}@airbnb.com`,
  start: addDays(base, startOffset),
  end: addDays(base, startOffset + nights),
  summary: 'Reserved',
  desc: 'Reservation URL: https://www.airbnb.com/hosting/reservations/details/SAMPLE',
});

const block = (uid, startOffset, days, base) => vevent({
  uid: `${uid}@airbnb.com`,
  start: addDays(base, startOffset),
  end: addDays(base, startOffset + days),
  summary: 'Airbnb (Not available)',
});

/* Each unit is a case worth seeing on the board. Offsets are days from today,
   so "out on day 2, next guest in on day 2" is a same-day turn whenever you
   happen to look. */
export const SAMPLE_UNITS = {
  harbour: {
    name: 'Harbour Studio',
    who: 'Dana R.',
    cleaner: 'Rosa M.',
    minutes: 120,
    checkout: '11:00',
    checkin: '15:00',
    /* A busy city studio on short stays — where same-day turns come from. Two of
       them this month: out at 11:00, next guest at 15:00, four hours. */
    events: (b) => [
      stay('hs-1', -3, 5, b),     // out day 2
      stay('hs-2', 2, 4, b),      // in day 2   -> same-day turn
      stay('hs-3', 6, 2, b),      // out day 8
      stay('hs-4', 8, 3, b),      // in day 8   -> same-day turn
      stay('hs-5', 13, 4, b),
      stay('hs-6', 19, 5, b),
    ],
  },
  cedar: {
    name: 'Cedar House',
    who: 'Marcus L.',
    cleaner: 'Rosa M.',
    minutes: 180,
    checkout: '10:00',
    checkin: '16:00',
    /* Bigger house, and the owner takes it back now and then. The checkout on
       day 4 runs straight into their own block: on a calendar that looks exactly
       like a same-day turn, and it is the opposite — nobody is arriving, so the
       clean can wait. A board that cannot tell the two apart cries wolf every
       time an owner books their own place.

       Same cleaner as Harbour Studio, so day 2 gives her two properties at once. */
    events: (b) => [
      stay('ch-1', 0, 2, b),      // out day 2, same day Harbour rushes
      stay('ch-2', 3, 1, b),      // out day 4
      block('ch-blk', 4, 3, b),   // owner's own block from day 4 -> no rush
      stay('ch-3', 7, 2, b),
      stay('ch-4', 11, 3, b),
      stay('ch-5', 16, 4, b),
    ],
  },
  lakeview: {
    name: 'Lakeview Loft',
    who: 'Priya N.',
    cleaner: 'Ade K.',
    minutes: 150,
    checkout: '11:00',
    checkin: '15:00',
    /* A second cleaner, so the board has more than one person's day to weigh. */
    events: (b) => [
      stay('ll-0', -3, 3, b),     // out today: the sample's one finished clean
      stay('ll-1', 1, 2, b),
      stay('ll-2', 4, 3, b),
      stay('ll-3', 8, 2, b),      // out day 10
      stay('ll-4', 10, 4, b),     // in day 10  -> same-day turn
      stay('ll-5', 16, 3, b),
    ],
  },
};

export const SAMPLE_PREFIX = 'sample:';
export const isSampleFeed = (s) => String(s || '').startsWith(SAMPLE_PREFIX);
export const sampleKey = (s) => String(s || '').slice(SAMPLE_PREFIX.length);

/* Build the document. `base` exists so the tests can pin a date; in the running
   server it is always today, which is what keeps the sample current. */
export function sampleFeed(key, base = todayUTC()) {
  const unit = SAMPLE_UNITS[key];
  if (!unit) return null;
  return [
    'BEGIN:VCALENDAR',
    'VERSION:2.0',
    'PRODID:-//Turn Board//Sample Calendar//EN',
    'CALSCALE:GREGORIAN',
    `X-WR-CALNAME:${unit.name}`,
    ...unit.events(base),
    'END:VCALENDAR',
    '',
  ].join('\r\n');
}
