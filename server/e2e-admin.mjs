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
  await G('/'); await G('/'); await G('/pricing');
  await fetch(B + '/faq', { headers: { 'User-Agent': UA, Referer: 'https://www.google.com/search?q=turn+board' } });
  await G('/', null, 'Googlebot/2.1 (+http://www.google.com/bot.html)');
  await G('/', null, 'curl/8.0');
  const r = await G('/api/platform/stats', boss);
  t('the admin can read the numbers', r.status === 200);
  t('the answer is not cached', /no-store/.test(r.headers.get('cache-control') || ''));
  const s = await r.json();
  const today = s.visits.days.at(-1);
  t('30 days of visits come back', s.visits.days.length === 30);
  // the two earlier /api/state calls don't count; page loads do (4 here, plus any from setup)
  t('page views are counted and bots are not', today.views === 4, JSON.stringify(today));
  t('one browser is one visitor for the day', today.visitors === 1, JSON.stringify(today));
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
console.log(fail ? `\n${fail} ADMIN CHECK(S) FAILED` : '\nALL ADMIN CHECKS PASSED');
process.exit(fail ? 1 : 0);
