/* Reliability checks: calendar size limit, pinned DNS, cancelled/moved alerts to cleaners,
   Zapier and Connecteam, the empty-calendar hold, retries, and Postgres write order. */
import { createServer } from 'node:http';
import { writeFileSync, readFileSync, rmSync, mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import { isBlockedIp, readLimitedText, pinnedRequest, safeFetchIcal, TooLargeError } from './ssrf.js';
import { parseFeed } from '../turnover-core.js';
import { sqlLane, runLatest } from './pg-store.js';

const pexec = promisify(execFile);
let fail = 0;
const t = (n, c, x = '') => { console.log(c ? '  ok  ' : '  FAIL', n, x); if (!c) fail++; };
const sleep = ms => new Promise(r => setTimeout(r, ms));
const listen = (srv, port) => new Promise(r => srv.listen(port, '127.0.0.1', r));

console.log('\n=== 1. Blocked address ranges ===');
for (const ip of ['192.0.2.7', '198.18.0.1', '198.51.100.9', '203.0.113.5',
  '2002:7f00:0001::1', '2002:0a00:0001::1', '2001:0:4136:e378::1', '2001:db8::1', 'fec0::1']) {
  t(`blocks ${ip}`, isBlockedIp(ip));
}
t('allows a public IPv4 address', !isBlockedIp('8.8.8.8'));
t('allows 6to4 wrapping a public address', !isBlockedIp('2002:0808:0808::1'));

console.log('\n=== 2. Cancelled events in a calendar ===');
const raw = ['BEGIN:VCALENDAR',
  'BEGIN:VEVENT', 'DTSTART;VALUE=DATE:20270105', 'DTEND;VALUE=DATE:20270108', 'UID:keep', 'SUMMARY:Reserved', 'END:VEVENT',
  'BEGIN:VEVENT', 'DTSTART;VALUE=DATE:20270110', 'DTEND;VALUE=DATE:20270112', 'UID:gone', 'STATUS:CANCELLED', 'SUMMARY:Reserved', 'END:VEVENT',
  'END:VCALENDAR'].join('\r\n');
const parsed = parseFeed(raw);
t('a STATUS:CANCELLED event is not read as a booking', parsed.length === 1 && parsed[0].uid === 'keep', JSON.stringify(parsed.map(e => e.uid)));

console.log('\n=== 3. Download size limit and pinned connection ===');
const BIG = 300 * 1024;
let lastHost = '';
const files = createServer((req, res) => {
  lastHost = req.headers.host || '';
  if (req.url === '/big-length') { res.writeHead(200, { 'Content-Length': BIG }); res.end('x'.repeat(BIG)); return; }
  if (req.url === '/big-chunked') {
    res.writeHead(200, { 'Content-Type': 'text/calendar' });
    let sent = 0;
    const tick = () => { if (sent >= BIG || res.destroyed) return res.end(); sent += 16384; res.write('x'.repeat(16384)); setImmediate(tick); };
    return tick();
  }
  res.writeHead(200, { 'Content-Type': 'text/calendar' }); res.end('BEGIN:VCALENDAR\r\nEND:VCALENDAR');
});
await listen(files, 8865);
const LIMIT = 64 * 1024;
const tooBig = async p => { try { await p; return false; } catch (e) { return e instanceof TooLargeError || e.tooLarge === true; } };
t('fetch body over the limit (Content-Length) is refused',
  await tooBig(fetch('http://127.0.0.1:8865/big-length').then(r => readLimitedText(r, LIMIT))));
t('fetch body over the limit (no length, streamed) is refused',
  await tooBig(fetch('http://127.0.0.1:8865/big-chunked').then(r => readLimitedText(r, LIMIT))));
t('pinned request over the limit (Content-Length) is refused',
  await tooBig(pinnedRequest('http://127.0.0.1:8865/big-length', { addresses: [{ address: '127.0.0.1' }], maxBytes: LIMIT })));
t('pinned request over the limit (streamed) is refused',
  await tooBig(pinnedRequest('http://127.0.0.1:8865/big-chunked', { addresses: [{ address: '127.0.0.1' }], maxBytes: LIMIT })));
const small = await pinnedRequest('http://127.0.0.1:8865/ok', { addresses: [{ address: '127.0.0.1' }], maxBytes: LIMIT });
t('a small calendar still downloads', small.ok && (await small.text()).startsWith('BEGIN:VCALENDAR'));

// The hostname below does not exist in DNS. The request still arrives, at the address
// that was checked, so no second lookup happened.
const pinned = await pinnedRequest('http://cal.never-resolves.invalid:8865/ok', { addresses: [{ address: '127.0.0.1', family: 4 }] });
t('pinned request connects to the checked address, not a fresh DNS answer', pinned.ok && lastHost === 'cal.never-resolves.invalid:8865', lastHost);

// A lookup that answers public first, then private (DNS rebinding): only the first answer is used.
let lookups = 0;
const rebinding = async () => { lookups++; return lookups === 1 ? [{ address: '127.0.0.1', family: 4 }] : [{ address: '10.0.0.5', family: 4 }]; };
const viaSafe = await safeFetchIcal('http://rebind.example.test:8865/ok', { lookupFn: rebinding, allowLoopback: true });
t('safeFetchIcal looks the name up once and connects there', viaSafe.ok && lookups === 1, `lookups=${lookups}`);
let refused = false;
try { await safeFetchIcal('http://inside.example.test:8865/ok', { lookupFn: async () => [{ address: '10.0.0.5', family: 4 }] }); }
catch (e) { refused = !!e.blocked; }
t('a name that resolves to a private address is refused', refused);
t('safeFetchIcal applies the size limit on the real network path',
  await tooBig(safeFetchIcal('http://127.0.0.1:8865/big-chunked', { allowLoopback: true, maxBytes: LIMIT })));
files.close();

console.log('\n=== 4. Postgres write order ===');
const order = [];
await Promise.all([
  sqlLane('k', async () => { await sleep(40); order.push('first'); }),
  sqlLane('k', async () => { order.push('second'); }),
  sqlLane('k', async () => { await sleep(5); order.push('third'); }),
]);
t('writes for one key land in the order they were asked for', order.join(',') === 'first,second,third', order.join(','));
let doc = 1; const written = []; let runs = 0;
const save = () => runLatest('ws', async () => { runs++; const v = doc; await sleep(30); written.push(v); });
const p1 = save();
await sleep(5); doc = 2; save();
await sleep(5); doc = 3; save();
await sleep(5); doc = 4; const p4 = save();
await Promise.all([p1, p4]);
t('saves made during a write collapse into one more write', runs === 2, `runs=${runs}`);
t('the newest copy is written last', written[written.length - 1] === 4, JSON.stringify(written));
let errs = 0;
await runLatest('bad', async () => { throw new Error('db down'); }, () => errs++);
t('a failed write is reported, not thrown', errs === 1);

console.log('\n=== 5. Cancelled and moved cleanings reach cleaners, Zapier and Connecteam ===');
const DIR = mkdtempSync(join(tmpdir(), 'tb-rel-'));
const CFG = join(DIR, 'config.json'), STORE = join(DIR, 'store.json');
const HERE = new URL('.', import.meta.url).pathname;
const D = n => new Date(Date.now() + n * 864e5).toISOString().slice(0, 10);
const ev = (a, b, uid) => ['BEGIN:VEVENT', `DTSTART;VALUE=DATE:${a.replace(/-/g, '')}`,
  `DTEND;VALUE=DATE:${b.replace(/-/g, '')}`, `UID:${uid}`, 'SUMMARY:Reserved', 'END:VEVENT'].join('\r\n');
const cal = (...e) => ['BEGIN:VCALENDAR', 'VERSION:2.0', ...e, 'END:VCALENDAR'].join('\r\n');

let feed = '';
const icalSrv = createServer((q, r) => { r.writeHead(200, { 'Content-Type': 'text/calendar' }); r.end(feed); });
await listen(icalSrv, 8861);

let mailStatus = 200; const mails = [];
// Like Resend: a send with an Idempotency-Key already used is answered OK but not delivered again.
const usedKeys = new Set(), failedKeys = [];
const mailSrv = createServer((q, r) => {
  let b = ''; q.on('data', c => b += c);
  q.on('end', () => {
    const key = q.headers['idempotency-key'] || '';
    if (mailStatus !== 200) { if (key) failedKeys.push(key); r.writeHead(mailStatus); r.end('{"message":"busy"}'); return; }
    if (key && usedKeys.has(key)) { r.writeHead(200, { 'Content-Type': 'application/json' }); r.end('{"id":"em_1"}'); return; }
    if (key) usedKeys.add(key);
    mails.push({ ...JSON.parse(b), key }); r.writeHead(200, { 'Content-Type': 'application/json' }); r.end('{"id":"em_1"}');
  });
});
await listen(mailSrv, 8862);

let shiftSeq = 0; const ctPosts = [], ctDeletes = [], ctPuts = [], ctGets = [];
const ctShifts = new Map(); // what the fake Connecteam holds: id -> shift
let putStatus = 200;
const ctSrv = createServer((q, r) => {
  let b = ''; q.on('data', c => b += c);
  q.on('end', () => {
    const u = new URL(q.url, 'http://x');
    const send = (code, obj) => { r.writeHead(code, { 'Content-Type': 'application/json' }); r.end(JSON.stringify(obj)); };
    if (q.method === 'DELETE') { const id = u.pathname.split('/').pop(); ctDeletes.push(id); ctShifts.delete(id); return send(200, { data: { shiftId: id } }); }
    if (q.method === 'GET') {
      ctGets.push(q.url);
      const a = +u.searchParams.get('startTime'), z = +u.searchParams.get('endTime');
      const off = +u.searchParams.get('offset') || 0, lim = +u.searchParams.get('limit') || 10;
      const all = [...ctShifts.values()].filter(s => s.startTime >= a && s.startTime <= z);
      return send(200, { data: { shifts: all.slice(off, off + lim) }, paging: { offset: off + lim, total: all.length } });
    }
    const body = JSON.parse(b || '[]');
    if (q.method === 'PUT') {
      ctPuts.push(body);
      if (putStatus !== 200) return send(putStatus, { detail: 'shift not found' });
      const out = body.map(x => { const cur = ctShifts.get(x.shiftId); const { shiftId, ...rest } = x; const n = { ...cur, ...rest, id: shiftId }; ctShifts.set(shiftId, n); return n; });
      return send(200, { requestId: 'rq', data: { shifts: out } });
    }
    ctPosts.push(body);
    const made = body.map(s => ({ ...s, id: 'sh' + (++shiftSeq), creationTime: Math.floor(Date.now() / 1000) }));
    made.forEach(s => ctShifts.set(s.id, s));
    send(200, { requestId: 'rq', data: { shifts: made } });
  });
});
await listen(ctSrv, 8863);

let hookStatus = 200; const hooks = [];
const hookSrv = createServer((q, r) => {
  let b = ''; q.on('data', c => b += c);
  q.on('end', () => {
    if (hookStatus !== 200) { r.writeHead(hookStatus); r.end(); return; }
    hooks.push(JSON.parse(b)); r.writeHead(200); r.end('{}');
  });
});
await listen(hookSrv, 8864);

writeFileSync(CFG, JSON.stringify({
  timezone: 'America/New_York', pollMinutes: 30,
  doors: [{ id: 'p1', name: 'Harbour Loft', ical: 'http://localhost:8861/p1.ics', who: 'Rosa M.', cleaner: 'Rosa M.', minutes: 120, checkout: '11:00', checkin: '15:00' }],
  cleaners: [{ name: 'Rosa M.', email: 'rosa@example.com', channels: ['email'], token: 'tok-rosa' }],
  notifications: { enabled: true },
  zapier: { url: 'http://localhost:8864/hook', on: true, secret: 'zap-secret', events: ['cleaning.added', 'cleaning.cancelled', 'cleaning.changed'] },
  connecteam: { schedulerId: 4242, apiKey: 'ct-key', baseUrl: 'http://localhost:8863', timezone: 'America/New_York', horizonDays: 40, userIdByDoor: { p1: [111] } },
}, null, 2));

const run = async () => (await pexec('node', [HERE + 'server.js', '--once', '--config', CFG, '--store', STORE], {
  encoding: 'utf8',
  env: { ...process.env, TB_TEST_ALLOW_LOOPBACK_ICAL: '1', SQL_HOST: '', DATABASE_URL: '',
    RESEND_API_KEY: 're_test', RESEND_API_URL: 'http://localhost:8862/emails', NOTIFY_EMAIL_FROM: 'alerts@example.com' },
})).stdout;
const readStore = () => JSON.parse(readFileSync(STORE, 'utf8'));
const mailTo = s => mails.filter(m => String(m.subject || '').toLowerCase().includes(s));
const events = e => hooks.filter(h => h.event === e);

feed = cal(ev(D(2), D(5), 's1'), ev(D(8), D(10), 's2'));
await run();
t('first poll is a baseline: no alerts', mails.length === 0 && hooks.length === 0, `mails=${mails.length} hooks=${hooks.length}`);
t('first poll pushes both shifts to Connecteam', ctPosts.flat().length === 2);
const pushed = readStore().pushed || {};
t('the Connecteam shift ids are kept', Object.keys(pushed).length === 2 && Object.values(pushed).every(p => p && p.shiftId), JSON.stringify(pushed));

feed = cal(ev(D(2), D(5), 's1'), ev(D(8), D(10), 's2'), ev(D(12), D(14), 's3'));
await run();
t('a new booking emails the cleaner', mails.length === 1, `mails=${mails.length}`);
t('a new booking sends cleaning.added', events('cleaning.added').length === 1);
t('a new booking pushes one shift', ctPosts.flat().length === 3);
const s3Shift = readStore().pushed['p1:s3']?.shiftId;

feed = cal(ev(D(2), D(5), 's1'), ev(D(8), D(10), 's2'), ev(D(13), D(16), 's3'));
const before = mails.length;
await run();
const moved = mails.slice(before);
t('a moved booking emails the cleaner once', moved.length === 1, `got ${moved.length}`);
t('the moved email says it moved', moved[0] && /moved/i.test(moved[0].subject), moved[0]?.subject);
const changed = events('cleaning.changed');
t('a moved booking sends cleaning.changed with the old date', changed.length === 1 && changed[0].previous_date === D(14), JSON.stringify(changed[0] || {}).slice(0, 300));
const put = ctPuts.flat().find(x => x.shiftId === s3Shift);
t('Connecteam: the moved shift is updated in place, keeping its ID', put && readStore().pushed['p1:s3']?.shiftId === s3Shift
  && ctShifts.get(s3Shift)?.startTime === readStore().pushed['p1:s3'].startTime, JSON.stringify(put || {}).slice(0, 200));
t('Connecteam: nothing is deleted or created for a move', ctDeletes.length === 0 && ctPosts.flat().length === 3);

await run();
t('polling again sends no repeat move alert', mails.length === before + 1 && events('cleaning.changed').length === 1);
t('polling again does not update the shift again', ctPuts.length === 1);

feed = cal(ev(D(2), D(5), 's1'), ev(D(8), D(10), 's2'));
const s3New = readStore().pushed['p1:s3']?.shiftId;
await run();
const cancelled = mailTo('cancel');
t('a cancelled booking emails the cleaner', cancelled.length === 1, mails.map(m => m.subject).join(' | '));
t('a cancelled booking sends cleaning.cancelled', events('cleaning.cancelled').length === 1);
t('Connecteam: the cancelled shift is deleted', s3New && ctDeletes.includes(s3New) && !readStore().pushed['p1:s3']);
const s1Before = mails.length;
t('a cleaner never told about a booking hears nothing when it is cancelled',
  !mails.some(m => JSON.stringify(m).includes('s1')));

// Moving back and forth, and cancelling a re-booked stay, each reach the cleaner.
feed = cal(ev(D(2), D(5), 's1'), ev(D(8), D(10), 's2'), ev(D(12), D(14), 's3'));
await run(); // re-booked: a new alert
const flip = mails.length;
feed = cal(ev(D(2), D(5), 's1'), ev(D(8), D(10), 's2'), ev(D(13), D(16), 's3'));
await run();
feed = cal(ev(D(2), D(5), 's1'), ev(D(8), D(10), 's2'), ev(D(12), D(14), 's3'));
await run();
feed = cal(ev(D(2), D(5), 's1'), ev(D(8), D(10), 's2'), ev(D(13), D(16), 's3'));
await run();
t('a booking moved back and forth is told each time', mails.slice(flip).filter(m => /moved/i.test(m.subject)).length === 3,
  mails.slice(flip).map(m => m.subject).join(' | '));
feed = cal(ev(D(2), D(5), 's1'), ev(D(8), D(10), 's2'));
await run();
t('cancelling a re-booked stay is told again', mailTo('cancel').length === 2, mails.map(m => m.subject).join(' | '));
await run();
t('and only once', mailTo('cancel').length === 2);
const afterFlip = mails.length;

console.log('\n=== 6. Failed sends are retried ===');
mailStatus = 503; hookStatus = 503;
const addedBefore = events('cleaning.added').length;
feed = cal(ev(D(2), D(5), 's1'), ev(D(8), D(10), 's2'), ev(D(20), D(23), 's4'));
await run();
let q = readStore().retryQueue || [];
t('a 503 from the email provider is queued for retry', q.some(i => i.kind === 'notify' && i.job?.id === 'p1:s4'), JSON.stringify(q).slice(0, 300));
t('a 503 from Zapier is queued for retry', q.some(i => i.kind === 'hook' && i.payload?.event === 'cleaning.added'));
await run();
t('nothing is retried before its time', mails.length === afterFlip && (readStore().retryQueue || []).length === q.length);

mailStatus = 200; hookStatus = 200;
const st = readStore();
for (const i of st.retryQueue) i.nextAt = new Date(Date.now() - 1000).toISOString();
writeFileSync(STORE, JSON.stringify(st));
await run();
t('the email goes out on retry', mails.length === afterFlip + 1, `mails=${mails.length}`);
t('the retry carries the same Idempotency-Key as the failed send', failedKeys.length > 0 && mails.at(-1)?.key === failedKeys.at(-1),
  `${failedKeys.at(-1)} vs ${mails.at(-1)?.key}`);
t('the Zapier event goes out on retry', events('cleaning.added').length === addedBefore + 1);
t('the retry queue is empty after success', (readStore().retryQueue || []).length === 0);
await run();
t('a delivered retry is not sent again', mails.length === afterFlip + 1);

mailStatus = 400;
feed = cal(ev(D(2), D(5), 's1'), ev(D(8), D(10), 's2'), ev(D(20), D(23), 's4'), ev(D(25), D(27), 's5'));
await run();
t('a 400 (a real refusal) is not retried', !(readStore().retryQueue || []).some(i => i.kind === 'notify'));
mailStatus = 200;

console.log('\n=== 7. An empty calendar is not read as every booking cancelled ===');
const deletesBefore = ctDeletes.length, cancelsBefore = events('cleaning.cancelled').length, mailsBefore = mails.length;
feed = cal();
await run();
await run();
t('two empty polls in a row cancel nothing', events('cleaning.cancelled').length === cancelsBefore
  && ctDeletes.length === deletesBefore && mails.length === mailsBefore,
  `cancels=${events('cleaning.cancelled').length - cancelsBefore} deletes=${ctDeletes.length - deletesBefore} mails=${mails.length - mailsBefore}`);
const streak = readStore().doors?.p1?.emptyStreak;
t('the property counts the empty copies it is holding back', streak === 2, `emptyStreak=${streak}`);
await run();
t('a third empty poll within the hour is still held', events('cleaning.cancelled').length === cancelsBefore && ctDeletes.length === deletesBefore);
const held = readStore();
held.doors.p1.emptySince = new Date(Date.now() - 61 * 60 * 1000).toISOString();
writeFileSync(STORE, JSON.stringify(held));
await run();
t('once it has stayed empty for an hour, it is accepted', events('cleaning.cancelled').length > cancelsBefore);
t('accepting it removes the Connecteam shifts', ctDeletes.length > deletesBefore);

feed = cal(ev(D(30), D(33), 'only'));
await run();
feed = cal();
const c2 = events('cleaning.cancelled').length;
await run();
t('with one upcoming stay, an empty calendar is accepted at once', events('cleaning.cancelled').length === c2 + 1);

console.log('\n=== 8. Connecteam: a refused update falls back to remove and resend ===');
feed = cal(ev(D(15), D(18), 'm1'), ev(D(21), D(23), 'm2'));
await run();
const m1Id = readStore().pushed['p1:m1']?.shiftId;
putStatus = 404;
feed = cal(ev(D(15), D(19), 'm1'), ev(D(21), D(23), 'm2'));
const postsBeforeFallback = ctPosts.flat().length;
await run();
putStatus = 200;
const m1Now = readStore().pushed['p1:m1'];
t('the old shift is removed', ctDeletes.includes(m1Id));
t('a new shift is sent for the new date', ctPosts.flat().length === postsBeforeFallback + 1 && m1Now?.shiftId && m1Now.shiftId !== m1Id);

console.log('\n=== 9. Connecteam: shifts sent by older versions (no saved ID) ===');
const old = readStore();
const keepId = old.pushed['p1:m2'].shiftId, movedId = old.pushed['p1:m1'].shiftId;
// What an older version kept: only when each shift was sent.
old.pushed = { 'p1:m1': old.pushed['p1:m1'].at, 'p1:m2': old.pushed['p1:m2'].at, 'p1:gone': old.pushed['p1:m2'].at };
writeFileSync(STORE, JSON.stringify(old));
// A shift for a booking cancelled before the upgrade, and one someone made by hand.
const sentAt = Math.floor(Date.parse(old.pushed['p1:gone']) / 1000);
const goneShift = { id: 'shGone', title: 'Turnover — Harbour Loft', startTime: ctShifts.get(keepId).startTime + 86400 * 3, endTime: ctShifts.get(keepId).endTime + 86400 * 3, creationTime: sentAt };
ctShifts.set(goneShift.id, goneShift);
// Same title, but made by hand a day earlier: never deleted.
ctShifts.set('shSameTitle', { id: 'shSameTitle', title: 'Turnover — Harbour Loft', startTime: goneShift.startTime + 3600, endTime: goneShift.endTime + 3600, creationTime: sentAt - 86400 });
// An older version's shift whose cleaner in Connecteam differs from the mapping now.
ctShifts.set(keepId, { ...ctShifts.get(keepId), assignedUserIds: [999] });
const putsBeforeLegacy = ctPuts.flat().length;
ctShifts.set('shHand', { id: 'shHand', title: 'Deep clean — Harbour Loft', startTime: goneShift.startTime, endTime: goneShift.endTime });
const getsBefore = ctGets.length, postsBeforeLegacy = ctPosts.flat().length;
await run();
let p = readStore().pushed;
t('Connecteam is read to find the older shifts', ctGets.length === getsBefore + 1);
t('a booking still there gets its shift ID back', p['p1:m2']?.shiftId === keepId && p['p1:m1']?.shiftId === movedId, JSON.stringify(p));
t('the shift of a booking cancelled before the upgrade is removed', ctDeletes.includes('shGone') && !p['p1:gone']);
t('a shift made by hand is left alone', ctShifts.has('shHand') && !ctDeletes.includes('shHand'));
t('a same-titled shift with no sign Turn Board sent it is left alone', ctShifts.has('shSameTitle') && !ctDeletes.includes('shSameTitle'));
t('and it is listed for removal by hand', /no booking matches/.test(readStore().connecteamLast?.problem || ''), readStore().connecteamLast?.problem);
t('a matched shift with a different cleaner in Connecteam is updated',
  ctPuts.flat().slice(putsBeforeLegacy).some(x => x.shiftId === keepId && x.assignedUserIds?.[0] === 111) && ctShifts.get(keepId).assignedUserIds[0] === 111);
t('no shift is sent twice', ctPosts.flat().length === postsBeforeLegacy);
await run();
t('once matched, Connecteam is not read again', ctGets.length === getsBefore + 1);
feed = cal(ev(D(21), D(23), 'm2'));
await run();
t('a matched older shift is removed when its booking is cancelled', ctDeletes.includes(movedId) && !readStore().pushed['p1:m1']);

// More leftover shifts than bookings to explain them: nothing is deleted, it's listed instead.
const o2 = readStore();
o2.pushed = { 'p1:m2': o2.pushed['p1:m2'].at, 'p1:x': o2.pushed['p1:m2'].at };
writeFileSync(STORE, JSON.stringify(o2));
const extraA = { id: 'shA', title: 'Turnover — Harbour Loft', startTime: goneShift.startTime + 86400, endTime: goneShift.endTime + 86400 };
const extraB = { id: 'shB', title: '⚡ Turnover — Harbour Loft', startTime: goneShift.startTime + 2 * 86400, endTime: goneShift.endTime + 2 * 86400 };
ctShifts.set(extraA.id, extraA); ctShifts.set(extraB.id, extraB);
await run();
const last = readStore().connecteamLast || {};
t('unclear leftovers are not deleted', ctShifts.has('shA') && ctShifts.has('shB'));
t('unclear leftovers are reported for removal by hand', /by hand|no booking matches/i.test(last.problem || ''), last.problem);

for (const s of [icalSrv, mailSrv, ctSrv, hookSrv]) s.close();
rmSync(DIR, { recursive: true, force: true });
console.log(`\n${fail === 0 ? 'ALL RELIABILITY CHECKS PASSED' : fail + ' CHECK(S) FAILED'}\n`);
process.exit(fail ? 1 : 0);
