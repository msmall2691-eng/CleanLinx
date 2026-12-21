/* Checks for the low-severity fixes: request bodies, field checks, partial edits,
   previews that sent nothing, Twilio opt-outs, signed webhooks with a timestamp,
   and one calendar check at a time per workspace. */
import { createServer } from 'node:http';
import { createHmac } from 'node:crypto';
import { mkdtempSync, readFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { spawn } from 'node:child_process';
import { sendSms, sendEmail } from './notify.js';
import { deliverHook } from './zapier.js';

let fail = 0;
const t = (n, c, x = '') => { console.log(c ? '  ok  ' : '  FAIL', n, x); if (!c) fail++; };
const sleep = ms => new Promise(r => setTimeout(r, ms));
const listen = (srv, port) => new Promise(r => srv.listen(port, '127.0.0.1', r));
const HERE = new URL('.', import.meta.url).pathname;
const D = n => new Date(Date.now() + n * 864e5).toISOString().slice(0, 10);
const ev = (a, b, uid) => ['BEGIN:VEVENT', `DTSTART;VALUE=DATE:${a.replace(/-/g, '')}`,
  `DTEND;VALUE=DATE:${b.replace(/-/g, '')}`, `UID:${uid}`, 'SUMMARY:Reserved', 'END:VEVENT'].join('\r\n');
const cal = (...e) => ['BEGIN:VCALENDAR', 'VERSION:2.0', ...e, 'END:VCALENDAR'].join('\r\n');

console.log('\n=== 1. Twilio 21610 is an opt-out, not a failure ===');
const smsEnv = { TWILIO_ACCOUNT_SID: 'AC1', TWILIO_AUTH_TOKEN: 'tw', TWILIO_FROM_NUMBER: '+15550009999' };
const twilio21610 = async () => ({ ok: false, status: 400, text: async () => JSON.stringify({ code: 21610, message: 'Attempt to send to unsubscribed recipient' }) });
const s1 = await sendSms({ to: '+15551112222', body: 'hi' }, { env: smsEnv, fetchImpl: twilio21610 });
t('21610 comes back as blocked and opted out', s1.status === 'blocked' && s1.optedOut === true, JSON.stringify(s1));
const twilio500 = async () => ({ ok: false, status: 500, text: async () => '{"code":20500}' });
const s2 = await sendSms({ to: '+15551112222', body: 'hi' }, { env: smsEnv, fetchImpl: twilio500 });
t('other Twilio errors are still failures', s2.status === 'failed' && !s2.optedOut);

console.log('\n=== 2. Email previews and the Idempotency-Key ===');
const none = await sendEmail({ to: 'a@example.com', subject: 's', text: 't', html: 'h' }, { env: {} });
t('with no provider the email is a preview marked as not sent', none.status === 'preview' && none.unconfigured === true);
const dry = await sendEmail({ to: 'a@example.com', subject: 's', text: 't', html: 'h' },
  { env: { RESEND_API_KEY: 'k', NOTIFY_EMAIL_FROM: 'x@example.com' }, dryRun: true });
t('a dry run is a preview but not "unconfigured"', dry.status === 'preview' && !dry.unconfigured);
let seenHeaders = null;
await sendEmail({ to: 'a@example.com', subject: 's', text: 't', html: 'h' }, {
  env: { RESEND_API_KEY: 'k', NOTIFY_EMAIL_FROM: 'x@example.com' }, idempotencyKey: 'tb-abc:email',
  fetchImpl: async (u, init) => { seenHeaders = init.headers; return { ok: true, status: 200, text: async () => '{"id":"1"}' }; } });
t('Resend gets the Idempotency-Key header', seenHeaders?.['Idempotency-Key'] === 'tb-abc:email', JSON.stringify(seenHeaders));

console.log('\n=== 3. Webhooks carry a timestamp and a signature over it ===');
let hookReq = null;
const nowMs = Date.UTC(2027, 0, 1, 12, 0, 0);
const hr = await deliverHook({ url: 'https://hooks.example.com/x', secret: 'sek' }, { event: 'test', a: 1 }, {
  nowMs, lookupFn: async () => [{ address: '93.184.216.34', family: 4 }],
  fetchImpl: async (u, init) => { hookReq = init; return { ok: true, status: 200, text: async () => '' }; } });
const h = hookReq?.headers || {};
const ts = String(nowMs / 1000);
const wantV2 = `t=${ts},v2=` + createHmac('sha256', 'sek').update(`${ts}.${hookReq?.body}`).digest('hex');
t('delivery succeeded', hr.ok, JSON.stringify(hr));
t('X-TurnBoard-Timestamp is the send time in seconds', h['X-TurnBoard-Timestamp'] === ts, h['X-TurnBoard-Timestamp']);
t('X-TurnBoard-Signature-V2 signs timestamp + body', h['X-TurnBoard-Signature-V2'] === wantV2);
t('the older body-only signature is still sent', h['X-TurnBoard-Signature'] === 'sha256=' + createHmac('sha256', 'sek').update(hookReq.body).digest('hex'));

console.log('\n=== 4. Server: bodies, field checks, partial edits, previews, one poll at a time ===');
let inFlight = 0, maxInFlight = 0, feedHits = 0, slowMs = 0;
let feed = cal(ev(D(2), D(5), 'u1'), ev(D(5), D(8), 'u2'));
const feeds = createServer(async (q, r) => {
  feedHits++; inFlight++; maxInFlight = Math.max(maxInFlight, inFlight);
  if (slowMs) await sleep(slowMs);
  inFlight--;
  r.writeHead(200, { 'Content-Type': 'text/calendar' }); r.end(feed);
});
await listen(feeds, 9592);

const DATA = mkdtempSync(join(tmpdir(), 'tb-low-'));
const PORT = 9593, B = `http://127.0.0.1:${PORT}`, PW = 'low-fixes-pw-1';
const srv = spawn(process.execPath, [HERE + 'server.js'], {
  stdio: ['ignore', 'pipe', 'pipe'],
  env: { ...process.env, PORT: String(PORT), HOST: '127.0.0.1', DATA_DIR: DATA, ADMIN_PASSWORD: PW, SESSION_SECRET: 'low-secret',
    TB_TEST_ALLOW_LOOPBACK_ICAL: '1', SQL_HOST: '', DATABASE_URL: '', POLL_MS: '600000',
    RESEND_API_KEY: '', SENDGRID_API_KEY: '', TWILIO_ACCOUNT_SID: '' },
});
let logs = ''; srv.stdout.on('data', d => logs += d); srv.stderr.on('data', d => logs += d);
for (let i = 0; i < 60; i++) { try { if ((await fetch(B + '/api/state')).status) break; } catch {} await sleep(150); }

try {
  const lr = await fetch(B + '/api/login', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ password: PW }) });
  const H = { Cookie: (lr.headers.get('set-cookie') || '').split(';')[0] };
  const raw = (p, body, extra = {}) => fetch(B + p, { method: 'POST', headers: { 'Content-Type': 'application/json', ...H, ...extra }, body });
  const post = async (p, body) => { const r = await raw(p, JSON.stringify(body)); let j = null; try { j = await r.json(); } catch {} return { status: r.status, j }; };

  // Bodies
  const bad = await raw('/api/setup/cleaner', '{"name": "Rosa"');
  t('bad JSON is answered 400, not read as {}', bad.status === 400, bad.status);
  const arr = await raw('/api/setup/cleaner', '["Rosa"]');
  t('a JSON array body is answered 400', arr.status === 400, arr.status);
  const big = await raw('/api/setup/cleaner', JSON.stringify({ name: 'x'.repeat(3 * 1024 * 1024) })).catch(e => ({ status: 'error ' + e.message }));
  t('a body that is too large is answered 413', big.status === 413, big.status);

  // Cleaner names
  t('a cleaner name that is an object is refused', (await post('/api/setup/cleaner', { name: { a: 1 } })).status === 400);
  t('a 5,000-character cleaner name is refused', (await post('/api/setup/cleaner', { name: 'R'.repeat(5000) })).status === 400);
  t('a normal cleaner is saved', (await post('/api/setup/cleaner', { name: 'Rosa M.' })).status === 200);

  // Property fields
  const base = { name: 'Loft', ical: 'http://localhost:9592/loft.ics', cleaner: 'Rosa M.' };
  t('checkout 99:99 is refused', (await post('/api/setup/property', { ...base, checkout: '99:99' })).status === 400);
  t('checkin "abc" is refused', (await post('/api/setup/property', { ...base, checkin: 'abc' })).status === 400);
  t('1e9 cleaning minutes is refused', (await post('/api/setup/property', { ...base, minutes: 1e9 })).status === 400);
  t('a 5,000-character property name is refused', (await post('/api/setup/property', { ...base, name: 'L'.repeat(5000) })).status === 400);
  t('a property name that is an object is refused', (await post('/api/setup/property', { ...base, name: { a: 1 } })).status === 400);
  const made = await post('/api/setup/property', { ...base, minutes: 90, checkout: '10:00', checkin: '16:00' });
  t('a good property is saved', made.status === 200, JSON.stringify(made.j));
  const id = made.j?.property?.id;

  // A partial edit keeps the other fields
  const ren = await post('/api/setup/property', { id, name: 'Loft Upstairs' });
  const p = ren.j?.property || {};
  t('a rename alone is saved', ren.status === 200 && p.name === 'Loft Upstairs', JSON.stringify(ren.j));
  t('a rename keeps minutes, times and cleaner', p.minutes === 90 && p.checkout === '10:00' && p.checkin === '16:00' && p.cleaner === 'Rosa M.',
    JSON.stringify({ m: p.minutes, co: p.checkout, ci: p.checkin, c: p.cleaner }));
  const unassign = await post('/api/setup/property', { id, cleaner: '' });
  t('sending an empty cleaner still unassigns', unassign.status === 200 && !unassign.j?.property?.cleaner, JSON.stringify(unassign.j?.property?.cleaner));

  // Dates in stay keys
  t('a block key with month 13 is refused', (await post('/api/setup/property/block', { id, key: `2027-13-45_${D(5)}`, kind: 'guest' })).status === 400);
  t('a guest-count key with day 31 in a 30-day month is refused', (await post('/api/setup/property/guests', { id, key: '2027-04-31_2027-05-02', count: 2 })).status === 400);
  t('a real block key is accepted', (await post('/api/setup/property/block', { id, key: `${D(2)}_${D(5)}`, kind: 'owner' })).status === 200);

  // __proto__ as a door id
  const proto = await post('/api/linen', { doorId: '__proto__', status: 'clean' });
  t('__proto__ as a linen door is a 404, not a 500', proto.status === 404, proto.status);

  // Previews with no provider are not counted as sent
  const rosa = await post('/api/setup/cleaner/update', { originalName: 'Rosa M.', name: 'Rosa M.', email: 'rosa@example.com', channels: ['email'] });
  await post('/api/setup/property', { id, cleaner: 'Rosa M.' });
  const intro = await post('/api/setup/property', { id, cleaner: '' }).then(() => post('/api/setup/property', { id, cleaner: 'Rosa M.' }));
  t('Rosa can be emailed', rosa.status === 200, JSON.stringify(rosa.j));
  t('the host is told nothing went out', /no email or text service is set up/.test(intro.j?.introNote || ''), intro.j?.introNote);
  const store = JSON.parse(readFileSync(join(DATA, 'store.json'), 'utf8'));
  const marked = Object.keys(store.notified || {}).filter(k => /:(email|sms)/.test(k));
  t('with no email or SMS provider, no cleaning is marked as alerted', marked.length === 0, JSON.stringify(marked));

  // One poll at a time
  slowMs = 400; maxInFlight = 0; feedHits = 0;
  const polls = await Promise.all([1, 2, 3].map(() => raw('/api/poll', '{}')));
  t('three Sync-now requests all answer', polls.every(r => r.status === 200), polls.map(r => r.status).join('/'));
  t('the calendar is never read by two checks at once', maxInFlight === 1, `max in flight ${maxInFlight}`);
  t('a check waiting to run is joined, not queued again', feedHits === 2, `${feedHits} reads`);
  slowMs = 0;

  // Internal errors don't leak their text
  t('the server stayed up', (await fetch(B + '/api/state', { headers: H })).status === 200);
} finally {
  srv.kill();
  feeds.close();
}

console.log(`\n${fail === 0 ? 'ALL LOW-SEVERITY CHECKS PASSED' : fail + ' CHECK(S) FAILED'}\n`);
if (fail) console.log(logs.slice(-3000));
process.exit(fail ? 1 : 0);
