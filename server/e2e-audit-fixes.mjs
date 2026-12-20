/* Checks for the fixes from the workflow and integration audits. */
import { createServer } from 'node:http';
import { writeFileSync, readFileSync, rmSync, mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { execFile, spawn } from 'node:child_process';
import { promisify } from 'node:util';
import { pinnedRequest } from './ssrf.js';
import { pushShifts } from './connecteam.js';

const pexec = promisify(execFile);
let fail = 0;
const t = (n, c, x = '') => { console.log(c ? '  ok  ' : '  FAIL', n, x); if (!c) fail++; };
const sleep = ms => new Promise(r => setTimeout(r, ms));
const listen = (srv, port) => new Promise(r => srv.listen(port, '127.0.0.1', r));
const HERE = new URL('.', import.meta.url).pathname;
const D = n => new Date(Date.now() + n * 864e5).toISOString().slice(0, 10);
const ev = (a, b, uid) => ['BEGIN:VEVENT', `DTSTART;VALUE=DATE:${a.replace(/-/g, '')}`,
  `DTEND;VALUE=DATE:${b.replace(/-/g, '')}`, `UID:${uid}`, 'SUMMARY:Reserved', 'END:VEVENT'].join('\r\n');
const cal = (...e) => ['BEGIN:VCALENDAR', 'VERSION:2.0', ...e, 'END:VCALENDAR'].join('\r\n');

console.log('\n=== 1. A calendar that drips bytes is cut off at the deadline ===');
const drip = createServer((q, r) => {
  r.writeHead(200, { 'Content-Type': 'text/calendar' });
  const iv = setInterval(() => { if (r.destroyed) return clearInterval(iv); r.write('x'); }, 300);
  r.on('close', () => clearInterval(iv));
});
await listen(drip, 9361);
const t0 = Date.now();
let timedOut = false;
try { await pinnedRequest('http://127.0.0.1:9361/', { addresses: [{ address: '127.0.0.1' }], timeoutMs: 1000 }); }
catch (e) { timedOut = e.name === 'TimeoutError'; }
const took = Date.now() - t0;
t('the request gives up at its deadline even while bytes keep coming', timedOut && took < 2000, `${took} ms`);
drip.close();

console.log('\n=== 2. Connecteam: a network error in a later batch keeps the earlier one ===');
let calls = 0;
const flaky = async (url, init) => {
  calls++;
  if (calls === 2) throw new Error('socket hang up');
  const body = JSON.parse(init.body);
  return { ok: true, status: 200, text: async () => JSON.stringify({ data: { shifts: body.map((s, i) => ({ ...s, id: `b${calls}-${i}` })) } }) };
};
const many = Array.from({ length: 501 }, (_, i) => ({ id: `d:${i}`, doorId: 'd', door: 'Loft', date: D(1 + (i % 20)), from: '11:00', to: '15:00', kind: 'flex' }));
const pr = await pushShifts(many, { schedulerId: 1, apiKey: 'k', baseUrl: 'http://unused', timezone: 'America/New_York' }, { fetchImpl: flaky });
t('the failure is reported, not thrown', pr.ok === false && /reach Connecteam/.test(pr.problems[0] || ''), pr.problems?.[0]);
t('the 500 shifts already accepted are counted', pr.sent === 500 && pr.ids.filter(Boolean).length === 500, `sent=${pr.sent}`);

console.log('\n=== 3. Webhook retries: an unreachable app, and payloads that are no longer true ===');
const DIR = mkdtempSync(join(tmpdir(), 'tb-audit-'));
const CFG = join(DIR, 'config.json'), STORE = join(DIR, 'store.json');
let feed = cal(ev(D(3), D(6), 'r1'), ev(D(9), D(11), 'r2'));
const icalSrv = createServer((q, r) => { r.writeHead(200, { 'Content-Type': 'text/calendar' }); r.end(feed); });
await listen(icalSrv, 9362);
const hooks = [];
const hookSrv = createServer((q, r) => { let b = ''; q.on('data', c => b += c); q.on('end', () => { hooks.push(JSON.parse(b)); r.writeHead(200); r.end('{}'); }); });
await listen(hookSrv, 9363);
const ctPuts = [];
const ctSrv = createServer((q, r) => {
  let b = ''; q.on('data', c => b += c);
  q.on('end', () => {
    const body = JSON.parse(b || '[]');
    if (q.method === 'PUT') ctPuts.push(body);
    const shifts = q.method === 'POST' ? body.map((s, i) => ({ ...s, id: `c${Date.now()}${i}` })) : body;
    r.writeHead(200, { 'Content-Type': 'application/json' }); r.end(JSON.stringify({ data: { shifts } }));
  });
});
await listen(ctSrv, 9364);

const config = (hookPort, userIds = [111]) => ({
  timezone: 'America/New_York', pollMinutes: 30,
  doors: [{ id: 'p1', name: 'Loft', ical: 'http://localhost:9362/p1.ics', who: 'Rosa M.', cleaner: 'Rosa M.', minutes: 120, checkout: '11:00', checkin: '15:00' }],
  zapier: { url: `http://localhost:${hookPort}/hook`, on: true, secret: 's', events: ['cleaning.added', 'cleaning.cancelled', 'cleaning.changed'] },
  connecteam: { schedulerId: 7, apiKey: 'k', baseUrl: 'http://localhost:9364', timezone: 'America/New_York', horizonDays: 30, userIdByDoor: { p1: userIds } },
});
writeFileSync(CFG, JSON.stringify(config(9363)));
const run = async () => (await pexec('node', [HERE + 'server.js', '--once', '--config', CFG, '--store', STORE], {
  encoding: 'utf8', env: { ...process.env, TB_TEST_ALLOW_LOOPBACK_ICAL: '1', SQL_HOST: '', DATABASE_URL: '' } })).stdout;
const readStore = () => JSON.parse(readFileSync(STORE, 'utf8'));
await run(); // baseline

const past = new Date(Date.now() - 1000).toISOString();
const st = readStore();
const job = id => ({ event: 'cleaning.added', turnover_id: `p1:${id}`, property: 'Loft', date: D(id === 'r1' ? 6 : 11) });
st.retryQueue = [
  { kind: 'hook', payload: job('r1'), property: 'Loft', date: D(6), attempts: 0, nextAt: past },
  { kind: 'hook', payload: { ...job('r2'), date: D(25) }, property: 'Loft', date: D(25), attempts: 0, nextAt: past }, // that date no longer stands
  { kind: 'hook', payload: { event: 'cleaning.cancelled', turnover_id: 'p1:r2', property: 'Loft', date: D(11) }, property: 'Loft', date: D(11), attempts: 0, nextAt: past }, // r2 is still booked
];
writeFileSync(STORE, JSON.stringify(st));
await run();
t('a due retry that is still true is sent', hooks.some(h => h.turnover_id === 'p1:r1'));
t('an "added" for a date that no longer stands is dropped', !hooks.some(h => h.date === D(25)));
t('a "cancelled" for a booking that is still there is dropped', !hooks.some(h => h.event === 'cleaning.cancelled'));
t('the queue is empty afterwards', (readStore().retryQueue || []).length === 0);

// Zapier unreachable: one try, the rest wait for the next round instead of each timing out.
writeFileSync(CFG, JSON.stringify(config(9369)));
const st2 = readStore();
st2.retryQueue = Array.from({ length: 30 }, (_, i) => ({ kind: 'hook',
  payload: { event: 'cleaning.added', turnover_id: '', property: 'Loft', date: D(6), n: i }, property: 'Loft', date: D(6), attempts: 0, nextAt: past }));
const triesBefore = (st2.zapierLog || []).filter(e => e.retry).length;
writeFileSync(STORE, JSON.stringify(st2));
await run();
const after = readStore();
const tries = (after.zapierLog || []).filter(e => e.retry).length - triesBefore;
t('only one retry is tried while the app is unreachable', tries === 1, `tries=${tries}`);
t('none of the others is lost', (after.retryQueue || []).length === 30);
t('the others are pushed back, not counted as failed tries',
  after.retryQueue.filter(i => i.attempts === 0).length === 29 && after.retryQueue.every(i => Date.parse(i.nextAt) > Date.now()));

console.log('\n=== 4. Connecteam: a new cleaner on the property updates the shifts ===');
writeFileSync(CFG, JSON.stringify(config(9363, [222])));
await run();
const assigned = ctPuts.flat();
t('the existing shifts are updated with the new cleaner', assigned.length === 2 && assigned.every(s => s.assignedUserIds?.[0] === 222),
  JSON.stringify(assigned.map(s => s.assignedUserIds)));
await run();
t('and only once', ctPuts.flat().length === 2);
for (const s of [icalSrv, hookSrv, ctSrv]) s.close();
rmSync(DIR, { recursive: true, force: true });

console.log('\n=== 5. Cleaner links and the board ===');
const DATA = mkdtempSync(join(tmpdir(), 'tb-audit-srv-'));
feed = cal(ev(D(2), D(4), 'a1'), ev(D(5), D(7), 'b1'));
const feeds = createServer((q, r) => { r.writeHead(200, { 'Content-Type': 'text/calendar' }); r.end(feed); });
await listen(feeds, 9365);
const PORT = 9366, B = `http://localhost:${PORT}`;
const srv = spawn('node', [HERE + 'server.js'], { stdio: 'ignore', env: { ...process.env, PORT: String(PORT), DATA_DIR: DATA,
  ADMIN_PASSWORD: 'audit-pw-77', SESSION_SECRET: 'audit-secret', TB_TEST_ALLOW_LOOPBACK_ICAL: '1', SQL_HOST: '', DATABASE_URL: '',
  RESEND_API_KEY: '', SENDGRID_API_KEY: '' } });
for (let i = 0; i < 60; i++) { try { if ((await fetch(B + '/api/state')).status) break; } catch {} await sleep(200); }
const post = (p, body, h = {}) => fetch(B + p, { method: 'POST', headers: { 'Content-Type': 'application/json', ...h }, body: JSON.stringify(body) });
const H = { Cookie: ((await post('/api/login', { password: 'audit-pw-77' })).headers.get('set-cookie') || '').split(';')[0] };
for (const name of ['Ann', 'Ben']) await post('/api/setup/cleaner', { name, email: `${name.toLowerCase()}@example.com`, channels: ['email'] }, H);
await post('/api/setup/property', { name: 'Ann Place', ical: 'http://localhost:9365/a.ics', who: 'Ann', cleaner: 'Ann', minutes: 90 }, H);
await post('/api/setup/property', { name: 'Ben Place', ical: 'http://localhost:9365/b.ics', who: 'Ben', cleaner: 'Ben', minutes: 90 }, H);
await post('/api/poll', {}, H);
const state = await (await fetch(B + '/api/state', { headers: H })).json();
const setup = await (await fetch(B + '/api/setup', { headers: H })).json();
const tok = n => (setup.cleaners || state.cleaners || []).find(c => c.name === n)?.link?.split('/c/')[1]
  || (setup.cleaners || []).find(c => c.name === n)?.token;
const annTok = tok('Ann'), benTok = tok('Ben');
const annDoor = state.doors.find(d => d.name === 'Ann Place'), benDoor = state.doors.find(d => d.name === 'Ben Place');
const annJob = state.jobs.find(j => j.doorId === annDoor?.id);
t('test setup: two cleaners with links and jobs', annTok && benTok && annJob, JSON.stringify({ annTok: !!annTok, benTok: !!benTok, annJob: !!annJob }));

const keys = Object.keys(state.notifications?.notified || {});
t('the board never shows a cleaner link token', !keys.some(k => k.includes(annTok) || k.includes(benTok)), keys.join(','));

const steal = await post(`/api/c/${benTok}/complete`, { doorId: benDoor.id, jobId: annJob.id });
t("a cleaner can't mark another property's cleaning done", steal.status === 403, `status=${steal.status}`);
const made = await post(`/api/c/${benTok}/complete`, { doorId: benDoor.id, jobId: 'b:made-up' });
t('a made-up cleaning is refused', made.status === 403, `status=${made.status}`);
const own = await post(`/api/c/${annTok}/complete`, { doorId: annDoor.id, jobId: annJob.id });
t('a cleaner can still mark their own cleaning done', own.status === 200);
const undo = await post(`/api/c/${benTok}/complete`, { doorId: benDoor.id, jobId: annJob.id, completed: false });
t("a cleaner can't undo another cleaner's completion", undo.status === 403);
const still = await (await fetch(B + '/api/state', { headers: H })).json();
t('the completion is still there', JSON.stringify(still).includes(annJob.id) && (still.completions?.[annJob.id] || Object.values(still.completions || {}).some(c => c.jobId === annJob.id)));

const pm = await (await post('/api/setup/general', { pollMinutes: 50000 }, H)).json();
t('a huge check interval is capped at a day', pm.pollMinutes === 1440, `pollMinutes=${pm.pollMinutes}`);

srv.kill(); feeds.close();
rmSync(DATA, { recursive: true, force: true });
console.log(`\n${fail === 0 ? 'ALL AUDIT-FIX CHECKS PASSED' : fail + ' CHECK(S) FAILED'}\n`);
process.exit(fail ? 1 : 0);
