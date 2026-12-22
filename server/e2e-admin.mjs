/* The site owner's admin page: only a signed-in, email-verified account listed in
   PLATFORM_ADMIN_EMAILS can read it; everyone else gets "not found". Visits are
   counted without cookies, bots are skipped, and no IP address is saved. */
import { mkdtempSync, readFileSync, writeFileSync, existsSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { spawn } from 'node:child_process';

let fail = 0;
const t = (n, c, x = '') => { console.log(c ? '  ok  ' : '  FAIL', n, x); if (!c) fail++; };
const sleep = ms => new Promise(r => setTimeout(r, ms));
const HERE = new URL('.', import.meta.url).pathname;
const DATA = mkdtempSync(join(tmpdir(), 'tb-admin-'));
const PORT = 8781, B = `http://127.0.0.1:${PORT}`;
const UA = 'Mozilla/5.0 (iPhone; CPU iPhone OS 17_0 like Mac OS X) AppleWebKit/605.1.15 Mobile/15E148';

const start = () => spawn('node', [join(HERE, 'server.js')], { stdio: 'ignore', env: { ...process.env,
  PORT: String(PORT), DATA_DIR: DATA, SESSION_SECRET: 'admin-test', SQL_HOST: '', HOSTED_MODE: '1',
  PLATFORM_ADMIN_EMAILS: ' Boss@Example.com , other@example.com', TZ: 'America/New_York' } });
const up = async () => { for (let i = 0; i < 80; i++) { try { if ((await fetch(B + '/')).ok) return; } catch {} await sleep(150); } throw new Error('server did not start'); };
const P = (u, body, ck) => fetch(B + u, { method: 'POST', headers: { 'Content-Type': 'application/json', ...(ck ? { Cookie: ck } : {}) }, body: JSON.stringify(body || {}) });
const G = (u, ck, ua = UA) => fetch(B + u, { headers: { 'User-Agent': ua, ...(ck ? { Cookie: ck } : {}) } });
const cookie = r => (r.headers.get('set-cookie') || '').split(';')[0];

let srv = start();
try {
  await up();
  console.log('\n=== 1. who can read the admin numbers ===');
  const bossSignup = await P('/api/signup', { email: 'boss@example.com', password: 'pw-admin-123', name: 'Boss' });
  const userSignup = await P('/api/signup', { email: 'host@example.com', password: 'pw-admin-123', name: 'Host' });
  let boss = cookie(bossSignup); const host = cookie(userSignup);
  t('signed out gets not found', (await G('/api/platform/stats')).status === 404);
  t('an ordinary user gets not found', (await G('/api/platform/stats', host)).status === 404);
  t('an ordinary user is not told about the page', !(await (await G('/api/state', host)).json()).platformAdmin);
  t('the listed email gets not found until it is verified', (await G('/api/platform/stats', boss)).status === 404);

  // verify the admin's email the way a real link would, then restart to reload users
  srv.kill(); await sleep(500);
  const doc = JSON.parse(readFileSync(join(DATA, 'users.json'), 'utf8'));
  for (const u of doc.users) if (u.email === 'boss@example.com') u.emailVerified = true;
  writeFileSync(join(DATA, 'users.json'), JSON.stringify(doc));
  srv = start(); await up();
  boss = cookie(await P('/api/login', { email: 'boss@example.com', password: 'pw-admin-123' }));

  await G('/api/state', host); // the ordinary user opens the app
  const st = await G('/api/state', boss); const stj = await st.json();
  t('the verified admin is told about the page', stj.platformAdmin === true);
  const me = await (await G('/api/me', boss)).json();
  t('/api/me says the same', me.platformAdmin === true);

  console.log('\n=== 2. visits ===');
  // pages report a view themselves (the offline cache can serve a page without the server)
  const hit = (p, r = '', ua = UA) => fetch(B + '/api/hit', { method: 'POST', headers: { 'User-Agent': ua, 'Content-Type': 'text/plain' }, body: JSON.stringify({ p, r }) });
  const h1 = await hit('/'); t('a page view is accepted', h1.status === 204);
  await hit('/'); await hit('/pricing/');
  await hit('/faq', 'https://www.google.com/search?q=turn+board');
  await hit('/', '', 'Googlebot/2.1 (+http://www.google.com/bot.html)');
  await hit('/', '', 'curl/8.0');
  await G('/'); // the page itself being sent is not a view; the page reports it
  await fetch(B + '/api/hit', { method: 'POST', headers: { 'User-Agent': UA }, body: 'not json' });
  const r = await G('/api/platform/stats', boss);
  t('the admin can read the numbers', r.status === 200);
  t('the answer is not cached', /no-store/.test(r.headers.get('cache-control') || ''));
  const s = await r.json();
  const today = s.visits.days.at(-1);
  t('30 days of visits come back', s.visits.days.length === 30);
  // the two earlier /api/state calls don't count; page loads do (4 here, plus any from setup)
  t('page views are counted and bots are not', today.views === 4, JSON.stringify(today));
  t('one browser is one visitor for the day', today.visitors === 1, JSON.stringify(today));
  await hit('/c/secret-token'); await hit('cleaner', 'https://turn-board.example/c/abc');
  const s2 = await (await G('/api/platform/stats', boss)).json();
  t('unknown paths are not stored as typed', !s2.visits.topPages.some(p => p.name.includes('secret')) && s2.visits.topPages.some(p => p.name === 'other'), JSON.stringify(s2.visits.topPages));
  t('cleaner page views have their own label', s2.visits.topPages.some(p => p.name === 'cleaner page'));
  t('top pages are listed', s.visits.topPages.some(p => p.name === '/pricing' && p.count === 1) && s.visits.topPages[0].name === '/', JSON.stringify(s.visits.topPages));
  t('the referring site is shown without www', s.visits.topReferrers.some(p => p.name === 'google.com'), JSON.stringify(s.visits.topReferrers));

  console.log('\n=== 3. users ===');
  t('both users are listed', s.totals.users === 2 && s.users.length === 2);
  t('sign-ups in the last 7 days are counted', s.totals.signups7 === 2);
  t('users have no password hash or tokens', s.users.every(u => !('passwordHash' in u) && !('tokenVersion' in u)));
  const hostRow = s.users.find(u => u.email === 'host@example.com');
  t('last active comes from using the app', !!hostRow.lastSeenAt);

  console.log('\n=== 4. nothing personal is saved ===');
  await sleep(5600);
  const file = join(DATA, 'analytics.json');
  t('counts are saved to disk', existsSync(file));
  const raw = existsSync(file) ? readFileSync(file, 'utf8') : '';
  t('no IP address or browser string is saved', !/127\.0\.0\.1|Mozilla|iPhone/.test(raw));
} finally {
  srv.kill();
}
console.log('\n=== 5. days across a clock change ===');
{
  const { createAnalytics } = await import('./analytics.js');
  const dir = mkdtempSync(join(tmpdir(), 'tb-admin-dst-'));
  const a = createAnalytics({ dataDir: dir, timezone: 'America/New_York', now: () => new Date('2026-11-02T04:30:00Z') });
  const days = a.summary(4).days.map(d => d.date);
  t('each calendar day appears once', JSON.stringify(days) === JSON.stringify(['2026-10-29', '2026-10-30', '2026-10-31', '2026-11-01']), JSON.stringify(days));
  const b = createAnalytics({ dataDir: dir, timezone: 'America/New_York', now: () => new Date('2026-03-09T03:30:00Z') });
  const days2 = b.summary(3).days.map(d => d.date);
  t('spring forward too', JSON.stringify(days2) === JSON.stringify(['2026-03-06', '2026-03-07', '2026-03-08']), JSON.stringify(days2));
}
console.log(fail ? `\n${fail} ADMIN CHECK(S) FAILED` : '\nALL ADMIN CHECKS PASSED');
process.exit(fail ? 1 : 0);
