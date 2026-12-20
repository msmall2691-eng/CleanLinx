/* A new host pastes only a calendar link: the property is made and named from
   the calendar (or the site), with the usual times. */
import { createServer } from 'node:http';
import { spawn } from 'node:child_process';
import { mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

let fail = 0;
const t = (n, c, x = '') => { console.log(c ? '  ok  ' : '  FAIL', n, x); if (!c) fail++; };
const HERE = new URL('.', import.meta.url).pathname;
const DATA = mkdtempSync(join(tmpdir(), 'tb-quick-'));
const PW = 'quick-pw-733', PORT = 8794, B = `http://localhost:${PORT}`;
const pad = n => String(n).padStart(2, '0');
const d = n => { const x = new Date(Date.now() + n * 864e5); return x.getFullYear() + pad(x.getMonth() + 1) + pad(x.getDate()); };
const ev = (a, b, u) => `BEGIN:VEVENT\r\nDTSTART;VALUE=DATE:${a}\r\nDTEND;VALUE=DATE:${b}\r\nUID:${u}\r\nSUMMARY:Reserved\r\nEND:VEVENT`;
const cal = (name, ...e) => ['BEGIN:VCALENDAR', 'VERSION:2.0', ...(name ? [`X-WR-CALNAME:${name}`] : []), ...e, 'END:VCALENDAR'].join('\r\n');
const feeds = createServer((q, r) => {
  r.writeHead(200, { 'Content-Type': 'text/calendar' });
  if (q.url.startsWith('/named')) return r.end(cal('Sea Glass Cottage\\, Unit 2', ev(d(2), d(4), 'n1')));
  if (q.url.startsWith('/generic')) return r.end(cal('Airbnb', ev(d(2), d(4), 'g1')));
  r.end(cal('', ev(d(1), d(3), 'p1'), ev(d(5), d(7), 'p2')));
}).listen(8893);
const srv = spawn('node', [HERE + 'server.js'], {
  stdio: 'ignore',
  env: { ...process.env, PORT: String(PORT), DATA_DIR: DATA, ADMIN_PASSWORD: PW, SESSION_SECRET: 'quick-secret',
    TB_TEST_ALLOW_LOOPBACK_ICAL: '1', SQL_HOST: '', TZ: 'America/New_York' },
});
for (let i = 0; i < 60; i++) { try { if ((await fetch(B + '/api/state')).ok) break; } catch {} await new Promise(r => setTimeout(r, 200)); }
const post = (p, body, h = {}) => fetch(B + p, { method: 'POST', headers: { 'Content-Type': 'application/json', ...h }, body: JSON.stringify(body || {}) });
try {
  const lr = await post('/api/login', { password: PW });
  const H = { Cookie: (lr.headers.get('set-cookie') || '').split(';')[0] };

  console.log('\n=== a link and nothing else ===');
  const a = await (await post('/api/setup/property', { ical: 'http://localhost:8893/named.ics' }, H)).json();
  t('the property is added', a.ok === true, JSON.stringify(a).slice(0, 200));
  t("it's named from the calendar", a.property?.name === 'Sea Glass Cottage, Unit 2', a.property?.name);
  t('with the usual times and length', a.property?.checkout === '11:00' && a.property?.checkin === '15:00' && a.property?.minutes === 120);
  t('the check reports its cleans', a.calendar?.upcoming === 1);

  const b = await (await post('/api/setup/property', { ical: 'http://localhost:8893/plain.ics' }, H)).json();
  t('a calendar with no name gets a plain one', b.ok && b.property?.name === 'My rental', b.property?.name);
  const c = await (await post('/api/setup/property', { ical: 'http://localhost:8893/generic.ics' }, H)).json();
  t("a site's generic label isn't used as a name", c.ok && c.property?.name === 'My rental 2', c.property?.name);

  const st = await (await fetch(B + '/api/state', { headers: H })).json();
  t('all three are on the schedule', st.doors.length === 3 && st.jobs.length >= 4, `${st.doors.length} doors, ${st.jobs.length} jobs`);

  console.log('\n=== what still needs a name ===');
  const none = await post('/api/setup/property', {}, H);
  t('no link and no name is refused', none.status === 400 && /name/.test((await none.json()).error));
  const ed = await post('/api/setup/property', { id: a.property.id, name: '' }, H);
  t('editing cannot clear the name', ed.status === 400);
  const bad = await post('/api/setup/property', { ical: 'http://localhost:1/nothing.ics' }, H);
  t('a broken link is refused before anything is made', bad.status === 400);
  const st2 = await (await fetch(B + '/api/state', { headers: H })).json();
  t('and nothing was added', st2.doors.length === 3);
} catch (e) {
  t('no errors', false, e.stack);
} finally {
  srv.kill(); feeds.close();
}
console.log(fail ? `\n${fail} CHECK(S) FAILED` : '\nALL QUICK-START CHECKS PASSED');
process.exit(fail ? 1 : 0);
