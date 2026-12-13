#!/usr/bin/env node
/* Point this at a REAL Airbnb/Vrbo iCal URL. Runs server-side, so no CORS.
   usage: node fetch-feed.mjs <url-or-file> [cleanMinutes] [checkout] [checkin] */
import { readFileSync } from 'node:fs';
import { parseFeed, deriveJobs, fmtDur, weekdayShort } from './turnover-core.js';

const [src, mins = '120', co = '11:00', ci = '15:00'] = process.argv.slice(2);
if (!src) { console.error('usage: node fetch-feed.mjs <ical-url|file.ics> [cleanMinutes] [checkout] [checkin]'); process.exit(2); }

let text;
if (/^https?:/.test(src)) {
  const r = await fetch(src, { headers: { 'User-Agent': 'turnkit-spike/0.1 (calendar sync prototype)' } });
  if (!r.ok) { console.error(`HTTP ${r.status} ${r.statusText}`); process.exit(1); }
  text = await r.text();
} else {
  text = readFileSync(src, 'utf8');
}

const events = parseFeed(text);
if (!events.length) { console.error('No usable VEVENTs. Is this really an .ics file?'); process.exit(1); }

const prop = { id: 'x', name: 'Door', hostName: 'you', platform: 'feed',
  cleanerId: 'me', cleanMinutes: +mins, checkoutTime: co, checkinTime: ci };
const jobs = deriveJobs(prop, events);
const today = new Date().toISOString().slice(0, 10);

console.log(`\nfeed: ${src}`);
console.log(`${events.length} events — ${events.filter(e => !e.isBlock).length} stays, ${events.filter(e => e.isBlock).length} blocks\n`);
console.log('CLEAN DATE   DOW  TYPE       WINDOW       MINS   NEXT ARRIVAL');
console.log('-'.repeat(64));
for (const j of jobs) {
  if (j.date < today) continue;
  console.log(
    j.date.padEnd(13) + weekdayShort(j.date).padEnd(5) +
    (j.kind === 'sameday' ? 'SAME-DAY' : j.kind).padEnd(11) +
    `${j.windowStart}-${j.windowEnd}`.padEnd(13) +
    fmtDur(j.minutes).padEnd(7) +
    (j.nextArrival ? `${j.nextArrival}${j.slackDays ? ` (+${j.slackDays}d)` : ''}` : '—') +
    (j.blockedAfter ? '  [owner block]' : '')
  );
}
const sd = jobs.filter(j => j.date >= today && j.kind === 'sameday').length;
console.log('-'.repeat(64));
console.log(`${jobs.filter(j => j.date >= today).length} upcoming cleans, ${sd} same-day turns\n`);
