/* End-to-end: real server.js process, fake Airbnb, fake Connecteam. */
import { createServer } from 'node:http';
import { writeFileSync, readFileSync, rmSync, existsSync } from 'node:fs';
import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
const pexec = promisify(execFile);
import { zonedToEpochSeconds, jobToShift, validateShift } from './connecteam.js';

let fail = 0;
const t = (n, c, x = '') => { console.log(c ? '  ok  ' : '  FAIL', n, x); if (!c) fail++ };
const HERE = new URL('.', import.meta.url).pathname;
const CFG = HERE + 'e2e-config.json', STORE = HERE + 'e2e-store.json';
for (const f of [CFG, STORE]) if (existsSync(f)) rmSync(f);

/* ---- fake Airbnb ---- */
const ev = (a, b, uid) => ['BEGIN:VEVENT', `DTSTART;VALUE=DATE:${a.replace(/-/g,'')}`,
  `DTEND;VALUE=DATE:${b.replace(/-/g,'')}`, `UID:${uid}`, 'SUMMARY:Reserved', 'END:VEVENT'].join('\r\n');
const cal = (...e) => ['BEGIN:VCALENDAR','VERSION:2.0','PRODID:-//Airbnb//EN','CALSCALE:GREGORIAN',...e,'END:VCALENDAR'].join('\r\n');
const D = n => new Date(Date.now() + n * 864e5).toISOString().slice(0, 10);

let feedA = cal(ev(D(2), D(7), 'a-1'), ev(D(7), D(11), 'a-2'));   // a-2 starts the day a-1 ends => same-day
let feedB = cal(ev(D(3), D(7), 'b-1'));
let icalHits = 0;
const ical = createServer((req, res) => {
  icalHits++;
  res.writeHead(200, { 'Content-Type': 'text/calendar' });
  res.end(req.url.includes('doorA') ? feedA : feedB);
}).listen(8899);

/* ---- fake Connecteam ---- */
const captured = [];
const ct = createServer((req, res) => {
  let body = ''; req.on('data', c => body += c);
  req.on('end', () => {
    captured.push({ url: req.url, key: req.headers['x-api-key'],
      ctype: req.headers['content-type'], body: JSON.parse(body || '[]') });
    res.writeHead(200, { 'Content-Type': 'application/json' });
    res.end(JSON.stringify({ requestId: 'req_test', data: { created: JSON.parse(body || '[]').length } }));
  });
}).listen(8898);

writeFileSync(CFG, JSON.stringify({
  timezone: 'America/New_York', pollMinutes: 30,
  doors: [
    { id: 'doorA', name: 'Seaside Flat A', ical: 'http://localhost:8899/doorA.ics', who: 'Dana R.', cleaner: 'Rosa M.', minutes: 120, checkout: '11:00', checkin: '15:00' },
    { id: 'doorB', name: 'Pier House',     ical: 'http://localhost:8899/doorB.ics', who: 'Marcus T.', cleaner: 'Rosa M.', minutes: 150, checkout: '10:00', checkin: '16:00' },
    { id: 'doorC', name: 'Dead Feed',      ical: 'http://localhost:8897/nope.ics',  who: 'x', cleaner: 'Jen K.', minutes: 90 },
  ],
  connecteam: { schedulerId: 4242, apiKey: 'test-key-123', baseUrl: 'http://localhost:8898',
    timezone: 'America/New_York', horizonDays: 30, userIdByDoor: { doorA: [111], doorB: [111] } },
}, null, 2));

// must be async: a sync spawn would block this process's event loop and the
// mock servers above (same process) could never answer the child's fetches
const run = async () => (await pexec('node',
  [HERE + 'server.js', '--once', '--config', CFG, '--store', STORE],
  { encoding: 'utf8', env: { ...process.env, TB_TEST_ALLOW_LOOPBACK_ICAL: '1', SQL_HOST: '' } })).stdout;
const readStore = () => JSON.parse(readFileSync(STORE, 'utf8'));

console.log('\n=== 1. first poll establishes a baseline (must NOT report everything as new) ===');
let out = await run();
let s = readStore();
console.log(out.trim().split('\n').map(l => '    ' + l).join('\n'));
t('polled both live doors', s.doors.doorA.seenUids.length === 2 && s.doors.doorB.seenUids.length === 1);
t('no phantom changes on first poll', s.changes.length === 0, `(got ${s.changes.length})`);
t('dead feed counted as a failure', s.doors.doorC.failures === 1);

console.log('\n=== 2. a booking is added and another cancelled ===');
feedA = cal(ev(D(2), D(7), 'a-1'), ev(D(7), D(11), 'a-2'), ev(D(14), D(18), 'a-3'));  // +a-3
feedB = cal();                                                                        // -b-1
out = await run(); s = readStore();
const added = s.changes.filter(c => c.type === 'added'), gone = s.changes.filter(c => c.type === 'removed');
t('new booking detected', added.length === 1 && added[0].uid === 'a-3', JSON.stringify(added.map(c=>c.uid)));
t('cancellation detected', gone.length === 1 && gone[0].uid === 'b-1', JSON.stringify(gone.map(c=>c.uid)));
t('dead feed failures accumulate', s.doors.doorC.failures === 2);
t('a dead feed keeps its last good data', s.doors.doorB.ics !== undefined);

console.log('\n=== 3. Connecteam payload ===');
t('a request was actually sent', captured.length > 0);
const last = captured[captured.length - 1];
t('X-API-KEY header sent', last.key === 'test-key-123');
t('posts to the scheduler path', last.url.startsWith('/scheduler/v1/schedulers/4242/shifts'), last.url);
t('notifyUsers query present', last.url.includes('notifyUsers='));
t('body is an array', Array.isArray(last.body));
const sh = last.body[0];
console.log('    sample shift:', JSON.stringify(sh, null, 2).split('\n').join('\n    '));
t('startTime is epoch SECONDS not ms', sh.startTime < 1e12 && sh.startTime > 1e9);
t('end after start', sh.endTime > sh.startTime);
t('shift under 24h', sh.endTime - sh.startTime <= 86400);
t('has a title', typeof sh.title === 'string' && sh.title.length > 0);
t('published shift carries an assignee', !sh.isPublished || sh.assignedUserIds.length > 0);
t('every shift validates', last.body.every(x => validateShift(x).length === 0));
// look across every call: the same-day shift went out in the first batch,
// the last batch holds only the newly-added booking
const allSent = captured.flatMap(c => c.body);
const sd = allSent.find(x => x.title.includes('⚡'));
t('same-day turn flagged with a note', !!sd && sd.notes?.some(n => n.html.includes('SAME-DAY')),
  sd ? '' : `(titles: ${allSent.map(x=>x.title).join(' | ')})`);
t('every shift ever sent validates', allSent.every(x => validateShift(x).length === 0));

console.log('\n=== 4. no double-pushing ===');
const before = captured.length;
await run();
const newShifts = captured.slice(before).flatMap(c => c.body);
t('already-pushed turnovers are not resent', newShifts.length === 0, `(resent ${newShifts.length})`);

console.log('\n=== 5. timezone / DST correctness ===');
const winter = zonedToEpochSeconds('2026-01-15', '11:00', 'America/New_York'); // EST, UTC-5
const summer = zonedToEpochSeconds('2026-07-15', '11:00', 'America/New_York'); // EDT, UTC-4
t('EST 11:00 -> 16:00 UTC', new Date(winter * 1000).toISOString().slice(11, 16) === '16:00', new Date(winter*1000).toISOString());
t('EDT 11:00 -> 15:00 UTC', new Date(summer * 1000).toISOString().slice(11, 16) === '15:00', new Date(summer*1000).toISOString());
const la = zonedToEpochSeconds('2026-07-15', '11:00', 'America/Los_Angeles');
t('PDT 11:00 -> 18:00 UTC', new Date(la * 1000).toISOString().slice(11, 16) === '18:00', new Date(la*1000).toISOString());

console.log('\n=== 6. linen note reaches the shift ===');
const j = { id:'x', doorId:'doorA', door:'Seaside Flat A', date:'2026-12-01', kind:'flex', from:'11:00', to:'20:00',
  minutes:120, next:null, linen:{ status:'offsite', where:'Soapbox Laundromat on 4th', note:'ticket #2291' } };
const shift = jobToShift(j, { timezone:'America/New_York', userIdByDoor:{ doorA:[111] } });
t('pickup instruction present', shift.notes.some(n => n.html.includes('PICK UP LINEN') && n.html.includes('Soapbox')));
t('ticket note carried through', shift.notes.some(n => n.html.includes('2291')));

ical.close(); ct.close();
console.log(`\n${fail === 0 ? 'ALL E2E CHECKS PASSED' : fail + ' CHECK(S) FAILED'}  (${icalHits} iCal fetches, ${captured.length} Connecteam calls)\n`);
process.exit(fail ? 1 : 0);
