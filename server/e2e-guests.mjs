/* Calendar links don't say how many guests are coming, so the host types it in
   for a stay, and the cleaner sees who to set up for. */
import { createServer } from 'node:http';
import { spawn } from 'node:child_process';
import { mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { formatTurnoverEmail, formatTurnoverSms } from './notify.js';

let fail = 0;
const t = (n, c, x = '') => { console.log(c ? '  ok  ' : '  FAIL', n, x); if (!c) fail++; };
const ev = (a, b, uid, summary) => `BEGIN:VEVENT\r\nDTSTART;VALUE=DATE:${a}\r\nDTEND;VALUE=DATE:${b}\r\nUID:${uid}\r\nSUMMARY:${summary}\r\nEND:VEVENT`;
const cal = (...e) => ['BEGIN:VCALENDAR', 'VERSION:2.0', ...e, 'END:VCALENDAR'].join('\r\n');

console.log('\n=== alerts ===');
const job = { door: 'Key', date: '2026-12-22', kind: 'sameday', from: '11:00', to: '15:00', minutes: 120 };
t('an email with a count says who to set up for', /Guests: +Set up for 4 guests/.test(formatTurnoverEmail({ ...job, nextGuests: 4 }).text));
t('and without one says nothing about guests', !/Guests:/.test(formatTurnoverEmail(job).text));
t('the text message says it too', /Set up for 1 guest\./.test(formatTurnoverSms({ ...job, nextGuests: 1 })));

console.log('\n=== server ===');
const DATA = mkdtempSync(join(tmpdir(), 'tb-guests-'));
const PW = 'guests-pw-5120', PORT = 8793, B = `http://localhost:${PORT}`;
const pad = n => String(n).padStart(2, '0');
const ymd = x => x.getFullYear() + pad(x.getMonth() + 1) + pad(x.getDate());
const iso = x => `${x.slice(0, 4)}-${x.slice(4, 6)}-${x.slice(6)}`;
const d = n => ymd(new Date(Date.now() + n * 864e5));
const feeds = createServer((q, r) => {
  r.writeHead(200, { 'Content-Type': 'text/calendar' });
  r.end(cal(ev(d(1), d(3), 'a1@airbnb.com', 'Reserved'), ev(d(3), d(6), 'a2@airbnb.com', 'Reserved')));
}).listen(8892);
const srv = spawn('node', [new URL('./server.js', import.meta.url).pathname], {
  stdio: 'ignore',
  env: { ...process.env, PORT: String(PORT), DATA_DIR: DATA, ADMIN_PASSWORD: PW, SESSION_SECRET: 'guests-secret',
    TB_TEST_ALLOW_LOOPBACK_ICAL: '1', SQL_HOST: '', TZ: 'America/New_York' },
});
for (let i = 0; i < 60; i++) { try { if ((await fetch(B + '/api/state')).ok) break; } catch {} await new Promise(r => setTimeout(r, 200)); }
const post = (p, body, h = {}) => fetch(B + p, { method: 'POST', headers: { 'Content-Type': 'application/json', ...h }, body: JSON.stringify(body || {}) });
try {
  const lr = await post('/api/login', { password: PW });
  const H = { Cookie: (lr.headers.get('set-cookie') || '').split(';')[0] };
  const cl = await (await post('/api/setup/cleaner', { name: 'Rosa' }, H)).json();
  const add = await (await post('/api/setup/property', { name: 'Key', ical: 'http://localhost:8892/airbnb.ics', cleaner: 'Rosa' }, H)).json();
  const id = add.property.id;
  const state = async () => {
    const st = await (await fetch(B + '/api/state', { headers: H })).json();
    return { door: st.doors.find(x => x.id === id), jobs: st.jobs.filter(j => j.doorId === id) };
  };
  const first = `${iso(d(1))}_${iso(d(3))}`, second = `${iso(d(3))}_${iso(d(6))}`;

  let s = await state();
  t('no counts at first', s.jobs.length === 2 && s.jobs.every(j => j.guests === null && j.nextGuests === null), JSON.stringify(s.jobs));

  t('refuses a made-up stay', (await post('/api/setup/property/guests', { id, key: 'soon', count: 2 }, H)).status === 400);
  t('refuses an unknown property', (await post('/api/setup/property/guests', { id: 'nope', key: first, count: 2 }, H)).status === 404);
  t('refuses half a guest', (await post('/api/setup/property/guests', { id, key: first, count: 2.5 }, H)).status === 400);
  t('refuses a silly number', (await post('/api/setup/property/guests', { id, key: first, count: 900 }, H)).status === 400);
  t('needs a signed-in host', (await post('/api/setup/property/guests', { id, key: first, count: 2 })).status === 401);

  const r = await (await post('/api/setup/property/guests', { id, key: second, count: 4 }, H)).json();
  t('saves a count for the arriving stay', r.ok && r.count === 4, JSON.stringify(r));
  await post('/api/setup/property/guests', { id, key: first, count: 2 }, H);
  s = await state();
  t('the first clean knows 2 are leaving and 4 are coming', s.jobs[0].guests === 2 && s.jobs[0].nextGuests === 4, JSON.stringify(s.jobs[0]));
  t('the second clean knows 4 are leaving', s.jobs[1].guests === 4 && s.jobs[1].nextGuests === null);
  t('the page gets the counts with the property', s.door.guestCounts?.[second] === 4);

  const cj = await (await fetch(B + '/api/c/' + cl.cleaner.token)).json();
  const c0 = (cj.jobs || []).find(j => j.date === iso(d(3)));
  t("the cleaner's page has who to set up for", c0?.nextGuests === 4 && c0?.guests === 2, JSON.stringify(c0));
  const ics = await (await fetch(B + '/c/' + cl.cleaner.token + '.ics')).text();
  t("and the cleaner's calendar says it", /Set up for 4 guests/.test(ics.replace(/\r\n /g, '')));

  await post('/api/setup/property', { id, name: 'Key 2', ical: '', cleaner: 'Rosa' }, H);
  s = await state();
  t('editing the property keeps the counts', s.jobs[0].nextGuests === 4 && s.door.name === 'Key 2', JSON.stringify(s.door.guestCounts));

  await post('/api/setup/property/guests', { id, key: second, count: null }, H);
  s = await state();
  t('clearing a count takes it off', s.jobs[0].nextGuests === null && s.jobs[0].guests === 2);
} finally {
  srv.kill(); feeds.close();
}
console.log(fail ? `\n${fail} CHECK(S) FAILED` : '\nALL GUEST-COUNT CHECKS PASSED');
process.exit(fail ? 1 : 0);
