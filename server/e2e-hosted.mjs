/* The app as a host runs it: PORT + DATA_DIR + ADMIN_PASSWORD from the environment,
   no config file on disk, behind a TLS-terminating proxy. */
import { createServer } from 'node:http';
import { spawn } from 'node:child_process';
import { mkdtempSync, existsSync, readFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

const HERE = new URL('.', import.meta.url).pathname;
const DATA = mkdtempSync(join(tmpdir(), 'tb-host-'));
const PW = 'test-password-9f3a', PORT = 8796, B = `http://localhost:${PORT}`;
let fail = 0;
const t = (n, c, x = '') => { console.log(c ? '  ok  ' : '  FAIL', n, x); if (!c) fail++ };

const pad = n => String(n).padStart(2, '0');
const T = Date.now();
const d = n => { const x = new Date(T + n * 864e5); return x.getUTCFullYear() + pad(x.getUTCMonth()+1) + pad(x.getUTCDate()) };
const ev = (a, b, u) => `BEGIN:VEVENT\r\nDTSTART;VALUE=DATE:${a}\r\nDTEND;VALUE=DATE:${b}\r\nUID:${u}\r\nSUMMARY:Reserved\r\nEND:VEVENT`;
const feed = ['BEGIN:VCALENDAR','VERSION:2.0', ev(d(1),d(5),'h1'), ev(d(5),d(9),'h2'), 'END:VCALENDAR'].join('\r\n');
const feeds = createServer((q,r)=>{ r.writeHead(200,{'Content-Type':'text/calendar'}); r.end(feed) }).listen(8897);

const srv = spawn('node', [HERE + 'server.js'], { stdio: 'ignore',
  env: { ...process.env, PORT: String(PORT), DATA_DIR: DATA, ADMIN_PASSWORD: PW, SESSION_SECRET: 'fixed', TB_TEST_ALLOW_LOOPBACK_ICAL: '1', SQL_HOST: '' } });
for (let i = 0; i < 60; i++) { try { if ((await fetch(B + '/api/state')).ok) break } catch {} await new Promise(r=>setTimeout(r,200)) }

const get = (p, h = {}) => fetch(B + p, { headers: h });
const post = (p, body, h = {}) => fetch(B + p, { method:'POST',
  headers: { 'Content-Type':'application/json', ...h }, body: JSON.stringify(body || {}) });

console.log('\n=== starts with nothing ===');
t('wrote its own config', existsSync(join(DATA, 'config.json')));
t('config is valid JSON', (()=>{try{JSON.parse(readFileSync(join(DATA,'config.json'),'utf8'));return true}catch{return false}})());

console.log('\n=== locked until you sign in ===');
const anon = await (await get('/api/state')).json();
t('says a password is needed', anon.needLogin === true && anon.canSetUp === false);
// The sign-in box only needs these two flags. Anything else in this body is a leak:
// the full state carries share tokens, cleaner tokens and the webhook path.
t('and sends nothing else', Object.keys(anon).sort().join(',') === 'canSetUp,needLogin',
  Object.keys(anon).join(','));
for (const [name, route, m] of [["poll","/api/poll","POST"], ["sync","/api/sync","POST"],
    ["linen","/api/linen","POST"], ["clearing changes","/api/changes/seen","POST"],
    ["the webhook log","/api/hooks/log","GET"]])
  t(name + ' refused', (m === 'GET' ? await get(route) : await post(route, {})).status === 401);
t('settings refused', (await get('/api/setup')).status === 401);
t('share admin refused', (await get('/api/shares')).status === 401);
t('cannot add a property', (await post('/api/setup/property', { name:'X', ical:'http://localhost:8897/a.ics' })).status === 401);
t('a made-up cookie is refused', (await get('/api/setup', { Cookie: 'tb_owner=' + 'a'.repeat(64) })).status === 401);
t('wrong password refused', (await post('/api/login', { password: 'nope' })).status === 401);
t('near-miss password refused', (await post('/api/login', { password: PW + 'x' })).status === 401);

console.log('\n=== signing in ===');
const lr = await post('/api/login', { password: PW });
const cookie = (lr.headers.get('set-cookie') || '').split(';')[0];
t('sets a cookie', lr.status === 200 && /^tb_owner=[a-f0-9]{64}$/.test(cookie));
t('cookie is HttpOnly', /HttpOnly/i.test(lr.headers.get('set-cookie') || ''));
const H = { Cookie: cookie };
t('settings now open', (await get('/api/setup', H)).status === 200);

console.log('\n=== set it up over the wire ===');
const added = await (await post('/api/setup/property',
  { name:'Seaside Flat A', ical:'http://localhost:8897/a.ics', cleaner:'Rosa M.', minutes:120 }, H)).json();
t('property added', added.ok === true);
t('polled it at once', added.calendar && added.calendar.upcoming > 0, String(added.calendar && added.calendar.upcoming));

console.log('\n=== a property can belong to a client (cleaners with several hosts) ===');
const id = added.property.id;
t('client starts empty', added.property.client === '');
const setC = await (await post('/api/setup/property/client', { id, client: '  Smith   family ' }, H)).json();
t('client saved, trimmed', setC.ok === true && setC.property.client === 'Smith family', JSON.stringify(setC));
let st = await (await get('/api/state', H)).json();
t('state carries the client', st.doors.find(d => d.id === id)?.client === 'Smith family');
t('every clean carries the client', st.jobs.filter(j => j.doorId === id).every(j => j.client === 'Smith family'));
t('unknown property is a 404', (await post('/api/setup/property/client', { id: 'nope', client: 'X' }, H)).status === 404);
t('no cookie, no change', (await post('/api/setup/property/client', { id, client: 'X' })).status === 401);
t('client capped at 80 chars', (await (await post('/api/setup/property/client', { id, client: 'x'.repeat(200) }, H)).json()).property.client.length === 80);
await post('/api/setup/property/client', { id, client: 'Smith family' }, H);
const resaved = await (await post('/api/setup/property',
  { id, name:'Seaside Flat A', ical:'http://localhost:8897/a.ics', cleaner:'Rosa M.', minutes:120 }, H)).json();
t('re-saving without a client keeps it', resaved.property.client === 'Smith family');
const sh = await (await post('/api/shares/new', { name:'Rosa' }, H)).json();
const tok = sh.share.token;
t('share link made', !!tok && tok.length >= 20);

console.log('\n=== the share link is public — that is the whole point ===');
t('page opens with no cookie', (await get('/s/' + tok)).status === 200);
t('calendar feed opens with no cookie', (await get(`/s/${tok}.ics`)).status === 200);
const pub = await (await get('/api/s/' + tok)).json();
t('shows the cleans', pub.jobs.length > 0, pub.jobs.length + ' cleans');
t('and nothing else', pub.name === 'Rosa' && !('doors' in pub) && !JSON.stringify(pub).includes(PW));
const ics = await (await get(`/s/${tok}.ics`)).text();
t('feed asks to be refreshed hourly', ics.includes('REFRESH-INTERVAL'));
t('unknown link is a clean 404', (await get('/s/not-a-real-token')).status === 404);

console.log('\n=== but the dashboard behind it is not ===');
const anon2 = await (await get('/api/state')).json();
t('a stranger still gets no schedule', !('doors' in anon2) && !('jobs' in anon2));
t('and cannot harvest the share token', !JSON.stringify(anon2).includes(tok));

console.log('\n=== the public demo shows samples, never your data ===');
const demo = await (await get('/api/demo')).json();
const demoText = JSON.stringify(demo);
t('opens with no cookie', demo.demo === true && demo.jobs.length > 0, demo.jobs.length + ' cleans');
// The real property above is called 'Seaside Flat A' and has a share token.
// Neither may ever appear here: the demo builds its state from the samples alone.
t('no real property in it', !demoText.includes('Seaside Flat A'));
t('no share token in it', !demoText.includes(tok));
t('no password in it', !demoText.includes(PW));
t('offers nothing that writes', demo.canSetUp === false && demo.shares.length === 0);
t('sample dates track today', demo.jobs.some(j => j.date >= new Date().toISOString().slice(0,10)));
t('raw sample feed is a calendar', (await (await get('/sample.ics?unit=harbour')).text()).includes('BEGIN:VCALENDAR'));
t('the demo page itself opens', (await get('/demo')).status === 200);

console.log('\n=== behind the host proxy ===');
const o = await (await get('/api/shares', { ...H, 'X-Forwarded-Proto':'https', 'X-Forwarded-Host':'turnboard.example.com' })).json();
t('links use https and the public host', o.origin === 'https://turnboard.example.com', o.origin);

console.log('\n=== signing out ===');
t('logout clears the cookie', /tb_owner=;/.test((await post('/api/logout', {}, H)).headers.get('set-cookie') || ''));

srv.kill(); feeds.close();
console.log(`\n${fail === 0 ? 'ALL HOSTED CHECKS PASSED' : fail + ' CHECK(S) FAILED'}  (data in ${DATA})\n`);
process.exit(fail ? 1 : 0);
