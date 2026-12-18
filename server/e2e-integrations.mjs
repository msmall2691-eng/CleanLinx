/* Integrations end-to-end: Zapier-style webhooks and Connecteam settings.
   - a new and a cancelled booking each send one signed webhook
   - the settings endpoints never hand back the API key, the full hook link or the signing key
     (except the signing key once, in the answer to the save that made it)
   - unsafe hook links are refused, redirects are not followed, failures are logged */
import { createServer } from 'node:http';
import { spawn, execFile } from 'node:child_process';
import { promisify } from 'node:util';
import { createHmac } from 'node:crypto';
import { mkdtempSync, writeFileSync, readFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
const pexec = promisify(execFile);

let fail = 0;
const t = (n, c, x = '') => { console.log(c ? '  ok  ' : '  FAIL', n, x); if (!c) fail++ };
const HERE = new URL('.', import.meta.url).pathname;
const DIR = mkdtempSync(join(tmpdir(), 'tb-integ-'));
const CFG = join(DIR, 'config.json'), STORE = join(DIR, 'store.json');
const ENV = { ...process.env, TB_TEST_ALLOW_LOOPBACK_ICAL: '1', SQL_HOST: '' };

/* ---- fake Airbnb ---- */
const ev = (a, b, uid) => ['BEGIN:VEVENT', `DTSTART;VALUE=DATE:${a.replace(/-/g,'')}`,
  `DTEND;VALUE=DATE:${b.replace(/-/g,'')}`, `UID:${uid}`, 'SUMMARY:Reserved', 'END:VEVENT'].join('\r\n');
const cal = (...e) => ['BEGIN:VCALENDAR','VERSION:2.0',...e,'END:VCALENDAR'].join('\r\n');
const D = n => new Date(Date.now() + n * 864e5).toISOString().slice(0, 10);
let feedA = cal(ev(D(2), D(6), 'a-1'));
let feedB = cal(ev(D(3), D(8), 'b-1'));
const ical = createServer((req, res) => {
  res.writeHead(200, { 'Content-Type': 'text/calendar' });
  res.end(req.url.includes('doorA') ? feedA : feedB);
}).listen(8881);

/* ---- fake Zapier catch hook ---- */
const hooks = [];
let hookMode = 'ok';
const zap = createServer((req, res) => {
  let body = ''; req.on('data', c => body += c);
  req.on('end', () => {
    hooks.push({ url: req.url, headers: req.headers, raw: body, body: JSON.parse(body || '{}') });
    if (hookMode === 'fail') { res.writeHead(500); return res.end('nope') }
    if (hookMode === 'redirect') { res.writeHead(302, { Location: 'http://127.0.0.1:8883/elsewhere' }); return res.end() }
    res.writeHead(200, { 'Content-Type': 'application/json' }); res.end('{"status":"success"}');
  });
}).listen(8882);

/* ---- fake Connecteam ---- */
const shifts = [];
const ct = createServer((req, res) => {
  let body = ''; req.on('data', c => body += c);
  req.on('end', () => { shifts.push(...JSON.parse(body || '[]'));
    res.writeHead(200, { 'Content-Type': 'application/json' }); res.end('{"data":{}}') });
}).listen(8884);

const SECRET = 'zap-secret-for-tests';
writeFileSync(CFG, JSON.stringify({
  timezone: 'America/New_York', pollMinutes: 30,
  doors: [
    { id: 'doorA', name: 'Harbor Loft', ical: 'http://127.0.0.1:8881/doorA.ics', cleaner: 'Rosa M.', minutes: 120, checkout: '11:00', checkin: '15:00' },
    { id: 'doorB', name: 'Pine Cabin',  ical: 'http://127.0.0.1:8881/doorB.ics', cleaner: 'Jen K.',  minutes: 90,  checkout: '10:00', checkin: '16:00' },
  ],
  zapier: { url: 'http://127.0.0.1:8882/hooks/catch/123/abcd', secret: SECRET, events: ['cleaning.added', 'cleaning.cancelled'] },
}, null, 2));

const once = async () => (await pexec('node', [HERE + 'server.js', '--once', '--config', CFG, '--store', STORE],
  { encoding: 'utf8', env: ENV })).stdout;
const readStore = () => JSON.parse(readFileSync(STORE, 'utf8'));

console.log('\n=== 1. first check sends nothing ===');
await once();
t('no webhooks on the first check', hooks.length === 0, `(got ${hooks.length})`);

console.log('\n=== 2. a new booking and a cancellation ===');
feedA = cal(ev(D(2), D(6), 'a-1'), ev(D(9), D(12), 'a-2'));
feedB = cal();
await once();
const added = hooks.filter(h => h.body.event === 'cleaning.added');
const gone = hooks.filter(h => h.body.event === 'cleaning.cancelled');
t('one cleaning.added', added.length === 1, JSON.stringify(hooks.map(h => h.body.event)));
t('one cleaning.cancelled', gone.length === 1);
const a = added[0]?.body || {};
t('added carries the property', a.property === 'Harbor Loft' && a.property_id === 'doorA');
t('added carries the cleaner and date', a.cleaner === 'Rosa M.' && a.date === D(12), JSON.stringify(a));
t('added carries the cleaning window', /^\d\d:\d\d$/.test(a.window_start || '') && /^\d\d:\d\d$/.test(a.window_end || ''));
t('fields are flat (no nested objects)', Object.values(a).every(v => v === null || typeof v !== 'object'));
const c = gone[0]?.body || {};
t('cancelled names the old cleaning', c.property === 'Pine Cabin' && c.cleaner === 'Jen K.' && c.date === D(8), JSON.stringify(c));
const h0 = added[0];
t('event header sent', h0?.headers['x-turnboard-event'] === 'cleaning.added');
t('signature checks out', h0?.headers['x-turnboard-signature'] ===
  'sha256=' + createHmac('sha256', SECRET).update(h0.raw).digest('hex'));
const log1 = readStore().zapierLog || [];
t('deliveries are logged', log1.length === 2 && log1.every(l => l.ok));

console.log('\n=== 3. nothing new, nothing sent ===');
const n0 = hooks.length;
await once();
t('a quiet check sends no webhooks', hooks.length === n0);

console.log('\n=== 4. a past booking cancelled sends nothing ===');
// only upcoming cleanings matter to a Zap
feedA = cal(ev(D(-10), D(-6), 'old-1'), ev(D(2), D(6), 'a-1'), ev(D(9), D(12), 'a-2'));
await once();
feedA = cal(ev(D(2), D(6), 'a-1'), ev(D(9), D(12), 'a-2'));
const n1 = hooks.length;
await once();
t('no webhook for a cleaning in the past', hooks.length === n1, JSON.stringify(hooks.slice(n1).map(h => h.body)));

console.log('\n=== 4b. a dry run sends nothing ===');
const dry = async () => (await pexec('node', [HERE + 'server.js', '--once', '--dry-run', '--config', CFG, '--store', STORE],
  { encoding: 'utf8', env: ENV })).stdout;
const n2 = hooks.length;
feedA = cal(ev(D(2), D(6), 'a-1'), ev(D(9), D(12), 'a-2'), ev(D(14), D(17), 'a-3'));
await dry();
feedA = cal(ev(D(2), D(6), 'a-1'), ev(D(9), D(12), 'a-2'));
await dry();
t('no webhooks in a dry run', hooks.length === n2, JSON.stringify(hooks.slice(n2).map(h => h.body.event)));

console.log('\n=== 5. settings over the wire ===');
const cfg = JSON.parse(readFileSync(CFG, 'utf8'));
cfg.connecteam = { schedulerId: 777, apiKey: 'ct-key-never-shown', baseUrl: 'http://127.0.0.1:8884', timezone: 'America/New_York' };
writeFileSync(CFG, JSON.stringify(cfg, null, 2));
const PORT = 8885, B = `http://127.0.0.1:${PORT}`, PW = 'integ-pw-77';
const srv = spawn('node', [HERE + 'server.js', '--port', String(PORT), '--config', CFG, '--store', STORE],
  { stdio: 'ignore', env: { ...ENV, ADMIN_PASSWORD: PW, SESSION_SECRET: 'fixed' } });
try {
  for (let i = 0; i < 60; i++) { try { if ((await fetch(B + '/api/state')).ok) break } catch {} await new Promise(r => setTimeout(r, 200)) }
  const get = (p, h = {}) => fetch(B + p, { headers: h });
  const post = (p, body, h = {}) => fetch(B + p, { method: 'POST', headers: { 'Content-Type': 'application/json', ...h }, body: JSON.stringify(body || {}) });

  t('integrations need a sign-in', (await get('/api/setup/integrations')).status === 401);
  t('zapier settings need a sign-in', (await post('/api/setup/zapier', { url: 'https://hooks.zapier.com/x' })).status === 401);
  const lr = await post('/api/login', { password: PW });
  const H = { Cookie: (lr.headers.get('set-cookie') || '').split(';')[0] };

  let r = await get('/api/setup/integrations', H);
  let j = await r.json();
  let raw = JSON.stringify(j);
  t('integrations load', r.status === 200 && j.connecteam && j.zapier);
  t('Connecteam key is never sent back', j.connecteam.hasKey === true && !raw.includes('ct-key-never-shown'));
  t('full hook link is never sent back', j.zapier.saved && !raw.includes('/hooks/catch/123/abcd') && j.zapier.urlHint.endsWith('abcd'));
  t('signing key is not sent back on load', j.zapier.secret === null && !raw.includes(SECRET));
  t('both properties listed', j.properties.length === 2 && j.properties[0].cleaner === 'Rosa M.');
  t('recent deliveries listed', j.zapier.log.length >= 2);

  console.log('\n--- Connecteam settings ---');
  r = await post('/api/setup/connecteam', { schedulerId: '777', userIdByDoor: { doorA: '111, 222, x', doorB: '', nope: '5' }, autoSync: true }, H);
  j = await r.json();
  t('Connecteam saved', r.status === 200 && j.ok);
  t('user IDs cleaned up', JSON.stringify(j.integrations.connecteam.userIdByDoor) === '{"doorA":[111,222]}', JSON.stringify(j.integrations.connecteam.userIdByDoor));
  t('automatic sending saved', j.integrations.connecteam.autoSync === true);
  t('saving keeps the key', j.integrations.connecteam.hasKey === true && !JSON.stringify(j).includes('ct-key-never-shown'));
  r = await post('/api/sync', { dryRun: true }, H); j = await r.json();
  t('check without sending sends nothing', j.ok && j.dryRun && shifts.length === 0 && j.attempted >= 1, JSON.stringify({ ok: j.ok, attempted: j.attempted, shifts: shifts.length }));
  r = await post('/api/sync', {}, H); j = await r.json();
  t('send now pushes shifts', j.ok && shifts.length === j.attempted && shifts.length >= 1);
  t('mapped property is assigned', shifts.some(s => (s.assignedUserIds || []).join() === '111,222' && s.isPublished));
  j = await (await get('/api/setup/integrations', H)).json();
  t('last send recorded', j.connecteam.lastSync?.ok === true && j.connecteam.sentCount >= 1);

  console.log('\n--- Zapier settings ---');
  for (const [name, url] of [['plain http', 'http://hooks.zapier.com/x'], ['not a link', 'hello'],
      ['private network', 'https://10.0.0.5/hook'], ['metadata address', 'https://169.254.169.254/latest'], ['ftp', 'ftp://example.com/x']]) {
    r = await post('/api/setup/zapier', { url }, H);
    t(`refuses ${name}`, r.status === 400, String(r.status));
  }
  r = await post('/api/setup/zapier', { url: 'http://127.0.0.1:8882/hooks/catch/999/wxyz', events: ['cleaning.added', 'bogus'] }, H);
  j = await r.json();
  t('new link saved', r.status === 200 && j.integrations.zapier.urlHint.endsWith('wxyz'));
  t('unknown events dropped', JSON.stringify(j.integrations.zapier.events) === '["cleaning.added"]');
  t('signing key shown in the save answer', j.integrations.zapier.secret === SECRET);
  j = await (await get('/api/setup/integrations', H)).json();
  t('and not on the next load', j.zapier.secret === null);

  const n2 = hooks.length;
  r = await post('/api/setup/zapier/test', {}, H); j = await r.json();
  const th = hooks[hooks.length - 1];
  t('test sent', r.status === 200 && hooks.length === n2 + 1 && th.body.event === 'test', String(r.status));
  t('test went to the new link', th.url === '/hooks/catch/999/wxyz');
  t('test is signed', th.headers['x-turnboard-signature'] === 'sha256=' + createHmac('sha256', SECRET).update(th.raw).digest('hex'));

  hookMode = 'fail';
  r = await post('/api/setup/zapier/test', {}, H); j = await r.json();
  t('a failing app is reported, not retried as a server error', r.status === 400 && /HTTP 500/.test(j.error), j.error);
  hookMode = 'redirect';
  const n3 = hooks.length;
  r = await post('/api/setup/zapier/test', {}, H); j = await r.json();
  t('redirects are not followed', r.status === 400 && /redirected/.test(j.error) && hooks.length === n3 + 1);
  hookMode = 'ok';
  j = await (await get('/api/setup/integrations', H)).json();
  t('failures are logged', j.zapier.log.slice(0, 2).every(l => !l.ok));

  r = await post('/api/setup/zapier', { regenerate: true }, H); j = await r.json();
  t('new signing key made', j.integrations.zapier.secret && j.integrations.zapier.secret !== SECRET);
  r = await post('/api/setup/zapier', { on: false }, H); j = await r.json();
  t('can pause', j.integrations.zapier.on === false && j.integrations.zapier.saved === true);
  r = await post('/api/setup/zapier', { remove: true }, H); j = await r.json();
  t('can remove', j.integrations.zapier.saved === false && j.integrations.zapier.log.length === 0);
  t('test needs a link after removal', (await post('/api/setup/zapier/test', {}, H)).status === 400);
} finally {
  srv.kill();
  for (const s of [ical, zap, ct]) s.close();
}

console.log(fail ? `\n${fail} CHECK(S) FAILED` : '\nALL INTEGRATION CHECKS PASSED');
process.exit(fail ? 1 : 0);
