/* The two ways linen gets written: the cleaner's phone, and another app's webhook. */
import { createServer } from 'node:http';
import { spawn } from 'node:child_process';
import { writeFileSync, rmSync, existsSync } from 'node:fs';
import { createHmac } from 'node:crypto';

const HERE = new URL('.', import.meta.url).pathname;
const CFG = HERE + 'inlet-config.json', STORE = HERE + 'inlet-store.json';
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
  if (f) { r.writeHead(200, {'Content-Type':'text/calendar'}); r.end(f) } else { r.writeHead(404); r.end() } }).listen(8891);

const HMAC = 'hmac-test-key';
writeFileSync(CFG, JSON.stringify({
  timezone: 'America/New_York', pollMinutes: 60,
  doors: [
    { id:'alpha', name:'Alpha Flat', ical:'http://localhost:8891/a.ics', who:'Dana', cleaner:'Rosa M.', minutes:120, checkout:'11:00', checkin:'15:00', externalId:'BZW-7781' },
    { id:'beta',  name:'Beta House', ical:'http://localhost:8891/b.ics', who:'Marcus', cleaner:'Jen K.', minutes:90,  checkout:'11:00', checkin:'15:00' },
  ],
  cleaners: [{ name:'Rosa M.', token:'tok-rosa' }, { name:'Jen K.', token:'tok-jen' }],
  webhook: { secret:'s3cret-abc', hmacSecret: HMAC },
  connecteam: { schedulerId: 1, apiKey: '' },
}, null, 2));

const srv = spawn('node', [HERE + 'server.js', '--port', '8790', '--config', CFG, '--store', STORE], {
  stdio: 'ignore',
  env: { ...process.env, TB_TEST_ALLOW_LOOPBACK_ICAL: '1', SQL_HOST: '' },
});
const B = 'http://localhost:8790';
const get = async (p) => { const r = await fetch(B + p); return { s: r.status, b: await r.text() } };
const post = async (p, body, headers = {}) => {
  const raw = typeof body === 'string' ? body : JSON.stringify(body);
  const r = await fetch(B + p, { method:'POST', headers:{ 'Content-Type':'application/json', ...headers }, body: raw });
  let j; try { j = JSON.parse(await r.text()) } catch { j = {} }
  return { s: r.status, j };
};
for (let i = 0; i < 60; i++) { try { const r = await fetch(B + '/api/state'); if (r.ok) break } catch {} await new Promise(r => setTimeout(r, 200)) }

console.log('\n=== cleaner phone view ===');
let r = await get('/c/tok-rosa');
t('serves the page', r.s === 200 && r.b.includes('<title>My Turns</title>'));
t('page is a full document', r.b.startsWith('<!doctype html>'));
t('unknown token rejected', (await get('/c/nope')).s === 404);

let st = JSON.parse((await get('/api/c/tok-rosa')).b);
t('names the cleaner', st.cleaner.name === 'Rosa M.');
t('only her doors', st.doors.length === 1 && st.doors[0].id === 'alpha', JSON.stringify(st.doors.map(x=>x.id)));
t('only her jobs', st.jobs.every(j => j.who === 'Rosa M.'), JSON.stringify(st.jobs.map(j=>j.who)));
const jenSt = JSON.parse((await get('/api/c/tok-jen')).b);
t("can't see another cleaner's doors", !jenSt.doors.some(x => x.id === 'alpha'));

console.log('\n=== cleaner writes linen ===');
let w = await post('/api/c/tok-rosa/linen', { doorId:'alpha', status:'offsite', where:'Soapbox Laundromat', note:'6 sets' });
t('accepted', w.s === 200 && w.j.ok);
t('recorded who and how', w.j.linen.by === 'Rosa M.' && w.j.linen.via === 'phone', JSON.stringify(w.j.linen));
let other = await post('/api/c/tok-rosa/linen', { doorId:'beta', status:'onsite' });
t("refuses someone else's door", other.s === 403, 'got ' + other.s);
let bad = await post('/api/c/tok-rosa/linen', { doorId:'alpha', status:'banana' });
t('refuses a bad status', bad.s === 400 && Array.isArray(bad.j.accepted));

console.log('\n=== the flag reaches the schedule ===');
const state = JSON.parse((await get('/api/state')).b);
const alphaJob = state.jobs.find(j => j.doorId === 'alpha');
t('job carries the pickup instruction', alphaJob?.linenPick === 'Soapbox Laundromat', String(alphaJob?.linenPick));
const rosaJobs = JSON.parse((await get('/api/c/tok-rosa')).b).jobs;
t('phone view shows it too', rosaJobs.every(j => j.linenPick === 'Soapbox Laundromat'));

console.log('\n=== inbound webhook ===');
const sign = body => 'sha256=' + createHmac('sha256', HMAC).update(JSON.stringify(body)).digest('hex');
let body = { doorId:'alpha', status:'onsite', by:'Breezeway' };
let h = await post('/hooks/linen/s3cret-abc', body, { 'X-Hook-Signature': sign(body) });
t('accepts a signed delivery', h.s === 200 && h.j.ok, JSON.stringify(h.j).slice(0,120));
t('marks it as webhook', h.j.linen.via === 'webhook' && h.j.linen.by === 'Breezeway');

body = { door:'Beta House', state:'at_laundromat', location:'Spin City' };   // other app's words
h = await post('/hooks/linen/s3cret-abc', body, { 'X-Hook-Signature': sign(body) });
t('matches a door by NAME', h.s === 200 && h.j.door.id === 'beta', JSON.stringify(h.j).slice(0,100));
t('maps an alias status', h.j.linen.status === 'offsite', h.j.linen?.status);
t('maps an alias field', h.j.linen.where === 'Spin City');

body = { property:'BZW-7781', status:'dirty_out' };                           // their own id
h = await post('/hooks/linen/s3cret-abc', body, { 'X-Hook-Signature': sign(body) });
t('matches by externalId', h.s === 200 && h.j.door.id === 'alpha', JSON.stringify(h.j).slice(0,100));
t('maps dirty_out', h.j.linen.status === 'dirtyout');

console.log('\n=== webhook refusals ===');
body = { doorId:'alpha', status:'onsite' };
t('wrong secret -> 401', (await post('/hooks/linen/WRONG', body, { 'X-Hook-Signature': sign(body) })).s === 401);
t('no secret -> 401', (await post('/hooks/linen', body)).s === 401);
t('bad signature -> 401', (await post('/hooks/linen/s3cret-abc', body, { 'X-Hook-Signature':'sha256=00' })).s === 401);
let unk = await post('/hooks/linen/s3cret-abc', { doorId:'ghost', status:'onsite' },
  { 'X-Hook-Signature': sign({ doorId:'ghost', status:'onsite' }) });
t('unknown door -> 404 and lists the real ones', unk.s === 404 && unk.j.known.length === 2, JSON.stringify(unk.j.known?.map(k=>k.id)));
let bs = { doorId:'alpha', status:'???' };
let bsr = await post('/hooks/linen/s3cret-abc', bs, { 'X-Hook-Signature': sign(bs) });
t('bad status -> 400 and says what it takes', bsr.s === 400 && bsr.j.accepted.includes('onsite'));

console.log('\n=== delivery log (so integrations are debuggable) ===');
const logj = JSON.parse((await get('/api/hooks/log')).b);
t('log has entries', logj.deliveries.length >= 7, String(logj.deliveries.length));
t('records failures too', logj.deliveries.some(x => x.ok === false));
t('records the reason', logj.deliveries.some(x => x.reason === 'bad secret' || x.reason === 'bad signature'));
console.log('    newest:', JSON.stringify(logj.deliveries[0]));

srv.kill(); feeds.close();
if (existsSync(CFG)) rmSync(CFG); if (existsSync(STORE)) rmSync(STORE);
console.log(`\n${fail === 0 ? 'ALL INLET CHECKS PASSED' : fail + ' CHECK(S) FAILED'}\n`);
process.exit(fail ? 1 : 0);
