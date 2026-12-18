/* Picking cleaners from the dropdowns: one turnover (Assign) and a property's usual cleaner. */
import { createServer } from 'node:http';
import { spawn } from 'node:child_process';
import { writeFileSync, readFileSync, rmSync, existsSync } from 'node:fs';

const HERE = new URL('.', import.meta.url).pathname;
const CFG = HERE + 'assign-config.json', STORE = HERE + 'assign-store.json';
for (const f of [CFG, STORE]) if (existsSync(f)) rmSync(f);
let fail = 0;
const t = (n, c, x = '') => { console.log(c ? '  ok  ' : '  FAIL', n, x); if (!c) fail++ };

const pad = n => String(n).padStart(2, '0');
const T = Date.now();
const d = n => { const x = new Date(T + n * 864e5); return x.getUTCFullYear() + pad(x.getUTCMonth()+1) + pad(x.getUTCDate()) };
const ev = (a, b, u) => `BEGIN:VEVENT\r\nDTSTART;VALUE=DATE:${a}\r\nDTEND;VALUE=DATE:${b}\r\nUID:${u}\r\nSUMMARY:Reserved\r\nEND:VEVENT`;
const cal = (...e) => 'BEGIN:VCALENDAR\r\nVERSION:2.0\r\n' + e.join('\r\n') + '\r\nEND:VCALENDAR';
const FEEDS = {
  '/a.ics': cal(ev(d(1), d(3), 'a1'), ev(d(3), d(8), 'a2')),
  '/b.ics': cal(ev(d(2), d(4), 'b1')),
};
const feeds = createServer((q, r) => { const f = FEEDS[q.url.split('?')[0]];
  if (f) { r.writeHead(200, {'Content-Type':'text/calendar'}); r.end(f) } else { r.writeHead(404); r.end() } }).listen(8893);

writeFileSync(CFG, JSON.stringify({
  timezone: 'America/New_York', pollMinutes: 60,
  doors: [
    { id:'alpha', name:'Alpha Flat', ical:'http://localhost:8893/a.ics', who:'Rosa M.', cleaner:'Rosa M.', minutes:120, checkout:'11:00', checkin:'15:00' },
    { id:'beta',  name:'Beta House', ical:'http://localhost:8893/b.ics', who:'', cleaner:'', minutes:90,  checkout:'11:00', checkin:'15:00' },
  ],
  cleaners: [{ name:'Rosa M.', token:'tok-rosa' }, { name:'Jen K.', token:'tok-jen' }],
}, null, 2));

const srv = spawn('node', [HERE + 'server.js', '--port', '8792', '--config', CFG, '--store', STORE], {
  stdio: 'ignore',
  env: { ...process.env, TB_TEST_ALLOW_LOOPBACK_ICAL: '1', SQL_HOST: '' },
});
const B = 'http://localhost:8792';
const post = async (p, body) => {
  const r = await fetch(B + p, { method:'POST', headers:{ 'Content-Type':'application/json' }, body: JSON.stringify(body) });
  let j; try { j = JSON.parse(await r.text()) } catch { j = {} }
  return { s: r.status, j };
};
const state = async () => (await fetch(B + '/api/state')).json();
for (let i = 0; i < 60; i++) { try { const r = await fetch(B + '/api/state'); if (r.ok) break } catch {} await new Promise(r => setTimeout(r, 200)) }
await post('/api/poll', {});
let s = await state();
for (let i = 0; i < 25 && (s.jobs || []).length < 3; i++) { await new Promise(r => setTimeout(r, 200)); s = await state() }

try {
  const who = (st, id) => (st.jobs.find(j => j.id === id) || {}).who;
  const alphaJobs = s.jobs.filter(j => j.doorId === 'alpha');
  t('feeds loaded', alphaJobs.length >= 2 && s.jobs.some(j => j.doorId === 'beta'), String(s.jobs.length));
  const [first, second] = alphaJobs;
  t('turnovers start with the property cleaner', first.who === 'Rosa M.' && second.who === 'Rosa M.');

  console.log('\n=== Assign one turnover ===');
  let r = await post('/api/setup/turnover/assign', { jobId: first.id, who: 'jen k.' });
  t('assign returns ok with the saved name', r.s === 200 && r.j.who === 'Jen K.', JSON.stringify(r.j));
  s = await state();
  t('that turnover now shows Jen K.', who(s, first.id) === 'Jen K.');
  t('the other turnover keeps Rosa M.', who(s, second.id) === 'Rosa M.');
  t('state carries the pick', s.assignments[first.id] === 'Jen K.');
  t('pick is saved to config', JSON.parse(readFileSync(CFG, 'utf8')).assignments[first.id] === 'Jen K.');

  r = await post('/api/setup/turnover/assign', { jobId: first.id, who: 'Somebody New' });
  t('a name not in the cleaner list is refused', r.s === 400);
  r = await post('/api/setup/turnover/assign', { jobId: 'alpha:nope', who: 'Jen K.' });
  t('an unknown turnover is refused', r.s === 404);

  console.log('\n=== The picked cleaner can finish that turnover ===');
  let page = await (await fetch(B + '/api/c/tok-jen')).json();
  t('Jen sees the turnover on her phone', (page.jobs || []).some(j => j.id === first.id), JSON.stringify((page.jobs||[]).map(j=>j.id)));
  t('Jen sees that property for linen', (page.doors || []).some(x => x.id === 'alpha'));
  r = await post('/api/c/tok-jen/complete', { doorId: 'alpha', jobId: first.id, checklist: [] });
  t('Jen can mark the picked turnover done', r.s === 200 && r.j.completion && r.j.completion.cleanerName === 'Jen K.', JSON.stringify(r.j));
  r = await post('/api/c/tok-jen/complete', { doorId: 'alpha', jobId: second.id, checklist: [] });
  t('Jen cannot mark a turnover she was not picked for', r.s === 403);
  r = await post('/api/c/tok-jen/linen', { doorId: 'alpha', status: 'onsite' });
  t('Jen can report linen at that property', r.s === 200, JSON.stringify(r.j));
  r = await post('/api/c/tok-jen/linen', { doorId: 'beta', status: 'onsite' });
  t('Jen cannot report linen at a property she has no turnover at', r.s === 403);

  r = await post('/api/setup/turnover/assign', { jobId: second.id, who: '' });
  s = await state();
  t('a turnover can be left with no cleaner', r.s === 200 && who(s, second.id) === '');

  r = await post('/api/setup/turnover/assign', { jobId: first.id, who: 'Rosa M.' });
  s = await state();
  t('picking the usual cleaner clears the one-off pick', who(s, first.id) === 'Rosa M.' && !(first.id in s.assignments));

  console.log('\n=== Usual cleaner for a property ===');
  r = await post('/api/setup/property/cleaner', { id: 'beta', cleaner: 'Jen K.' });
  s = await state();
  const beta = s.jobs.find(j => j.doorId === 'beta');
  t('property cleaner saved', r.s === 200 && beta.who === 'Jen K.');
  t('property row updated', s.doors.find(x => x.id === 'beta').cleaner === 'Jen K.');
  r = await post('/api/setup/property/cleaner', { id: 'beta', cleaner: 'Nobody' });
  t('unknown cleaner refused for a property', r.s === 400);
  r = await post('/api/setup/property/cleaner', { id: 'beta', cleaner: '' });
  s = await state();
  t('property cleaner can be cleared', r.s === 200 && s.jobs.find(j => j.doorId === 'beta').who === '');
} finally {
  srv.kill(); feeds.close();
  for (const f of [CFG, STORE]) if (existsSync(f)) rmSync(f);
}
console.log(fail ? `\n${fail} ASSIGN CHECK(S) FAILED` : '\nALL ASSIGN CHECKS PASSED');
process.exit(fail ? 1 : 0);
