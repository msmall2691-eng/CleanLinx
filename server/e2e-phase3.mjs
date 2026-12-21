// End-to-end test for Phase 3 & Launch Essentials:
//   1. Password reset (non-enumerating forgot, hashed single-use token, session invalidation)
//   2. SaaS notification quotas (Free 25 email / 0 SMS vs Pro 500 email / 250 SMS) & Reply-To header
//   3. Team workspaces, invites, and RBAC (Owner, Co-host, Viewer enforcement)
//   4. Workspace branding & Pro custom domain routing + public share/cleaner branding
import http from 'node:http';
import fs from 'node:fs';
import path from 'node:path';
import os from 'node:os';
import { spawn } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { mintLicenseKey } from './billing.js';

const DIR = path.dirname(fileURLToPath(import.meta.url));
const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'tb-phase3-'));
const SIGNING_SECRET = 'phase3-test-license-secret-0123456789abcdef';

let pass = 0, fail = 0;
function ok(cond, name, info = '') {
  if (cond) { pass++; console.log(`  ok   ${name}`); }
  else { fail++; console.error(`  FAIL ${name} ${info}`); }
}

const SAMPLE_ICS = `BEGIN:VCALENDAR\r\nVERSION:2.0\r\nBEGIN:VEVENT\r\nUID:p3-stay-1\r\nDTSTART;VALUE=DATE:20270810\r\nDTEND;VALUE=DATE:20270814\r\nSUMMARY:Reserved\r\nEND:VEVENT\r\nBEGIN:VEVENT\r\nUID:p3-stay-2\r\nDTSTART;VALUE=DATE:20270814\r\nDTEND;VALUE=DATE:20270818\r\nSUMMARY:Reserved\r\nEND:VEVENT\r\nEND:VCALENDAR\r\n`;

const feedSrv = http.createServer((req, res) => {
  res.writeHead(200, { 'Content-Type': 'text/calendar' });
  res.end(SAMPLE_ICS);
});
await new Promise(r => feedSrv.listen(0, '127.0.0.1', r));
const feedUrl = `http://127.0.0.1:${feedSrv.address().port}/cal.ics`;

// Local mock Resend server to capture outgoing emails (password reset, team invites, cleaner alerts)
const sentEmails = [];
const resendSrv = http.createServer((req, res) => {
  const chunks = [];
  req.on('data', c => chunks.push(c));
  req.on('end', () => {
    const body = JSON.parse(Buffer.concat(chunks).toString('utf8') || '{}');
    sentEmails.push({ headers: req.headers, body });
    res.writeHead(200, { 'Content-Type': 'application/json' });
    res.end(JSON.stringify({ id: 're_mock_' + sentEmails.length }));
  });
});
await new Promise(r => resendSrv.listen(0, '127.0.0.1', r));
const resendUrl = `http://127.0.0.1:${resendSrv.address().port}/emails`;

const port = 33000 + Math.floor(Math.random() * 10000);
const child = spawn(process.execPath, [path.join(DIR, 'server.js')], {
  env: {
    ...process.env,
    PORT: String(port),
    HOST: '127.0.0.1',
    DATA_DIR: tmp,
    HOSTED_MODE: 'true',
    POLL_MS: '600000',
    LICENSE_SIGNING_SECRET: SIGNING_SECRET,
    RESEND_API_KEY: 're_test_key',
    RESEND_API_URL: resendUrl,
    NOTIFY_EMAIL_FROM: 'alerts@turnboard.test',
    TB_TEST_ALLOW_LOOPBACK_ICAL: '1',
    SQL_HOST: '',
  },
  stdio: ['ignore', 'pipe', 'pipe'],
});
let logs = '';
child.stdout.on('data', d => { logs += d; });
child.stderr.on('data', d => { logs += d; });

const base = `http://127.0.0.1:${port}`;
for (let i = 0; i < 60; i++) {
  try { const r = await fetch(base + '/api/state'); if (r.ok) break; } catch {}
  await new Promise(r => setTimeout(r, 100));
}

async function req(p, { method = 'GET', body = null, cookie = '', headers = {} } = {}) {
  const h = { ...headers };
  if (cookie) h.Cookie = cookie;
  if (body != null) h['Content-Type'] = 'application/json';
  const r = await fetch(base + p, { method, headers: h, body: body != null ? JSON.stringify(body) : undefined });
  const text = await r.text();
  let json = null;
  try { json = JSON.parse(text); } catch {}
  const setCookie = r.headers.get('set-cookie') || '';
  const m = /tb_session=([^;]+)/.exec(setCookie);
  return { status: r.status, json, text, sessionCookie: m ? `tb_session=${m[1]}` : '' };
}

try {
  console.log('1. Password reset, healthz & security headers');
  const hz = await fetch(base + '/healthz');
  const hzJson = await hz.json();
  ok(hz.status === 200 && hzJson.ok === true && hzJson.mode === 'hosted', 'GET /healthz returns 200 hosted status');
  ok(hz.headers.get('x-content-type-options') === 'nosniff' && hz.headers.get('referrer-policy') === 'strict-origin-when-cross-origin',
    'baseline security headers present on responses');
  for (const blocked of ['/server/users.json', '/server/resets.json', '/server/server.js', '/package.json', '/.env.example']) {
    const br = await req(blocked);
    ok(br.status === 404, `GET ${blocked} is blocked (404)`, br.status);
  }
  for (const route of ['/', '/login', '/signup', '/reset', '/invite/sample-tok']) {
    const r = await req(route);
    ok(r.status === 200 && r.text.includes('<title>Turn Board'), `GET ${route} serves SPA HTML`, r.status);
  }

  const sAlice = await req('/api/signup', {
    method: 'POST',
    body: { name: 'Alice Host', email: 'alice@example.com', password: 'oldpassword123' },
  });
  ok(sAlice.status === 201 && !!sAlice.sessionCookie, 'Alice signs up');
  const aliceOldCookie = sAlice.sessionCookie;

  // Forgot password for existing + non-existing user must return identical non-enumerating 200 and NEVER leak token
  const f1 = await req('/api/password/forgot', { method: 'POST', body: { email: 'alice@example.com' } });
  const f2 = await req('/api/password/forgot', { method: 'POST', body: { email: 'nobody@example.com' } });
  ok(f1.status === 200 && f2.status === 200, 'forgot returns 200 for existing and unknown email');
  ok(f1.json.message === f2.json.message, 'forgot message is identical (non-enumerating)');
  ok(!f1.json.token && !f1.json.resetUrl, 'forgot never leaks reset token in HTTP response');

  const hasRecipient = (m, addr) => Array.isArray(m.body.to) ? m.body.to.includes(addr) : m.body.to === addr;
  const resetMail = sentEmails.find(m => hasRecipient(m, 'alice@example.com'));
  ok(!!resetMail, 'reset email dispatched via Resend');
  const tokMatch = /\/reset\?token=([A-Za-z0-9_-]+)/.exec(resetMail?.body?.text || '');
  const rawResetToken = tokMatch ? tokMatch[1] : '';
  ok(rawResetToken.length > 20, 'reset email contains valid reset link token');

  const resetsRaw = fs.readFileSync(path.join(tmp, 'resets.json'), 'utf8');
  ok(rawResetToken.length > 0 && !resetsRaw.includes(rawResetToken) && resetsRaw.includes('tokenHash'), 'resets.json stores SHA-256 hash, never raw token');

  const doReset = await req('/api/password/reset', {
    method: 'POST',
    body: { token: rawResetToken, password: 'newpassword456' },
  });
  ok(doReset.status === 200 && !!doReset.sessionCookie, 'password reset succeeds and issues new session');
  const aliceCookie = doReset.sessionCookie;

  const oldMe = await req('/api/me', { cookie: aliceOldCookie });
  ok(oldMe.status === 401, 'old session cookie is immediately invalidated after reset', oldMe.status);
  const newMe = await req('/api/me', { cookie: aliceCookie });
  ok(newMe.status === 200, 'new session cookie works after reset');

  const reuseReset = await req('/api/password/reset', {
    method: 'POST',
    body: { token: rawResetToken, password: 'anotherpassword789' },
  });
  ok(reuseReset.status === 400, 'reusing a consumed reset token is rejected', reuseReset.status);

  const badLogin = await req('/api/login', {
    method: 'POST',
    body: { email: 'alice@example.com', password: 'oldpassword123' },
  });
  const goodLogin = await req('/api/login', {
    method: 'POST',
    body: { email: 'alice@example.com', password: 'newpassword456' },
  });
  ok(badLogin.status === 401 && goodLogin.status === 200, 'old password rejected, new password accepted');

  console.log('2. SaaS notification quotas & Reply-To header');
  const badReply = await req('/api/setup/notifications', {
    method: 'POST',
    cookie: aliceCookie,
    body: { replyTo: 'bad@example.com\r\nBcc: evil@example.com' },
  });
  ok(badReply.status === 400, 'CRLF header injection in replyTo is rejected', badReply.status);

  const setReply = await req('/api/setup/notifications', {
    method: 'POST',
    cookie: aliceCookie,
    body: { replyTo: 'host@alice-rentals.example' },
  });
  ok(setReply.status === 200 && setReply.json.notifications.replyTo === 'host@alice-rentals.example', 'valid replyTo saved');

  const p1 = await req('/api/setup/property', {
    method: 'POST',
    cookie: aliceCookie,
    body: { name: 'Harbour Studio', cleaner: 'Rosa M.', ical: feedUrl },
  });
  ok(p1.status === 200, 'Alice adds first property');

  const c1 = await req('/api/setup/cleaner', {
    method: 'POST',
    cookie: aliceCookie,
    body: { name: 'Rosa M.', email: 'rosa@example.com', phone: '+15551234567', channels: ['email', 'sms'], smsConsent: true },
  });
  ok(c1.status === 200, 'Alice adds cleaner with email & SMS');

  const tFree = await req('/api/notifications/test', {
    method: 'POST',
    cookie: aliceCookie,
    body: { cleanerName: 'Rosa M.' },
  });
  ok(tFree.status === 200, 'Free tier test alert executes');
  const emRes = tFree.json.results.find(r => r.channel === 'email');
  const smsRes = tFree.json.results.find(r => r.channel === 'sms');
  ok(emRes?.status === 'sent', 'Free tier sends email alert', JSON.stringify(emRes));
  ok(smsRes?.status === 'blocked', 'Free tier blocks SMS alerts (0 SMS quota)', JSON.stringify(smsRes));

  const cleanerMail = sentEmails.find(m => hasRecipient(m, 'rosa@example.com'));
  ok(cleanerMail?.body?.reply_to === 'host@alice-rentals.example', 'Resend payload carries workspace reply_to header', JSON.stringify(cleanerMail?.body));

  const stFree = await req('/api/state', { cookie: aliceCookie });
  ok(stFree.json.notifications.usage.emailUsed === 1 && stFree.json.notifications.usage.emailLimit === 25 && stFree.json.notifications.usage.smsLimit === 0,
    'Free usage reflects 1/25 emails and 0 SMS limit', JSON.stringify(stFree.json.notifications.usage));

  // Upgrade Alice to Pro via signed license key
  const aliceKey = mintLicenseKey(SIGNING_SECRET, 'ALICE');
  const red = await req('/api/billing/redeem', {
    method: 'POST',
    cookie: aliceCookie,
    body: { licenseKey: aliceKey },
  });
  ok(red.status === 200 && red.json.user.plan === 'pro', 'Alice upgraded to Pro');

  // Hosted: texts start only once the cleaner opts in on their own link.
  const stRosa = await req('/api/state', { cookie: aliceCookie });
  const rosaTok = String((stRosa.json.cleaners || []).find(c => c.name === 'Rosa M.')?.link || '').replace(/^\/c\//, '');
  const rosaOptIn = await req(`/api/c/${rosaTok}/sms`, { method: 'POST', body: { optIn: true, agree: true } });
  ok(rosaOptIn.status === 200 && rosaOptIn.json.optedIn === true, 'Cleaner opts in to text alerts from her own link');

  const tPro = await req('/api/notifications/test', {
    method: 'POST',
    cookie: aliceCookie,
    body: { cleanerName: 'Rosa M.' },
  });
  const smsPro = tPro.json.results.find(r => r.channel === 'sms');
  ok(smsPro?.status === 'preview', 'Pro plan allows SMS alerts (preview when Twilio unset)', JSON.stringify(smsPro));

  console.log('3. Team workspaces, invites & RBAC');
  const invBob = await req('/api/team/invite', {
    method: 'POST',
    cookie: aliceCookie,
    body: { email: 'bob@example.com', role: 'cohost' },
  });
  const invCarol = await req('/api/team/invite', {
    method: 'POST',
    cookie: aliceCookie,
    body: { email: 'carol@example.com', role: 'viewer' },
  });
  ok(invBob.status === 200 && invBob.json.inviteLink, 'Alice invites Bob as cohost');
  ok(invCarol.status === 200 && invCarol.json.inviteLink, 'Alice invites Carol as viewer');
  ok(sentEmails.some(m => hasRecipient(m, 'bob@example.com')), 'invite email sent to Bob');

  const bobTok = invBob.json.inviteLink.split('/invite/')[1];
  const carolTok = invCarol.json.inviteLink.split('/invite/')[1];

  const insp = await req('/api/invite/' + encodeURIComponent(bobTok));
  ok(insp.status === 200 && insp.json.invite.role === 'cohost' && insp.json.invite.email === 'bob@example.com', 'public invite inspection returns metadata');

  // Bob signs up directly with inviteToken -> automatically joins Alice's workspace
  const sBob = await req('/api/signup', {
    method: 'POST',
    body: { name: 'Bob Cohost', email: 'bob@example.com', password: 'bobpassword123', inviteToken: bobTok },
  });
  ok(sBob.status === 201 && !!sBob.sessionCookie, 'Bob signs up with inviteToken');
  const bobCookie = sBob.sessionCookie;

  const bobState = await req('/api/state', { cookie: bobCookie });
  ok(bobState.json.workspace.role === 'cohost' && bobState.json.workspace.plan === 'pro',
    'Bob is active in Alice Pro workspace as cohost', JSON.stringify(bobState.json.workspace));

  // Co-host CAN add a property in Alice's Pro workspace
  const bobAddProp = await req('/api/setup/property', {
    method: 'POST',
    cookie: bobCookie,
    body: { name: 'Cedar House', cleaner: 'Rosa M.', ical: feedUrl },
  });
  ok(bobAddProp.status === 200, 'Co-host can add property in shared Pro workspace', bobAddProp.status);

  // Co-host CANNOT invite, edit branding, or access billing checkout
  const bobInv = await req('/api/team/invite', { method: 'POST', cookie: bobCookie, body: { email: 'x@example.com', role: 'viewer' } });
  const bobBrand = await req('/api/branding', { method: 'POST', cookie: bobCookie, body: { workspaceName: 'Hacked' } });
  const bobBill = await req('/api/billing/checkout', { method: 'POST', cookie: bobCookie, body: {} });
  ok(bobInv.status === 403 && bobBrand.status === 403 && bobBill.status === 403,
    'Co-host blocked (403) from team admin, branding, and billing', `${bobInv.status}/${bobBrand.status}/${bobBill.status}`);

  // Carol signs up separately, then accepts invite
  const sCarol = await req('/api/signup', {
    method: 'POST',
    body: { name: 'Carol Viewer', email: 'carol@example.com', password: 'carolpassword123' },
  });
  const carolCookie = sCarol.sessionCookie;

  // Verify wrong user cannot accept someone else's invite
  const invDave = await req('/api/team/invite', {
    method: 'POST',
    cookie: aliceCookie,
    body: { email: 'dave@example.com', role: 'viewer' },
  });
  const daveTok = invDave.json.inviteLink.split('/invite/')[1];
  const wrongAccept = await req('/api/team/accept', { method: 'POST', cookie: carolCookie, body: { token: daveTok } });
  ok(wrongAccept.status === 403, 'Carol cannot accept invite addressed to dave@example.com', wrongAccept.status);

  const carolAccept = await req('/api/team/accept', { method: 'POST', cookie: carolCookie, body: { token: carolTok } });
  ok(carolAccept.status === 200, 'Carol accepts her viewer invite');

  const carolState = await req('/api/state', { cookie: carolCookie });
  ok(carolState.json.workspace.role === 'viewer' && carolState.json.doors.length === 2,
    'Carol reads Alice workspace with 2 properties as viewer');

  // Viewer CANNOT mutate anything
  const cAdd = await req('/api/setup/property', { method: 'POST', cookie: carolCookie, body: { name: 'Nope', ical: feedUrl } });
  const cShare = await req('/api/shares/new', { method: 'POST', cookie: carolCookie, body: { name: 'Nope' } });
  const cTest = await req('/api/notifications/test', { method: 'POST', cookie: carolCookie, body: { cleanerName: 'Rosa M.' } });
  const cNotify = await req('/api/setup/notifications', { method: 'POST', cookie: carolCookie, body: { enabled: false } });
  ok(cAdd.status === 403 && cShare.status === 403 && cTest.status === 403 && cNotify.status === 403,
    'Viewer receives 403 on all write endpoints', `${cAdd.status}/${cShare.status}/${cTest.status}/${cNotify.status}`);

  // Cleaner links and the linen webhook path accept writes, so a viewer is never sent them.
  const carolSetup = await req('/api/setup', { cookie: carolCookie });
  const viewerCleaners = [...(carolState.json.cleaners || []), ...(carolSetup.json?.cleaners || [])];
  ok(viewerCleaners.length > 0 && viewerCleaners.every(c => !c.link && !c.token)
    && !carolState.json.webhook?.path && !carolSetup.json?.webhook?.path,
    'Viewer gets no cleaner links, cleaner tokens or webhook path', JSON.stringify(viewerCleaners));
  const aliceSetup = await req('/api/setup', { cookie: aliceCookie });
  ok((aliceSetup.json.cleaners || []).every(c => c.link && c.token), 'Owner still gets cleaner links');
  // Calendar links let anyone read the bookings: a viewer doesn't get them from /api/setup either.
  ok((carolSetup.json?.properties || []).length > 0 && carolSetup.json.properties.every(p => !p.ical && !p.icalExtra),
    'Viewer gets no calendar links from /api/setup', JSON.stringify(carolSetup.json?.properties?.map(p => p.ical)));
  ok((aliceSetup.json.properties || []).every(p => p.ical), 'Owner still gets calendar links');

  // Alice changes Carol role, revokes Dave invite, and removes Carol
  const carolId = sCarol.json.user.id;
  const chRole = await req('/api/team/member/role', { method: 'POST', cookie: aliceCookie, body: { userId: carolId, role: 'cohost' } });
  const rmCarol = await req('/api/team/member/remove', { method: 'POST', cookie: aliceCookie, body: { userId: carolId } });
  const revDave = await req('/api/team/invite/revoke', { method: 'POST', cookie: aliceCookie, body: { inviteId: invDave.json.invite.id } });
  ok(chRole.status === 200 && rmCarol.status === 200 && revDave.status === 200, 'Owner can update roles, remove members, and revoke invites');

  const carolSwBack = await req('/api/team/switch', { method: 'POST', cookie: carolCookie, body: { workspaceId: sAlice.json.user.id } });
  ok(carolSwBack.status === 403, 'Removed member cannot switch back to Alice workspace', carolSwBack.status);

  // Signing out ends the session itself, not just the browser's cookie: a copy of it stops working.
  const carolMeBefore = await req('/api/me', { cookie: carolCookie });
  const carolOut = await req('/api/logout', { method: 'POST', cookie: carolCookie, body: {} });
  const carolMeAfter = await req('/api/me', { cookie: carolCookie });
  const carolBearer = await req('/api/me', { headers: { Authorization: 'Bearer ' + carolCookie.split('=')[1] } });
  ok(carolMeBefore.status === 200 && carolOut.status === 200 && carolMeAfter.status === 401 && carolBearer.status === 401,
    'After logout the old session cookie and bearer token are refused', `${carolMeBefore.status}/${carolOut.status}/${carolMeAfter.status}/${carolBearer.status}`);
  const carolBack = await req('/api/login', { method: 'POST', body: { email: 'carol@example.com', password: 'carolpassword123' } });
  ok(carolBack.status === 200 && (await req('/api/me', { cookie: carolBack.sessionCookie })).status === 200,
    'Signing in again after logout works', carolBack.status);

  // Bob switches back to his own personal Free workspace
  const bobSw = await req('/api/team/switch', { method: 'POST', cookie: bobCookie, body: { workspaceId: sBob.json.user.id } });
  ok(bobSw.status === 200, 'Bob switches back to his personal workspace');

  console.log('4. Workspace branding & Pro custom domains');
  const bobFreeDomain = await req('/api/branding', {
    method: 'POST',
    cookie: bobCookie,
    body: { workspaceName: 'Bob Rentals', customDomain: 'turns.bobrentals.example' },
  });
  ok(bobFreeDomain.status === 403 && bobFreeDomain.json.code === 'PRO_REQUIRED',
    'Free workspace rejected (403 PRO_REQUIRED) when setting custom domain', JSON.stringify(bobFreeDomain.json));

  const badColor = await req('/api/branding', {
    method: 'POST',
    cookie: aliceCookie,
    body: { accentColor: 'red; background:url(x)' },
  });
  const badDomain = await req('/api/branding', {
    method: 'POST',
    cookie: aliceCookie,
    body: { customDomain: 'localhost' },
  });
  ok(badColor.status === 400 && badDomain.status === 400, 'Invalid hex color and localhost domain rejected with 400');

  const setBrand = await req('/api/branding', {
    method: 'POST',
    cookie: aliceCookie,
    body: { workspaceName: 'Coastal Stays', accentColor: '#0f7b6c', customDomain: 'turns.coastalstays.example' },
  });
  ok(setBrand.status === 200 && setBrand.json.branding.customDomain === 'turns.coastalstays.example',
    'Pro owner saves workspace name, accent color, and custom domain');

  // Upgrade Bob to Pro and verify duplicate domain is blocked with 409
  const bobKey = mintLicenseKey(SIGNING_SECRET, 'BOB1');
  await req('/api/billing/redeem', { method: 'POST', cookie: bobCookie, body: { licenseKey: bobKey } });
  const dupDomain = await req('/api/branding', {
    method: 'POST',
    cookie: bobCookie,
    body: { customDomain: 'turns.coastalstays.example' },
  });
  ok(dupDomain.status === 409, 'Duplicate custom domain claimed by another workspace returns 409', dupDomain.status);

  // Verify publicOrigin on /api/state, branding on /api/s/:token, /api/c/:token, and /api/domain-brand
  const aliceBrandedState = await req('/api/state', { cookie: aliceCookie });
  ok(aliceBrandedState.json.workspace.publicOrigin === 'https://turns.coastalstays.example',
    'State publicOrigin reflects active custom domain', aliceBrandedState.json.workspace.publicOrigin);

  const mkShare = await req('/api/shares/new', { method: 'POST', cookie: aliceCookie, body: { name: 'Owner View' } });
  const shareTok = mkShare.json.share.link.split('/s/')[1];
  const pubShare = await req('/api/s/' + shareTok);
  ok(pubShare.status === 200 && pubShare.json.branding.workspaceName === 'Coastal Stays' && pubShare.json.branding.accentColor === '#0f7b6c',
    'Public share API includes workspace branding', JSON.stringify(pubShare.json.branding));

  const cleanerTok = aliceBrandedState.json.cleaners[0].link.split('/c/')[1];
  const pubCleaner = await req('/api/c/' + cleanerTok);
  ok(pubCleaner.status === 200 && pubCleaner.json.branding.workspaceName === 'Coastal Stays' && pubCleaner.json.branding.accentColor === '#0f7b6c',
    'Public cleaner API includes workspace branding', JSON.stringify(pubCleaner.json.branding));

  const domMatch = await req('/api/domain-brand', { headers: { 'X-Forwarded-Host': 'turns.coastalstays.example' } });
  const domRaw = await new Promise((resolve, reject) => {
    const r = http.request({ hostname: '127.0.0.1', port, path: '/api/domain-brand', headers: { Host: 'turns.coastalstays.example' } }, res => {
      const cs = []; res.on('data', c => cs.push(c));
      res.on('end', () => resolve({ status: res.statusCode, json: JSON.parse(Buffer.concat(cs).toString('utf8')) }));
    });
    r.on('error', reject); r.end();
  });
  const domMiss = await req('/api/domain-brand', { headers: { 'X-Forwarded-Host': 'unknown.example' } });
  ok(domMatch.status === 200 && domMatch.json.matched === true && domMatch.json.branding.workspaceName === 'Coastal Stays',
    'Custom domain X-Forwarded-Host resolves workspace branding');
  ok(domRaw.status === 200 && domRaw.json.matched === true && domRaw.json.branding.accentColor === '#0f7b6c',
    'Custom domain raw Host header resolves workspace branding');
  ok(domMiss.status === 200 && domMiss.json.matched === false, 'Unknown Host returns matched: false');

  console.log(`\n${pass} passed, ${fail} failed`);
  if (fail) console.error('server logs:\n' + logs);
} finally {
  child.kill('SIGTERM');
  feedSrv.close();
  resendSrv.close();
  fs.rmSync(tmp, { recursive: true, force: true });
}
process.exit(fail ? 1 : 0);
