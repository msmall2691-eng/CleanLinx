/* One property listed on Airbnb and Vrbo.
   Each site copies the other's bookings in as blocked dates, so on its own
   the Airbnb link shows a Vrbo guest as "Airbnb (Not available)": no clean
   for that guest, and no same-day flag before them. With both links, the
   mirrors are matched up and only real owner blocks stay blocked. */
import { createServer } from 'node:http';
import { spawn } from 'node:child_process';
import { mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { mergeFeeds, eventsToIcs, parseFeed, deriveJobs, sourceOf, findOverlaps } from '../turnover-core.js';

let fail = 0;
const t = (n, c, x = '') => { console.log(c ? '  ok  ' : '  FAIL', n, x); if (!c) fail++; };
const ev = (a, b, uid, summary) => `BEGIN:VEVENT\r\nDTSTART;VALUE=DATE:${a}\r\nDTEND;VALUE=DATE:${b}\r\nUID:${uid}\r\nSUMMARY:${summary}\r\nEND:VEVENT`;
const cal = (...e) => ['BEGIN:VCALENDAR', 'VERSION:2.0', ...e, 'END:VCALENDAR'].join('\r\n');

console.log('\n=== which site a link is ===');
t('Airbnb', sourceOf('https://www.airbnb.com/calendar/ical/123.ics?s=abc') === 'Airbnb');
t('Vrbo', sourceOf('https://www.vrbo.com/icalendar/abc.ics') === 'Vrbo');
t('HomeAway is Vrbo', sourceOf('http://admin.homeaway.com/icalendar/x.ics') === 'Vrbo');
t('Booking.com', sourceOf('https://admin.booking.com/hotel/hoteladmin/ical.html?t=1') === 'Booking.com');
t('anything else', sourceOf('https://example.com/cal.ics') === 'Calendar');

console.log('\n=== merging two sites ===');
// Airbnb: own guest Dec 1–4, Vrbo guest mirrored as a block Dec 4–7, owner block Dec 10–12.
const airbnb = cal(
  ev('20261201', '20261204', 'a1@airbnb.com', 'Reserved'),
  ev('20261204', '20261207', 'blk-v1@airbnb.com', 'Airbnb (Not available)'),
  ev('20261210', '20261212', 'blk-own@airbnb.com', 'Airbnb (Not available)'));
// Vrbo: own guest Dec 4–7, the Airbnb guest mirrored as "Blocked" (a day off, as sync can shift),
// and a second copy of the Vrbo guest under another UID with the same dates.
const vrbo = cal(
  ev('20261204', '20261207', 'v1-vrbo', 'Reserved - Pat'),
  ev('20261201', '20261205', 'mirror-a1', 'Blocked'),
  ev('20261204', '20261207', 'v1-copy', 'Reserved'));
const before = parseFeed(airbnb);
t('Airbnb alone sees 1 guest and 2 blocks', before.filter(e => !e.isBlock).length === 1 && before.filter(e => e.isBlock).length === 2);
const aloneJobs = deriveJobs({ id: 'p', name: 'Keystone' }, before);
t('Airbnb alone: no clean for the Vrbo guest, no same-day flag', aloneJobs.length === 1 && aloneJobs[0].kind === 'open');

const merged = mergeFeeds([{ source: 'Airbnb', text: airbnb }, { source: 'Vrbo', text: vrbo }]);
const guests = merged.filter(e => !e.isBlock), blocks = merged.filter(e => e.isBlock);
t('2 guest stays after merging', guests.length === 2, JSON.stringify(guests.map(g => g.uid)));
t('each stay keeps its site', guests.map(g => g.source).join(',') === 'Airbnb,Vrbo');
t('only the real owner block is left', blocks.length === 1 && blocks[0].firstNight === '2026-12-10', JSON.stringify(blocks));

const jobs = deriveJobs({ id: 'p', name: 'Keystone' }, parseFeed(eventsToIcs(merged)));
t('a clean for each guest', jobs.length === 2, JSON.stringify(jobs.map(j => j.date)));
t('Airbnb out, Vrbo in on Dec 4 is a same-day turn', jobs[0].date === '2026-12-04' && jobs[0].kind === 'sameday' && jobs[0].source === 'Airbnb');
t('the Vrbo guest gets their own checkout clean', jobs[1].date === '2026-12-07' && jobs[1].source === 'Vrbo');
t('merging is stable when written out and read back', parseFeed(eventsToIcs(merged)).length === merged.length);

const own = mergeFeeds([{ source: 'Airbnb', text: cal(ev('20261220', '20261222', 'o1', 'Blocked')) },
  { source: 'Vrbo', text: cal(ev('20261220', '20261222', 'o2', 'Blocked')) }]);
t('an owner block on both sites is one block', own.length === 1);

console.log('\n=== double bookings ===');
const dbl = parseFeed(cal(ev('20261201', '20261204', 'a1', 'Reserved'), ev('20261203', '20261206', 'v1', 'Reserved'),
  ev('20261206', '20261208', 'v2', 'Reserved'), ev('20261207', '20261209', 'b1', 'Airbnb (Not available)')));
const ov = findOverlaps(dbl);
t('two stays on the same nights are a double booking', ov.length === 1 && ov[0].a.firstNight === '2026-12-01' && ov[0].b.firstNight === '2026-12-03', JSON.stringify(ov));
t('a checkout and check-in on the same day is not', !ov.some(o => o.b.firstNight === '2026-12-06'));
t('a blocked date is not a booking', !ov.some(o => o.b.firstNight === '2026-12-07'));
t('stays that already ended are skipped', findOverlaps(dbl, { today: '2026-12-05' }).length === 0);
const xs = findOverlaps(mergeFeeds([{ source: 'Airbnb', text: cal(ev('20261210', '20261213', 'a9@airbnb.com', 'Reserved')) },
  { source: 'Vrbo', text: cal(ev('20261211', '20261214', 'v9', 'Reserved - Kim')) }]));
const sameDates = mergeFeeds([{ source: 'Airbnb', text: cal(ev('20261225', '20261228', 'a7@airbnb.com', 'Reserved')) },
  { source: 'Vrbo', text: cal(ev('20261225', '20261228', 'v7-vrbo', 'Reserved - Lee')) }]);
t('two sites with a booking on the exact same dates: still one clean', sameDates.filter(e => !e.isBlock).length === 1);
const sd = findOverlaps(parseFeed(eventsToIcs(sameDates)));
t('but flagged as a possible double booking', sd.length === 1 && sd[0].same === true && sd[0].a.source === 'Airbnb' && sd[0].b.source === 'Vrbo', JSON.stringify(sd));
t('and the host can mark it as one guest', findOverlaps(parseFeed(eventsToIcs(sameDates)), { ok: { [sd[0]?.key]: true } }).length === 0);
const echo = mergeFeeds([{ source: 'Airbnb', text: cal(ev('20261225', '20261228', 'a8@airbnb.com', 'Reserved')) },
  { source: 'Vrbo', text: cal(ev('20261225', '20261228', 'a8@airbnb.com', 'Reserved')) }]);
t('the same booking ID on both sites is one guest, not flagged', findOverlaps(parseFeed(eventsToIcs(echo))).length === 0);
t('a copy inside one export is not flagged', findOverlaps(merged).length === 0);
t('an Airbnb and a Vrbo guest on the same nights are named by site', xs.length === 1 && xs[0].a.source === 'Airbnb' && xs[0].b.source === 'Vrbo', JSON.stringify(xs));

console.log('\n=== server: a property with two links ===');
const HERE = new URL('.', import.meta.url).pathname;
const DATA = mkdtempSync(join(tmpdir(), 'tb-multifeed-'));
const PW = 'multifeed-pw-512', PORT = 8798, B = `http://localhost:${PORT}`;
const pad = n => String(n).padStart(2, '0');
const ymd = x => x.getFullYear() + pad(x.getMonth() + 1) + pad(x.getDate());
const d = n => ymd(new Date(Date.now() + n * 864e5));
let vrboUp = true, airbnbUp = true, vrboExtra = false, airbnbDouble = false;
const feeds = createServer((q, r) => {
  if (q.url.startsWith('/vrbo') && !vrboUp) { r.writeHead(503); return r.end(); }
  if (q.url.startsWith('/airbnb') && !airbnbUp) { r.writeHead(503); return r.end(); }
  r.writeHead(200, { 'Content-Type': 'text/calendar' });
  r.end(q.url.startsWith('/vrbo')
    ? cal(ev(d(3), d(6), 'v-live', 'Reserved - Sam'), ev(d(1), d(3), 'm-live', 'Blocked'), ...(vrboExtra ? [ev(d(9), d(12), 'v-new', 'Reserved - Lee')] : []))
    : cal(ev(d(1), d(3), 'a-live@airbnb.com', 'Reserved'), ev(d(3), d(6), 'mb-live', 'Airbnb (Not available)'), ...(airbnbDouble ? [ev(d(10), d(13), 'a-dbl@airbnb.com', 'Reserved')] : [])));
}).listen(8898);
const srv = spawn('node', [HERE + 'server.js'], {
  stdio: 'ignore',
  env: { ...process.env, PORT: String(PORT), DATA_DIR: DATA, ADMIN_PASSWORD: PW, SESSION_SECRET: 'multifeed-secret',
    TB_TEST_ALLOW_LOOPBACK_ICAL: '1', SQL_HOST: '', TZ: 'America/New_York' },
});
for (let i = 0; i < 60; i++) { try { if ((await fetch(B + '/api/state')).ok) break; } catch {} await new Promise(r => setTimeout(r, 200)); }
const post = (p, body, h = {}) => fetch(B + p, { method: 'POST', headers: { 'Content-Type': 'application/json', ...h }, body: JSON.stringify(body || {}) });
try {
  const lr = await post('/api/login', { password: PW });
  const H = { Cookie: (lr.headers.get('set-cookie') || '').split(';')[0] };
  const bad = await post('/api/setup/property', { name: 'Keystone', ical: 'http://localhost:8898/airbnb.ics',
    icalExtraAdd: ['http://localhost:1/nothing.ics'] }, H);
  t('a broken second link is refused, naming the site', bad.status === 400 && /link didn't work/.test((await bad.json()).error));
  const add = await (await post('/api/setup/property', { name: 'Keystone', ical: 'http://localhost:8898/airbnb.ics',
    icalExtraAdd: ['http://localhost:8898/vrbo.ics'] }, H)).json();
  t('property saved with two links', add.ok && add.property.links.length === 2, JSON.stringify(add.property?.links));
  t('the saved links are not sent back', !add.property.ical && !add.property.icalExtra);
  const st = await (await fetch(B + '/api/state', { headers: H })).json();
  const door = st.doors.find(x => x.name === 'Keystone');
  const jobs = st.jobs.filter(j => j.doorId === door.id);
  t('state hides link addresses', !door.ical && !door.icalExtra && door.links.length === 2);
  t('no double booking reported', Array.isArray(door.overlaps) && door.overlaps.length === 0);
  t('both guests get a clean', jobs.length === 2, JSON.stringify(jobs.map(j => [j.date, j.kind, j.source])));
  t('the first checkout is a same-day turn', jobs[0]?.kind === 'sameday');
  t('the second-site guest gets a clean after their stay', jobs[1]?.kind === 'open');

  vrboUp = false;
  await post('/api/poll', {}, H);
  const st2 = await (await fetch(B + '/api/state', { headers: H })).json();
  const door2 = st2.doors.find(x => x.name === 'Keystone');
  t('a Vrbo outage keeps the last good copy', st2.jobs.filter(j => j.doorId === door2.id).length === 2);
  t('and is reported on that link only', door2.failures === 0 && door2.links[1].failures >= 1, JSON.stringify(door2.links));

  vrboUp = true; airbnbUp = false; vrboExtra = true;
  await post('/api/poll', {}, H);
  const st3 = await (await fetch(B + '/api/state', { headers: H })).json();
  const door3 = st3.doors.find(x => x.name === 'Keystone');
  const jobs3 = st3.jobs.filter(j => j.doorId === door3.id);
  t('an Airbnb outage still lets a new Vrbo booking through', jobs3.length === 3, JSON.stringify(jobs3.map(j => j.date)));
  t('and keeps the last good Airbnb guest', jobs3.some(j => j.kind === 'sameday'));
  t('the outage is reported on the main link', door3.links[0].failures >= 1 && door3.links[1].failures === 0, JSON.stringify(door3.links));
  airbnbUp = true; airbnbDouble = true;
  await post('/api/poll', {}, H);
  const st4 = await (await fetch(B + '/api/state', { headers: H })).json();
  const door4 = st4.doors.find(x => x.name === 'Keystone');
  t('a booking on nights the other link already booked is reported', door4.overlaps.length === 1
    && door4.overlaps[0].a.firstNight === `${d(9).slice(0, 4)}-${d(9).slice(4, 6)}-${d(9).slice(6)}`, JSON.stringify(door4.overlaps));
  const okr = await (await post('/api/setup/property/overlap', { id: door4.id, key: door4.overlaps[0]?.key }, H)).json();
  t('the host can hide a double booking they sorted out', okr.ok && okr.overlaps.length === 0, JSON.stringify(okr));
  const st5 = await (await fetch(B + '/api/state', { headers: H })).json();
  t('and it stays hidden', st5.doors.find(x => x.name === 'Keystone').overlaps.length === 0);
  const badKey = await post('/api/setup/property/overlap', { id: door4.id, key: 'nope' }, H);
  t('a malformed answer is refused', badKey.status === 400);
  airbnbDouble = false;

  const rm = await (await post('/api/setup/property', { id: door.id, name: 'Keystone', ical: '', icalExtraRemove: [0] }, H)).json();
  t('removing the Vrbo link leaves one link', rm.ok && rm.property.links.length === 1);
} finally {
  srv.kill(); feeds.close();
}
console.log(fail ? `\n${fail} CHECK(S) FAILED` : '\nALL MULTI-SITE CHECKS PASSED');
process.exit(fail ? 1 : 0);
