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
  ALLOW_TEST_ADMIN_EMAILS: '1', PLATFORM_ADMIN_EMAILS: ' Boss@Example.com , other@example.com', CLARITY_PROJECT_ID: 'abc123def4', TZ: 'America/New_York' } });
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

  console.log('\n=== 4. admin exclusion, funnel, real-only filter, tagging, and delete ===');
  // Signed-in admin visits and events must not inflate the counts
  await fetch(B + '/api/hit', { method: 'POST', headers: { 'User-Agent': UA, 'Content-Type': 'text/plain', Cookie: boss }, body: JSON.stringify({ p: '/', r: '' }) });
  await fetch(B + '/api/event', { method: 'POST', headers: { 'User-Agent': UA, 'Content-Type': 'text/plain' }, body: JSON.stringify({ e: 'signup_opened' }) });
  await fetch(B + '/api/event', { method: 'POST', headers: { 'User-Agent': UA, 'Content-Type': 'text/plain' }, body: JSON.stringify({ e: 'not_a_real_event' }) });
  await fetch(B + '/api/event', { method: 'POST', headers: { 'User-Agent': UA, 'Content-Type': 'text/plain', Cookie: boss }, body: JSON.stringify({ e: 'signup_opened' }) });

  // Add a real (non-example.com) user and a cleaner to verify realTotals + setup signals + activity
  const realSignup = await P('/api/signup', { email: 'sarah@coastalrentals.co', password: 'pw-real-123', name: 'Sarah' });
  const realCk = cookie(realSignup);
  await P('/api/setup/cleaner', { name: 'Rosa' }, realCk);
  await P('/api/shares/new', { name: 'Owner View', properties: [] }, realCk);

  const dayAhead = n => new Date(Date.now()+n*86400000).toISOString().slice(0,10);
  const visit = { name: 'Oak House', homeDates: [dayAhead(3),dayAhead(2),dayAhead(2)], cleaner: 'Rosa' };
  const save = body => P('/api/setup/property', body, realCk);
  t('invalid visit refused', (await save({...visit, homeDates:['2099-02-30']})).status === 400);
  t('late visit refused', (await save({...visit, checkout:'19:30'})).status === 400);
  const home = await (await save(visit)).json();
  t('residential property needs no feed', home.ok && home.calendar.upcoming === 2, JSON.stringify(home));
  const state = await (await G('/api/state', realCk)).json();
  t('consecutive dates remain independent', state.jobs.length === 2 && state.jobs.every(j => j.kind === 'open' && j.who === 'Rosa'), JSON.stringify(state.jobs));
  const setup = await (await G('/api/setup', realCk)).json();
  const cleanerPage = () => G('/api/c/' + setup.cleaners[0].token).then(r => r.json());
  const beforeEdit = await cleanerPage();
  t('private cleaner schedule shows both home visits', beforeEdit.jobs?.length === 2 && beforeEdit.jobs.every(j => j.source === 'Residential'));
  t('home respects plan limit', (await save(visit)).status === 403);
  const s3 = await (await G('/api/platform/stats', boss)).json();
  t('signed-in admin visits are skipped', s3.visits.days.at(-1).views === s2.visits.days.at(-1).views, `${s3.visits.days.at(-1).views} vs ${s2.visits.days.at(-1).views}`);
  t('public funnel event counted once (admin skipped, unknown ignored)', s3.visits.events.signup_opened === 1 && !s3.visits.events.not_a_real_event, JSON.stringify(s3.visits.events));
  t('milestone activity recorded for signup, cleaner, share link',
    s3.visits.recentActivity.some(a => a.type === 'signup' && a.email === 'sarah@coastalrentals.co')
    && s3.visits.recentActivity.some(a => a.type === 'cleaner_added' && a.email === 'sarah@coastalrentals.co')
    && s3.visits.recentActivity.some(a => a.type === 'share_link_created' && a.email === 'sarah@coastalrentals.co'));
  t('realTotals excludes admin and @example.com test users', s3.realTotals.users === 1 && s3.totals.users === 3 && s3.hiddenCount === 2, JSON.stringify({ real: s3.realTotals.users, all: s3.totals.users, hidden: s3.hiddenCount }));
  const sarahRow = s3.users.find(u => u.email === 'sarah@coastalrentals.co');
  t('homes counted separately', sarahRow.homes === 1 && sarahRow.homeVisits === 2 && !sarahRow.bookings && !sarahRow.feeds);
  t('edit removes a date', (await (await save({id:home.property.id,homeDates:[dayAhead(3)]})).json()).calendar.upcoming === 1);
  t('private cleaner schedule updates after edit', (await cleanerPage()).jobs?.length === 1);
  t('setup counts show cleaners and share links', sarahRow.cleaners === 1 && sarahRow.shares === 1 && !sarahRow.internal);

  // Non-admin cannot access internal toggle or delete
  t('non-admin cannot toggle internal', (await P('/api/platform/users/internal', { email: 'sarah@coastalrentals.co', internal: true }, realCk)).status === 404);
  t('non-admin cannot delete users', (await P('/api/platform/users/delete', { userId: hostRow.id }, realCk)).status === 404);

  // Admin can tag an account as Mine/internal and untag it
  t('admin can tag account as internal', (await P('/api/platform/users/internal', { email: 'sarah@coastalrentals.co', internal: true }, boss)).status === 200);
  const s4 = await (await G('/api/platform/stats', boss)).json();
  t('tagged account hidden from realTotals', s4.realTotals.users === 0 && s4.hiddenCount === 3);
  await P('/api/platform/users/internal', { email: 'sarah@coastalrentals.co', internal: false }, boss);

  // Admin cannot delete themselves, CAN delete a test account
  const bossRow = s4.users.find(u => u.email === 'boss@example.com');
  t('admin cannot delete own account', (await P('/api/platform/users/delete', { userId: bossRow.id }, boss)).status === 400);
  t('admin can delete test account', (await P('/api/platform/users/delete', { userId: hostRow.id }, boss)).status === 200);
  const s5 = await (await G('/api/platform/stats', boss)).json();
  t('deleted test account is gone', !s5.users.some(u => u.id === hostRow.id) && s5.totals.users === 2);
  t('integrations status reflects configured env vars', s5.integrations?.clarity === true && s5.integrations?.posthog === false);

  const pubPage = await G('/');
  const pubHtml = await pubPage.text();
  const pubCsp = pubPage.headers.get('content-security-policy') || '';
  t('public page includes Clarity snippet with CSP allowlist', pubHtml.includes('clarity.ms/tag/') && pubHtml.includes('abc123def4') && pubCsp.includes('https://www.clarity.ms'));
  const admHtml = await (await G('/', boss)).text();
  t('admin page skips Clarity snippet', !admHtml.includes('clarity.ms/tag/'));

  console.log('\n=== 5. nothing personal is saved ===');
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
