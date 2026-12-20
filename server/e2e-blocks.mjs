/* One calendar link can't tell a guest from the host's own block: Airbnb shows
   a guest who booked on Vrbo as "Airbnb (Not available)", just like the host's
   own dates. So the schedule asks, once per blocked stay, and the answer
   decides whether that stay gets a clean. */
import { createServer } from 'node:http';
import { spawn } from 'node:child_process';
import { mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { parseFeed, deriveJobs, blocksToAsk, applyBlockAnswers, eventsToIcs } from '../turnover-core.js';

let fail = 0;
const t = (n, c, x = '') => { console.log(c ? '  ok  ' : '  FAIL', n, x); if (!c) fail++; };
const ev = (a, b, uid, summary) => `BEGIN:VEVENT\r\nDTSTART;VALUE=DATE:${a}\r\nDTEND;VALUE=DATE:${b}\r\nUID:${uid}\r\nSUMMARY:${summary}\r\nEND:VEVENT`;
const cal = (...e) => ['BEGIN:VCALENDAR', 'VERSION:2.0', ...e, 'END:VCALENDAR'].join('\r\n');

console.log('\n=== which blocks to ask about ===');
const feed = cal(
  ev('20261201', '20261204', 'a1@airbnb.com', 'Reserved'),
  ev('20261204', '20261207', 'b1', 'Airbnb (Not available)'),     // a Vrbo guest
  ev('20261210', '20261212', 'b2', 'Airbnb (Not available)'),     // the host's own
  ev('20261115', '20261118', 'b0', 'Airbnb (Not available)'),     // already over
  ev('20270201', '20270601', 'b3', 'Airbnb (Not available)'),     // a closed season
  ev('20280101', '20280104', 'b4', 'Airbnb (Not available)'));    // past the booking window
const events = parseFeed(feed);
const asks = blocksToAsk(events, { today: '2026-11-30' });
t('asks about the two stay-length blocks ahead', asks.map(a => a.key).join(',') === '2026-12-04_2026-12-07,2026-12-10_2026-12-12', JSON.stringify(asks));
t('not about one that is over, a 4-month block, or one over a year out', asks.length === 2);
t('an answered block is not asked again', blocksToAsk(events, { today: '2026-11-30', answers: { '2026-12-10_2026-12-12': 'owner' } }).length === 1);

const answered = applyBlockAnswers(events, { '2026-12-04_2026-12-07': 'guest', '2026-12-10_2026-12-12': 'owner' });
const jobs = deriveJobs({ id: 'p', name: 'Key' }, answered);
t('a guest stay gets a clean', jobs.some(j => j.date === '2026-12-07' && j.marked && j.source === 'Another site'), JSON.stringify(jobs.map(j => [j.date, j.kind])));
t('and the checkout before it becomes a same-day turn', jobs.find(j => j.date === '2026-12-04')?.kind === 'sameday');
t('an owner block stays blocked', !jobs.some(j => j.date === '2026-12-12'));
const round = parseFeed(eventsToIcs(answered));
t('the answer survives being written out and read back', round.find(e => e.firstNight === '2026-12-04')?.isBlock === false
  && round.find(e => e.firstNight === '2026-12-10')?.isBlock === true);

console.log('\n=== server ===');
const DATA = mkdtempSync(join(tmpdir(), 'tb-blocks-'));
const PW = 'blocks-pw-5120', PORT = 8799, B = `http://localhost:${PORT}`;
const pad = n => String(n).padStart(2, '0');
const ymd = x => x.getFullYear() + pad(x.getMonth() + 1) + pad(x.getDate());
const iso = x => `${x.slice(0, 4)}-${x.slice(4, 6)}-${x.slice(6)}`;
const d = n => ymd(new Date(Date.now() + n * 864e5));
const feeds = createServer((q, r) => {
  r.writeHead(200, { 'Content-Type': 'text/calendar' });
  r.end(q.url.startsWith('/vrbo')
    ? cal(ev(d(3), d(6), 'v1', 'Reserved - Sam'))
    : cal(ev(d(1), d(3), 'a1@airbnb.com', 'Reserved'), ev(d(3), d(6), 'b1', 'Airbnb (Not available)'),
      ev(d(10), d(12), 'b2', 'Airbnb (Not available)'), ev(d(40), d(200), 'b3', 'Airbnb (Not available)')));
}).listen(8899);
const hooks = [];
const catcher = createServer((q, r) => { let b = ''; q.on('data', c => b += c); q.on('end', () => { hooks.push(JSON.parse(b || '{}')); r.end('ok'); }); }).listen(8889);
const srv = spawn('node', [new URL('./server.js', import.meta.url).pathname], {
  stdio: 'ignore',
  env: { ...process.env, PORT: String(PORT), DATA_DIR: DATA, ADMIN_PASSWORD: PW, SESSION_SECRET: 'blocks-secret',
    TB_TEST_ALLOW_LOOPBACK_ICAL: '1', SQL_HOST: '', TZ: 'America/New_York' },
});
for (let i = 0; i < 60; i++) { try { if ((await fetch(B + '/api/state')).ok) break; } catch {} await new Promise(r => setTimeout(r, 200)); }
const post = (p, body, h = {}) => fetch(B + p, { method: 'POST', headers: { 'Content-Type': 'application/json', ...h }, body: JSON.stringify(body || {}) });
try {
  const lr = await post('/api/login', { password: PW });
  const H = { Cookie: (lr.headers.get('set-cookie') || '').split(';')[0] };
  const cl = await (await post('/api/setup/cleaner', { name: 'Rosa' }, H)).json();
  const add = await (await post('/api/setup/property', { name: 'Key', ical: 'http://localhost:8899/airbnb.ics', cleaner: 'Rosa' }, H)).json();
  const id = add.property.id;
  t('a webhook can be set up', (await post('/api/setup/zapier', { url: 'http://127.0.0.1:8889/hooks/catch/1/x', on: true }, H)).status === 200);
  const state = async () => {
    const st = await (await fetch(B + '/api/state', { headers: H })).json();
    const door = st.doors.find(x => x.id === id);
    return { door, jobs: st.jobs.filter(j => j.doorId === id) };
  };
  const guestKey = `${iso(d(3))}_${iso(d(6))}`, ownKey = `${iso(d(10))}_${iso(d(12))}`;

  let s = await state();
  t('asks about the two blocked stays, not the long one', s.door.blocks.questions.map(q => q.key).join(',') === `${guestKey},${ownKey}`, JSON.stringify(s.door.blocks));
  t('before an answer: one clean', s.jobs.length === 1);

  t('refuses a made-up range', (await post('/api/setup/property/block', { id, key: 'soon', kind: 'guest' }, H)).status === 400);
  t('refuses an unknown property', (await post('/api/setup/property/block', { id: 'nope', key: guestKey, kind: 'guest' }, H)).status === 404);

  const g = await (await post('/api/setup/property/block', { id, key: guestKey, kind: 'guest' }, H)).json();
  t('"Guest stay" adds a clean on its checkout', g.ok && g.added.join() === iso(d(6)), JSON.stringify(g));
  s = await state();
  t('the schedule has two cleans, the first now a same-day turn', s.jobs.length === 2 && s.jobs[0].kind === 'sameday', JSON.stringify(s.jobs.map(j => [j.date, j.kind])));
  t('the new clean says another site, as marked', s.jobs[1].source === 'Another site' && s.jobs[1].marked === true);
  t('the page gets the answer in its calendar copy', /X-TB-KIND:guest/.test(s.door.ics));
  t('one question left, one answered', s.door.blocks.questions.length === 1 && s.door.blocks.answered[0]?.kind === 'guest');
  t('a connected app hears about the new clean', hooks.some(h => h.event === 'cleaning.added' && h.date === iso(d(6))), JSON.stringify(hooks));
  t('the cleaner has no email or phone, so the host is not told they were', g.notified.length === 0);
  const cj = await (await fetch(B + '/api/c/' + cl.cleaner.token)).json();
  t("the cleaner's page shows the new clean", (cj.jobs || []).some(j => j.date === iso(d(6))), JSON.stringify((cj.jobs || []).map(j => j.date)));

  await post('/api/setup/property/block', { id, key: ownKey, kind: 'owner' }, H);
  s = await state();
  t('"My own block" leaves it blocked and stops asking', s.door.blocks.questions.length === 0 && s.jobs.length === 2);

  await post('/api/setup/property/block', { id, key: guestKey, kind: null }, H);
  s = await state();
  t('"Ask again" takes the clean away and asks again', s.jobs.length === 1 && s.door.blocks.questions.length === 1);
  t('and the connected app hears it was cancelled', hooks.some(h => h.event === 'cleaning.cancelled'), JSON.stringify(hooks.map(h => h.event)));

  await post('/api/setup/property', { id, name: 'Key', ical: '', icalExtraAdd: ['http://localhost:8899/vrbo.ics'], cleaner: 'Rosa' }, H);
  s = await state();
  t('with the Vrbo link added, nothing to ask and the guest is matched', s.door.blocks.questions.length === 0 && s.jobs.length === 2, JSON.stringify(s.door.blocks));
} finally {
  srv.kill(); feeds.close(); catcher.close();
}
console.log(fail ? `\n${fail} CHECK(S) FAILED` : '\nALL BLOCKED-STAY CHECKS PASSED');
process.exit(fail ? 1 : 0);
