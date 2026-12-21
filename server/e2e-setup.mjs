/* End-to-end checks for the three first-setup fixes:
   1. a newly assigned cleaner gets one message with the cleanings already booked,
   2. a typed cleaner name that doesn't match a saved cleaner is caught (and a
      first name finds the one saved cleaner it starts),
   3. "today" follows the workspace time zone, not UTC. */
import { createServer } from 'node:http';
import { spawn } from 'node:child_process';
import { mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { formatScheduleEmail, formatScheduleSms } from './notify.js';

let fail = 0;
const t = (n, c, x = '') => { console.log(c ? '  ok  ' : '  FAIL', n, x); if (!c) fail++; };

console.log('\n=== 1. Schedule message formatting ===');
const jobs = [
  { id: 'a:1', door: 'Harbour Studio', date: '2026-12-20', kind: 'sameday', from: '11:00', to: '15:00', minutes: 120 },
  { id: 'a:2', door: 'Harbour Studio', date: '2026-12-23', kind: 'standard', from: '11:00', to: '15:00', minutes: 120 },
];
const em = formatScheduleEmail(jobs, { cleanerName: 'Rosa M.', cleanerUrl: 'https://t.example.com/c/tok', workspaceName: 'Coastal Stays' });
t('email subject counts the cleanings', /2 cleanings/.test(em.subject), em.subject);
t('email lists each cleaning and the link', em.text.includes('Harbour Studio') && em.text.includes('https://t.example.com/c/tok'));
t('email says new bookings come one by one', /each new booking/.test(em.text));
const sms = formatScheduleSms(jobs, { cleanerUrl: 'https://t.example.com/c/tok', workspaceName: 'Coastal Stays' });
t('sms gives the count and the link', /2 cleanings/.test(sms) && sms.includes('https://t.example.com/c/tok'));

console.log('\n=== 2. Server: names, schedule message, time zone ===');
const HERE = new URL('.', import.meta.url).pathname;
const DATA = mkdtempSync(join(tmpdir(), 'tb-setup-'));
const PW = 'setup-pw-417';
const PORT = 8796;
const B = `http://localhost:${PORT}`;
const pad = n => String(n).padStart(2, '0');
const T = Date.now();
const d = n => { const x = new Date(T + n * 864e5); return x.getUTCFullYear() + pad(x.getUTCMonth() + 1) + pad(x.getUTCDate()); };
const ev = (a, b, u) => `BEGIN:VEVENT\r\nDTSTART;VALUE=DATE:${a}\r\nDTEND;VALUE=DATE:${b}\r\nUID:${u}\r\nSUMMARY:Reserved\r\nEND:VEVENT`;
const cal = (...e) => ['BEGIN:VCALENDAR', 'VERSION:2.0', ...e, 'END:VCALENDAR'].join('\r\n');
let feed = cal(ev(d(1), d(3), 's-1'), ev(d(3), d(6), 's-2'), ev(d(8), d(10), 's-3'));
const feeds = createServer((q, r) => { r.writeHead(200, { 'Content-Type': 'text/calendar' }); r.end(feed); }).listen(8896);
// Stand-ins for Resend and Twilio: a server with no provider only previews, and a
// preview isn't counted as sent.
const providers = createServer((q, r) => { q.resume(); q.on('end', () => {
  r.writeHead(200, { 'Content-Type': 'application/json' }); r.end('{"id":"em_1","sid":"SM1"}'); }); }).listen(9591);

const srv = spawn('node', [HERE + 'server.js'], {
  stdio: 'ignore',
  env: { ...process.env, PORT: String(PORT), DATA_DIR: DATA, ADMIN_PASSWORD: PW, SESSION_SECRET: 'setup-secret', TB_TEST_ALLOW_LOOPBACK_ICAL: '1', SQL_HOST: '', TZ: 'America/New_York',
    RESEND_API_KEY: 're_test', NOTIFY_EMAIL_FROM: 'alerts@turnboard.example.com', RESEND_API_URL: 'http://127.0.0.1:9591/emails',
    TWILIO_ACCOUNT_SID: 'AC1', TWILIO_AUTH_TOKEN: 'tw', TWILIO_FROM_NUMBER: '+15550009999', TWILIO_API_BASE: 'http://127.0.0.1:9591' },
});
for (let i = 0; i < 60; i++) { try { if ((await fetch(B + '/api/state')).ok) break; } catch {} await new Promise(r => setTimeout(r, 200)); }
const get = (p, h = {}) => fetch(B + p, { headers: h });
const post = (p, body, h = {}) => fetch(B + p, { method: 'POST', headers: { 'Content-Type': 'application/json', ...h }, body: JSON.stringify(body || {}) });

try {
  const lr = await post('/api/login', { password: PW });
  const H = { Cookie: (lr.headers.get('set-cookie') || '').split(';')[0] };
  const log = async () => (await (await get('/api/notifications/log', H)).json()).deliveries;

  await post('/api/setup/cleaner', { name: 'Rosa M.', email: 'rosa@example.com', channels: ['email'] }, H);
  await post('/api/setup/cleaner', { name: 'Ade K.', email: 'ade@example.com', channels: ['email'] }, H);
  await post('/api/setup/cleaner', { name: 'Ade L.', email: 'adel@example.com', channels: ['email'] }, H);

  // A first name finds the one saved cleaner it starts, and they get the schedule.
  const p1 = await (await post('/api/setup/property', { name: 'Harbour Studio', ical: 'http://localhost:8896/a.ics', who: 'rosa', cleaner: 'rosa', minutes: 120 }, H)).json();
  t('"rosa" is assigned to Rosa M.', p1.cleaner?.name === 'Rosa M.' && p1.cleaner.how === 'near', JSON.stringify(p1.cleaner));
  t('the host is told who it went to', /Rosa M\./.test(p1.cleaner?.note || ''));
  let l = await log();
  t('Rosa gets one schedule message, not one per booking', l.length === 1 && l[0].kind === 'schedule' && l[0].cleaner === 'Rosa M.', `got ${l.length}`);
  t('the host sees that the schedule went out', /was sent the .* already booked/.test(p1.introNote || ''), p1.introNote);

  // Two saved cleaners fit: no guess, and the host is told.
  const p2 = await (await post('/api/setup/property', { name: 'Dune House', ical: 'http://localhost:8896/b.ics', who: 'Ade', cleaner: 'Ade', minutes: 120 }, H)).json();
  t('"Ade" with two Ades is not guessed', p2.cleaner?.how === 'ambiguous' && p2.cleaner.options.length === 2);
  t('nobody is messaged for an unclear name', (await log()).length === 1);

  // A name with no saved cleaner is caught, then linked once the cleaner is added.
  const p3 = await (await post('/api/setup/property', { name: 'Pine Cabin', ical: 'http://localhost:8896/c.ics', who: 'Mia', cleaner: 'Mia', minutes: 120 }, H)).json();
  t('an unknown name gets a clear note', p3.cleaner?.how === 'unknown' && /isn't one of your saved cleaners/.test(p3.cleaner.note || ''));
  const c3 = await (await post('/api/setup/cleaner', { name: 'Mia R.', email: 'mia@example.com', channels: ['email'] }, H)).json();
  t('adding Mia R. later links Pine Cabin', (c3.linked || []).includes('Pine Cabin'), JSON.stringify(c3.linked));
  l = await log();
  t('Mia then gets her schedule', l.some(x => x.cleaner === 'Mia R.' && x.kind === 'schedule'));
  const before = l.length;
  await post('/api/setup/cleaner', { name: 'Mia R.', email: 'mia@example.com', channels: ['email'] }, H);
  t('saving Mia again sends nothing new', (await log()).length === before);

  // Same spelling with different case, spaces and a final dot still matches.
  const s1 = await (await get('/api/state', H)).json();
  const harbour = s1.doors.find(x => x.name === 'Harbour Studio');
  t('the property is saved under the real cleaner name', harbour?.cleaner === 'Rosa M.');

  // The same name spelled a little differently can't be saved twice.
  const dup = await post('/api/setup/cleaner', { name: 'rosa m', email: 'other@example.com', channels: ['email'] }, H);
  t('"rosa m" is refused while Rosa M. exists', dup.status === 400);

  // A cleaner who takes over a property gets the cleanings already sent to the last one.
  const n0 = (await log()).length;
  await post('/api/setup/property', { id: harbour.id, name: 'Harbour Studio', ical: 'http://localhost:8896/a.ics', who: 'Ade K.', cleaner: 'Ade K.', minutes: 120 }, H);
  l = await log();
  t('Ade K. gets the schedule after taking over from Rosa', l.length === n0 + 1 && l.some(x => x.cleaner === 'Ade K.' && x.kind === 'schedule'), `got ${l.length - n0}`);
  const n1 = l.length;
  await post('/api/setup/property', { id: harbour.id, name: 'Harbour Studio', ical: 'http://localhost:8896/a.ics', who: 'Rosa M.', cleaner: 'Rosa M.', minutes: 120 }, H);
  t('handing it back to Rosa sends her nothing she already has', (await log()).length === n1);

  // A booking alerted on its own counts too, so a handover and back doesn't repeat it.
  feed = cal(ev(d(1), d(3), 's-1'), ev(d(3), d(6), 's-2'), ev(d(8), d(10), 's-3'), ev(d(11), d(12), 's-4'));
  await post('/api/poll', {}, H);
  l = await log();
  t('Rosa is alerted about the new booking', l.length > n1 && l.slice(0, l.length - n1).some(x => x.cleaner === 'Rosa M.' && x.trigger === 'auto'), JSON.stringify(l.slice(0, l.length - n1).map(x => [x.cleaner, x.trigger])));
  await post('/api/setup/property', { id: harbour.id, name: 'Harbour Studio', ical: 'http://localhost:8896/a.ics', who: 'Ade K.', cleaner: 'Ade K.', minutes: 120 }, H);
  const n2 = (await log()).length;
  await post('/api/setup/property', { id: harbour.id, name: 'Harbour Studio', ical: 'http://localhost:8896/a.ics', who: 'Rosa M.', cleaner: 'Rosa M.', minutes: 120 }, H);
  t('handing it back again does not resend the alerted booking to Rosa', (await log()).length === n2, `got ${(await log()).length - n2}`);

  // Time zone: "today" comes from the workspace time zone.
  const zoneToday = tz => new Intl.DateTimeFormat('en-CA', { timeZone: tz, year: 'numeric', month: '2-digit', day: '2-digit' }).format(new Date());
  t('state gives today in the workspace zone', s1.today === zoneToday('America/New_York'), `${s1.today} vs ${zoneToday('America/New_York')}`);
  t('no zone has been chosen yet', s1.timezoneSet === false && s1.timezoneChosen === false);
  const bad = await post('/api/setup/general', { timezone: 'Mars/Olympus' }, H);
  t('an unknown time zone is refused', bad.status === 400);
  const a1 = await (await post('/api/setup/general', { timezone: 'Pacific/Kiritimati', auto: true }, H)).json();
  t('the browser guess is saved once', a1.timezone === 'Pacific/Kiritimati' && !a1.kept);
  const s2 = await (await get('/api/state', H)).json();
  t('today moves with the zone', s2.today === zoneToday('Pacific/Kiritimati') && s2.timezoneSet === true, s2.today);
  const a2 = await (await post('/api/setup/general', { timezone: 'Europe/London', auto: true }, H)).json();
  t('a second browser guess does not replace it', a2.kept === true && a2.timezone === 'Pacific/Kiritimati');
  const m1 = await (await post('/api/setup/general', { timezone: 'America/Chicago' }, H)).json();
  t('the host can pick a zone', m1.timezone === 'America/Chicago');
  const a3 = await (await post('/api/setup/general', { timezone: 'Europe/London', auto: true }, H)).json();
  t('a browser guess never replaces the host pick', a3.kept === true && a3.timezone === 'America/Chicago');
  const s3 = await (await get('/api/state', H)).json();
  t('state shows the picked zone', s3.timezone === 'America/Chicago' && s3.timezoneChosen === true);
} catch (e) {
  t('no errors', false, e.stack);
} finally {
  srv.kill();
}

// A zone that was set before this setting existed is kept.
{
  const P2 = 8797, B2 = `http://localhost:${P2}`;
  const srv2 = spawn('node', [HERE + 'server.js'], {
    stdio: 'ignore',
    env: { ...process.env, PORT: String(P2), DATA_DIR: mkdtempSync(join(tmpdir(), 'tb-setup2-')), ADMIN_PASSWORD: PW, SESSION_SECRET: 'setup-secret', SQL_HOST: '', TZ: 'America/Denver' },
  });
  try {
    for (let i = 0; i < 60; i++) { try { if ((await fetch(B2 + '/api/state')).ok) break; } catch {} await new Promise(r => setTimeout(r, 200)); }
    const lr = await fetch(B2 + '/api/login', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ password: PW }) });
    const H2 = { Cookie: (lr.headers.get('set-cookie') || '').split(';')[0], 'Content-Type': 'application/json' };
    const st = await (await fetch(B2 + '/api/state', { headers: H2 })).json();
    t('a zone already set to Denver counts as set', st.timezoneSet === true && st.timezone === 'America/Denver', JSON.stringify([st.timezoneSet, st.timezone]));
    const g = await (await fetch(B2 + '/api/setup/general', { method: 'POST', headers: H2, body: JSON.stringify({ timezone: 'Europe/London', auto: true }) })).json();
    t('a browser guess does not replace it', g.kept === true && g.timezone === 'America/Denver');
  } catch (e) {
    t('no errors (second server)', false, e.stack);
  } finally {
    srv2.kill();
    feeds.close();
    providers.close();
  }
}
console.log(`\n${fail === 0 ? 'ALL SETUP CHECKS PASSED' : fail + ' CHECK(S) FAILED'}\n`);
process.exit(fail ? 1 : 0);
