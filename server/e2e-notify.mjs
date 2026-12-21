/* End-to-end tests for automated cleaner Email & SMS turnover notifications. */
import { createServer } from 'node:http';
import { spawn } from 'node:child_process';
import { mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import {
  isValidEmail,
  normalizePhone,
  formatTurnoverEmail,
  formatTurnoverSms,
  dispatchTurnoverNotification,
} from './notify.js';

let fail = 0;
const t = (n, c, x = '') => { console.log(c ? '  ok  ' : '  FAIL', n, x); if (!c) fail++; };

console.log('\n=== 1. Contact validation & formatting ===');
t('valid email accepted', isValidEmail('rosa.m@example.com'));
t('rejects header injection email', !isValidEmail('rosa@example.com\r\nBcc:evil@example.com'));
t('rejects malformed email', !isValidEmail('not-an-email'));
t('normalizes E.164 phone', normalizePhone('+1 (555) 234-5678') === '+15552345678');
t('rejects phone without country code', normalizePhone('555-234-5678') === null);

const sampleJob = {
  id: 'harbour:hs-2', doorId: 'harbour', door: 'Harbour Studio', who: 'Rosa M.',
  date: '2026-12-20', kind: 'sameday', slack: 0, minutes: 120, from: '11:00', to: '15:00',
  linen: { status: 'offsite', where: 'Soap & Suds on 4th', note: '2 bags' },
  linenPick: 'Soap & Suds on 4th', linenStuck: false,
};
const em = formatTurnoverEmail(sampleJob, { cleanerName: 'Rosa M.', cleanerUrl: 'https://turns.example.com/c/tok123' });
t('email subject flags same-day turn', em.subject.includes('Same-Day') && em.subject.includes('Harbour Studio'));
t('email includes linen pickup note', em.text.includes('Soap & Suds on 4th') && em.html.includes('Soap &amp; Suds on 4th'));
t('email includes cleaner link', em.html.includes('https://turns.example.com/c/tok123'));

const sms = formatTurnoverSms(sampleJob, { cleanerUrl: 'https://turns.example.com/c/tok123' });
t('sms flags same-day and linen pickup', sms.includes('SAME-DAY') && sms.includes('Soap & Suds on 4th'));

console.log('\n=== 2. Provider dispatch (Resend + Twilio mocked via fetchImpl) ===');
const calls = [];
const mockFetch = async (url, init) => {
  calls.push({ url, headers: init.headers, body: init.body });
  return {
    ok: true,
    status: 200,
    headers: new Headers(),
    text: async () => JSON.stringify({ id: 'msg_123', sid: 'SM_456' }),
  };
};
const mockEnv = {
  RESEND_API_KEY: 're_test_key',
  NOTIFY_EMAIL_FROM: 'alerts@turnboard.example.com',
  TWILIO_ACCOUNT_SID: 'AC123456',
  TWILIO_AUTH_TOKEN: 'tw_test_token',
  TWILIO_FROM_NUMBER: '+15550009999',
};
const dis = await dispatchTurnoverNotification({
  job: sampleJob,
  cleaner: { name: 'Rosa M.', email: 'rosa@example.com', phone: '+15551234567', channels: ['email', 'sms'] },
  cleanerUrl: 'https://turns.example.com/c/tok123',
  env: mockEnv,
  fetchImpl: mockFetch,
});
t('dispatched both email and sms', dis.length === 2 && dis.every(r => r.ok && r.status === 'sent'));
t('sent email to Resend API', calls.some(c => c.url === 'https://api.resend.com/emails'));
t('sent sms to Twilio API', calls.some(c => c.url.includes('api.twilio.com/2010-04-01/Accounts/AC123456/Messages.json')));

console.log('\n=== 3. Server API auth, automated polling trigger, deduplication & rules ===');
const HERE = new URL('.', import.meta.url).pathname;
const DATA = mkdtempSync(join(tmpdir(), 'tb-notify-'));
const PW = 'notify-pw-991';
const PORT = 8794;
const B = `http://localhost:${PORT}`;

const pad = n => String(n).padStart(2, '0');
const T = Date.now();
const d = n => { const x = new Date(T + n * 864e5); return x.getUTCFullYear() + pad(x.getUTCMonth() + 1) + pad(x.getUTCDate()); };
const ev = (a, b, u) => `BEGIN:VEVENT\r\nDTSTART;VALUE=DATE:${a}\r\nDTEND;VALUE=DATE:${b}\r\nUID:${u}\r\nSUMMARY:Reserved\r\nEND:VEVENT`;
const cal = (...e) => ['BEGIN:VCALENDAR', 'VERSION:2.0', ...e, 'END:VCALENDAR'].join('\r\n');

let feed = cal(ev(d(1), d(4), 'n-1'));
// Stand-ins for Resend and Twilio, so the server really sends (a server with no
// provider only previews, and a preview isn't counted as an alert sent).
const sent = [];
const providers = createServer((q, r) => {
  let raw = ''; q.on('data', c => raw += c); q.on('end', () => {
    sent.push({ url: q.url, headers: q.headers, body: raw });
    r.writeHead(200, { 'Content-Type': 'application/json' }); r.end(JSON.stringify({ id: 'em_' + sent.length, sid: 'SM' + sent.length }));
  });
}).listen(9590);
const feeds = createServer((q, r) => { r.writeHead(200, { 'Content-Type': 'text/calendar' }); r.end(feed); }).listen(8894);

const srv = spawn('node', [HERE + 'server.js'], {
  stdio: 'ignore',
  env: { ...process.env, PORT: String(PORT), DATA_DIR: DATA, ADMIN_PASSWORD: PW, SESSION_SECRET: 'notify-secret', TB_TEST_ALLOW_LOOPBACK_ICAL: '1', SQL_HOST: '',
    RESEND_API_KEY: 're_test', NOTIFY_EMAIL_FROM: 'alerts@turnboard.example.com', RESEND_API_URL: 'http://127.0.0.1:9590/emails',
    TWILIO_ACCOUNT_SID: 'AC1', TWILIO_AUTH_TOKEN: 'tw', TWILIO_FROM_NUMBER: '+15550009999', TWILIO_API_BASE: 'http://127.0.0.1:9590' },
});
for (let i = 0; i < 60; i++) { try { if ((await fetch(B + '/api/state')).ok) break; } catch {} await new Promise(r => setTimeout(r, 200)); }

const get = (p, h = {}) => fetch(B + p, { headers: h });
const post = (p, body, h = {}) => fetch(B + p, {
  method: 'POST',
  headers: { 'Content-Type': 'application/json', ...h },
  body: JSON.stringify(body || {}),
});

// Auth enforcement
t('notifications/log requires auth', (await get('/api/notifications/log')).status === 401);
t('notifications/test requires auth', (await post('/api/notifications/test', { cleanerName: 'Rosa M.' })).status === 401);
t('notifications/send requires auth', (await post('/api/notifications/send', { jobId: 'x' })).status === 401);
t('setup/notifications requires auth', (await post('/api/setup/notifications', { enabled: true })).status === 401);

const lr = await post('/api/login', { password: PW });
const H = { Cookie: (lr.headers.get('set-cookie') || '').split(';')[0] };

// Validation on cleaner setup
const badEm = await post('/api/setup/cleaner', { name: 'Rosa M.', email: 'bad-email' }, H);
t('rejects invalid cleaner email', badEm.status === 400);
const badPh = await post('/api/setup/cleaner', { name: 'Rosa M.', phone: '12345' }, H);
t('rejects invalid cleaner phone', badPh.status === 400);

const clRes = await (await post('/api/setup/cleaner', {
  name: 'Rosa M.',
  email: 'rosa@example.com',
  phone: '+1 (555) 222-3333',
  channels: ['email', 'sms'],
  smsConsent: true,
}, H)).json();
t('cleaner saved with normalized phone', clRes.ok && clRes.cleaner.phone === '+15552223333');

// Add property — the cleaner gets ONE schedule message with the cleanings
// already booked (email + sms), never one alert per existing booking
const propRes = await (await post('/api/setup/property', {
  name: 'Harbour Studio',
  ical: 'http://localhost:8894/h.ics',
  who: 'Rosa M.',
  cleaner: 'Rosa M.',
  minutes: 120,
}, H)).json();
t('property added', propRes.ok === true);

let log1 = await (await get('/api/notifications/log', H)).json();
t('initial sync sends one schedule message per channel, not one per booking',
  log1.deliveries.length === 2 && log1.deliveries.every(x => x.kind === 'schedule' && x.trigger === 'intro'),
  `got ${log1.deliveries.length}`);
t('property response says the schedule went out', /was sent the .* already booked/.test(propRes.introNote || ''), propRes.introNote);
// Saving the same property again doesn't resend it
await post('/api/setup/cleaner', { name: 'Rosa M.', email: 'rosa@example.com', phone: '+1 (555) 222-3333', channels: ['email', 'sms'], smsConsent: true }, H);
t('saving the cleaner again sends nothing new', (await (await get('/api/notifications/log', H)).json()).deliveries.length === 2);

// New same-day booking arrives -> poll automatically triggers email + sms notifications
feed = cal(ev(d(1), d(4), 'n-1'), ev(d(4), d(7), 'n-2'));
await post('/api/poll', {}, H);
let log2 = await (await get('/api/notifications/log', H)).json();
t('new booking triggers automated email + sms notifications',
  log2.deliveries.length === 4
  && log2.deliveries.some(x => x.channel === 'email' && x.cleaner === 'Rosa M.')
  && log2.deliveries.some(x => x.channel === 'sms' && x.cleaner === 'Rosa M.'),
  `got ${log2.deliveries.length}`);

const autoEmail = sent.filter(x => x.url === '/emails').at(-1);
t('automatic alert email carries an Idempotency-Key', /^tb-[0-9a-f]{40}:email$/.test(autoEmail?.headers['idempotency-key'] || ''), autoEmail?.headers['idempotency-key']);

// Re-poll with no new bookings -> deduplication prevents duplicates
await post('/api/poll', {}, H);
let log3 = await (await get('/api/notifications/log', H)).json();
t('deduplication prevents duplicate alerts', log3.deliveries.length === 4, `got ${log3.deliveries.length}`);

// Enable sameDayOnly rule -> flexible booking should be skipped
await post('/api/setup/notifications', { sameDayOnly: true }, H);
feed = cal(ev(d(1), d(4), 'n-1'), ev(d(4), d(7), 'n-2'), ev(d(12), d(15), 'n-flex'));
await post('/api/poll', {}, H);
let log4 = await (await get('/api/notifications/log', H)).json();
t('sameDayOnly skips flexible turnovers', log4.deliveries.length === 4, `got ${log4.deliveries.length}`);

// Test notification endpoint works on demand
const testRes = await (await post('/api/notifications/test', { cleanerName: 'Rosa M.' }, H)).json();
t('manual test alert dispatches', testRes.ok && testRes.results.length === 2);

srv.kill();
feeds.close();
providers.close();
console.log(`\n${fail === 0 ? 'ALL NOTIFICATION CHECKS PASSED' : fail + ' CHECK(S) FAILED'}\n`);
process.exit(fail ? 1 : 0);
