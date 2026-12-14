/* Phase 5 end-to-end tests:
   1. Public /privacy and /terms pages + landing & signup footer links
   2. Production SSRF protection (DNS lookup + private/loopback/IPv6/metadata IP blocks + redirects)
   3. SMS opt-in confirmation, STOP footer, signed Twilio incoming STOP/START webhook, & send blocking
   4. Cloud SQL startup hydration into an empty ephemeral DATA_DIR
*/
import assert from 'node:assert/strict';
import { createHmac } from 'node:crypto';
import { existsSync, mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { createServer } from 'node:http';
import { tmpdir } from 'node:os';
import { join, dirname } from 'node:path';
import { spawn } from 'node:child_process';
import { fileURLToPath } from 'node:url';

import {
  isBlockedIpv4,
  isBlockedIp,
  isBlockedHostname,
  validateSafeIcalUrl,
  safeFetchIcal,
} from './ssrf.js';
import {
  formatTurnoverSms,
  isSmsStopMessage,
  isSmsStartMessage,
  verifyTwilioWebhookSignature,
  createSmsOptOutStore,
} from './notify.js';
import { hydrateFromSql, storeJsonForSql } from './pg-store.js';
import { createTenantManager } from './tenants.js';
import { mintLicenseKey } from './billing.js';

const HERE = dirname(fileURLToPath(import.meta.url));
const ROOT = dirname(HERE);
const TMP = mkdtempSync(join(tmpdir(), 'tb-phase5-'));

let passed = 0;
function ok(cond, label, detail = '') {
  if (!cond) {
    console.error(`  FAIL  ${label}${detail ? ': ' + detail : ''}`);
    process.exitCode = 1;
    throw new Error(`Assertion failed: ${label}`);
  }
  passed++;
  console.log(`  ok    ${label}`);
}

function twilioSig(url, params, authToken) {
  let data = url;
  const entries = Array.from(params.entries()).sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0));
  for (const [k, v] of entries) data += `${k}${v}`;
  return createHmac('sha1', authToken).update(data, 'utf8').digest('base64');
}

// ---------- 1. Unit checks: SSRF & SMS formatting & SQL hydration ----------
console.log('\n=== 1. SSRF unit validation (IP ranges, DNS rebinding, redirects) ===');
for (const ip of ['10.0.0.1', '10.255.255.254', '172.16.0.1', '172.31.12.34', '192.168.0.1', '127.0.0.1', '0.0.0.0', '169.254.169.254', '100.64.0.1']) {
  ok(isBlockedIpv4(ip) === true, `blocks IPv4 ${ip}`);
}
ok(isBlockedIpv4('93.184.216.34') === false, 'allows public IPv4 93.184.216.34');

for (const ip of ['::1', '::', 'fc00::1', 'fd12:3456::1', 'fe80::1', '::ffff:127.0.0.1', '::ffff:169.254.169.254', '::ffff:10.0.0.5']) {
  ok(isBlockedIp(ip) === true, `blocks IPv6 ${ip}`);
}
ok(isBlockedIp('2606:4700:4700::1111') === false, 'allows public IPv6 2606:4700:4700::1111');

for (const h of ['localhost', 'sub.localhost', 'nas.local', 'metadata.google.internal', 'db.internal']) {
  ok(isBlockedHostname(h) === true, `blocks hostname ${h}`);
}

const dnsRebindCheck = await validateSafeIcalUrl('https://rebind.airbnb-example.com/cal.ics', {
  allowLoopback: false,
  lookupFn: async () => [{ address: '169.254.169.254', family: 4 }],
});
ok(!dnsRebindCheck.ok && dnsRebindCheck.blocked === true, 'blocks domain whose DNS resolves to 169.254.169.254');

const dnsV6Rebind = await validateSafeIcalUrl('https://v6-private.example/cal.ics', {
  allowLoopback: false,
  lookupFn: async () => [{ address: '::ffff:192.168.1.50', family: 6 }],
});
ok(!dnsV6Rebind.ok && dnsV6Rebind.blocked === true, 'blocks domain whose DNS resolves to IPv4-mapped private IP');

const publicCheck = await validateSafeIcalUrl('https://www.airbnb.com/calendar/ical/123.ics', {
  allowLoopback: false,
  lookupFn: async () => [{ address: '93.184.216.34', family: 4 }],
});
ok(publicCheck.ok === true, 'allows public hostname resolving to public IP');

let redirectTargetFetched = false;
await assert.rejects(
  () => safeFetchIcal('https://public.example.com/start.ics', {
    allowLoopback: false,
    lookupFn: async (h) => h === 'public.example.com' ? [{ address: '93.184.216.34', family: 4 }] : [],
    fetchImpl: async (u) => {
      if (String(u).includes('169.254.169.254')) redirectTargetFetched = true;
      return {
        status: 302,
        headers: new Map([['location', 'http://169.254.169.254/latest/meta-data/']]),
      };
    },
  }),
  /blocked|private|restricted|metadata/i,
);
ok(!redirectTargetFetched, 'redirect to metadata IP is blocked before fetching redirect target');

console.log('\n=== 2. SMS formatting, STOP keywords & Cloud SQL startup hydration ===');
const longSms = formatTurnoverSms(
  {
    door: 'Oceanfront Penthouse Suite ' + 'X'.repeat(450),
    date: '2026-07-04',
    from: '11:00',
    to: '15:00',
    minutes: 120,
    kind: 'sameday',
    linenPick: 'Main Street Laundry Room ' + 'Y'.repeat(120),
  },
  { cleanerUrl: 'https://turnboard.example.com/c/tok123', workspaceName: 'Coastal Stays Management' },
);
ok(longSms.length <= 480 && longSms.endsWith('Reply STOP to unsubscribe'),
  'formatTurnoverSms keeps <= 480 chars and always ends with Reply STOP to unsubscribe',
  `len=${longSms.length}`);
ok(isSmsStopMessage('stop') && isSmsStopMessage('UNSUBSCRIBE me') && isSmsStopMessage('', 'STOP'), 'detects STOP keywords');
ok(isSmsStartMessage('START') && isSmsStartMessage('unstop'), 'detects START keywords');

const prevSqlHost = process.env.SQL_HOST;
delete process.env.SQL_HOST;
const noSqlRes = await hydrateFromSql({
  dataDir: mkdtempSync(join(TMP, 'nosql-')),
});
if (prevSqlHost !== undefined) process.env.SQL_HOST = prevSqlHost;
ok(noSqlRes.hydrated === false && noSqlRes.reason === 'sql_not_configured', 'hydrateFromSql skips safely when SQL env is unset');

const hydDataDir = mkdtempSync(join(TMP, 'hydrated-'));
const sampleSaltUserMgr = createTenantManager({ dataDir: mkdtempSync(join(TMP, 'hashsrc-')) });
const seededUser = await sampleSaltUserMgr.createUser({
  email: 'restored@example.com',
  password: 'restored-password-123',
  name: 'Restored Host',
});
const rawSeededUser = sampleSaltUserMgr.getRawUserById(seededUser.user.id);
const hydUserId = rawSeededUser.id;
const mockDb = {
  select() {
    return {
      from(table) {
        const name = table?.[Symbol.for('drizzle:Name')] || '';
        if (name === 'users') {
          return Promise.resolve([{
            uid: 'fb_uid_restored',
            userId: hydUserId,
            email: 'restored@example.com',
            name: 'Restored Host',
            plan: 'pro',
            emailVerified: true,
            authJson: {
              ...rawSeededUser,
              id: hydUserId,
              plan: 'pro',
              propertyLimit: null,
              activeWorkspaceId: hydUserId,
            },
            createdAt: new Date('2026-06-01T10:00:00Z'),
          }]);
        }
        if (name === 'workspaces') {
          return Promise.resolve([{
            id: hydUserId,
            ownerUid: 'fb_uid_restored',
            name: 'Hydrated Villa Group',
            accentColor: '#1f6feb',
            customDomain: '',
            plan: 'pro',
            configJson: {
              timezone: 'America/New_York',
              pollMinutes: 30,
              doors: [{ id: 'villa1', name: 'Hydrated Villa', ical: 'https://example.com/v1.ics', cleaner: 'Rosa M.' }],
              cleaners: [{ name: 'Rosa M.', token: 'tok-rosa-hyd', phone: '+15559990000', channels: ['sms'], smsConsent: true }],
              shares: [{ id: 's1', name: 'Owner Link', token: 'share-hyd-1', properties: [] }],
              notifications: { enabled: true },
              members: [],
              branding: { workspaceName: 'Hydrated Villa Group', accentColor: '#1f6feb', customDomain: '' },
            },
            storeJson: { doors: {}, changes: [], lastPoll: null, completions: {
              'job-hyd-1': { jobId: 'job-hyd-1', doorId: 'villa1', doorName: 'Hydrated Villa', date: '2026-07-10',
                cleanerName: 'Rosa M.', checklist: [], note: 'Ready early', hasPhoto: true,
                completedAt: '2026-07-10T13:00:00.000Z' },
              'job-hyd-new': { jobId: 'job-hyd-new', doorId: 'villa1', doorName: 'Hydrated Villa', date: '2026-07-11',
                cleanerName: 'Rosa M.', checklist: [], note: '', photoDataUrl: 'data:image/png;base64,TkVX',
                completedAt: '2026-07-11T13:00:00.000Z' },
              'job-hyd-rm': { jobId: 'job-hyd-rm', doorId: 'villa1', doorName: 'Hydrated Villa', date: '2026-07-12',
                cleanerName: 'Rosa M.', checklist: [], note: '', hasPhoto: false,
                completedAt: '2026-07-12T13:00:00.000Z' },
            } },
          }]);
        }
        if (name === 'turnover_completions') {
          return Promise.resolve([{
            workspaceId: hydUserId,
            jobId: 'job-hyd-1',
            doorId: 'villa1',
            doorName: 'Hydrated Villa',
            date: '2026-07-10',
            cleanerName: 'Rosa M.',
            checklistJson: [{ text: 'Beds made', done: true }],
            note: 'Ready early',
            photoDataUrl: 'data:image/png;base64,iVBORw0KGgo=',
            completedAt: new Date('2026-07-10T13:00:00Z'),
          }, ...['job-hyd-new', 'job-hyd-rm'].map(jobId => ({
            workspaceId: hydUserId, jobId, doorId: 'villa1', doorName: 'Hydrated Villa', date: '2026-07-11',
            cleanerName: 'Rosa M.', checklistJson: [], note: '', photoDataUrl: 'data:image/png;base64,T0xE',
            completedAt: new Date('2026-07-11T13:00:00Z'),
          }))]);
        }
        if (name === 'sms_opt_outs') {
          return Promise.resolve([{
            phone: '+15559990000',
            keyword: 'STOP',
            optedOutAt: new Date('2026-06-15T12:00:00Z'),
          }]);
        }
        return Promise.resolve([]);
      },
    };
  },
};

const hydRes = await hydrateFromSql({ dataDir: hydDataDir, dbOverride: mockDb });
ok(hydRes.hydrated === true && hydRes.usersRestored === 1 && hydRes.workspacesRestored === 1 && hydRes.optOutsRestored === 1,
  'hydrateFromSql restores users, workspaces, completions, and SMS opt-outs', JSON.stringify(hydRes));
ok(existsSync(join(hydDataDir, 'users.json')) && existsSync(join(hydDataDir, 'tenants', hydUserId, 'config.json')),
  'hydrated tenant files exist on disk');

const restoredMgr = createTenantManager({ dataDir: hydDataDir });
const verifiedRestored = await restoredMgr.verifyUser({ email: 'restored@example.com', password: 'restored-password-123' });
ok(verifiedRestored && verifiedRestored.id === hydUserId && verifiedRestored.plan === 'pro',
  'restored user can authenticate and preserves Pro plan');
const restoredTenant = restoredMgr.getTenant(hydUserId);
ok(restoredTenant.config.doors.length === 1 && restoredTenant.config.doors[0].name === 'Hydrated Villa',
  'restored tenant properties loaded');
ok(restoredTenant.store.completions['job-hyd-1']?.note === 'Ready early',
  'restored turnover completions merged from PostgreSQL');
ok(restoredTenant.store.completions['job-hyd-1']?.photoDataUrl === 'data:image/png;base64,iVBORw0KGgo='
  && restoredTenant.store.completions['job-hyd-1']?.hasPhoto === undefined,
  'restore fills proof photos from turnover_completions into photo-less store_json');
ok(restoredTenant.store.completions['job-hyd-1']?.sqlSynced === true,
  'completions restored from turnover_completions are marked sqlSynced');
ok(restoredTenant.store.completions['job-hyd-new']?.photoDataUrl === 'data:image/png;base64,TkVX'
  && !restoredTenant.store.completions['job-hyd-new']?.sqlSynced,
  'restore keeps an unsynced replacement photo over the stale row and leaves it for backfill');
ok(!restoredTenant.store.completions['job-hyd-rm']?.photoDataUrl
  && !restoredTenant.store.completions['job-hyd-rm']?.sqlSynced,
  'restore does not bring back a removed photo from a stale row');
{
  const sj = storeJsonForSql({ completions: {
    a: { jobId: 'a', photoDataUrl: 'data:image/png;base64,AA', sqlSynced: true },
    b: { jobId: 'b', photoDataUrl: 'data:image/png;base64,BB' },
    c: { jobId: 'c', note: 'no photo' },
  } });
  ok(sj.completions.a.photoDataUrl === undefined && sj.completions.a.hasPhoto === true,
    'store_json drops photos already confirmed in turnover_completions');
  ok(sj.completions.b.photoDataUrl === 'data:image/png;base64,BB',
    'store_json keeps photos not yet confirmed in turnover_completions');
  ok(sj.completions.c.hasPhoto === false, 'store_json marks completions without photos');
}
const restoredOptOutStore = createSmsOptOutStore(hydDataDir);
ok(restoredOptOutStore.isOptedOut('+15559990000') === true,
  'restored SMS opt-out list blocks opted-out phone');

// ---------- 3. Live HTTP server test WITHOUT TB_TEST_ALLOW_LOOPBACK_ICAL ----------
console.log('\n=== 3. Live server: /privacy, /terms, strict SSRF, SMS consent & Twilio STOP webhook ===');
const twilioCalls = [];
const mockTwilioSrv = createServer((req, res) => {
  let body = '';
  req.on('data', c => { body += c; });
  req.on('end', () => {
    twilioCalls.push({ url: req.url, params: new URLSearchParams(body) });
    res.writeHead(201, { 'Content-Type': 'application/json' });
    res.end(JSON.stringify({ sid: `SM_TEST_${twilioCalls.length}`, status: 'queued' }));
  });
});
await new Promise(r => mockTwilioSrv.listen(0, '127.0.0.1', r));
const twilioPort = mockTwilioSrv.address().port;

const PORT = 19200 + Math.floor(Math.random() * 500);
const BASE = `http://127.0.0.1:${PORT}`;
const SERVER_DATA = mkdtempSync(join(TMP, 'srv-'));
const TWILIO_TOKEN = 'test-twilio-auth-token-12345';
const LIC_SECRET = 'phase5-license-secret';

const srvEnv = { ...process.env };
delete srvEnv.TB_TEST_ALLOW_LOOPBACK_ICAL;
Object.assign(srvEnv, {
  PORT: String(PORT),
  HOST: '127.0.0.1',
  DATA_DIR: SERVER_DATA,
  HOSTED_MODE: 'true',
  SESSION_SECRET: 'phase5-session-secret-012345',
  SQL_HOST: '',
  LICENSE_SIGNING_SECRET: LIC_SECRET,
  TWILIO_ACCOUNT_SID: 'AC_PHASE5_TEST',
  TWILIO_AUTH_TOKEN: TWILIO_TOKEN,
  TWILIO_FROM_NUMBER: '+15550001111',
  TWILIO_API_BASE: `http://127.0.0.1:${twilioPort}`,
  PUBLIC_APP_URL: BASE,
});

const srv = spawn(process.execPath, [join(HERE, 'server.js')], { env: srvEnv, stdio: ['ignore', 'pipe', 'pipe'] });
let srvLogs = '';
srv.stdout.on('data', d => { srvLogs += d.toString(); });
srv.stderr.on('data', d => { srvLogs += d.toString(); });

for (let i = 0; i < 60; i++) {
  try { if ((await fetch(`${BASE}/healthz`)).ok) break; } catch {}
  await new Promise(r => setTimeout(r, 100));
}

async function reqJson(p, { method = 'GET', body = null, cookie = '', headers = {} } = {}) {
  const h = { ...headers };
  if (cookie) h.Cookie = cookie;
  if (body != null) h['Content-Type'] = 'application/json';
  const r = await fetch(BASE + p, { method, headers: h, body: body != null ? JSON.stringify(body) : undefined });
  const text = await r.text();
  let json = null;
  try { json = JSON.parse(text); } catch {}
  const sc = r.headers.get('set-cookie') || '';
  const m = /tb_session=([^;]+)/.exec(sc);
  return { status: r.status, text, json, cookie: m ? `tb_session=${m[1]}` : '' };
}

try {
  // Public legal pages without auth
  const priv = await fetch(`${BASE}/privacy`);
  const privHtml = await priv.text();
  ok(priv.status === 200 && privHtml.includes('Privacy Policy'), 'GET /privacy returns 200 publicly');
  for (const term of ['iCal', 'proof photo', '/api/account/export', '/api/account/delete', 'Stripe', 'Resend', 'SendGrid', 'Twilio', 'Google Cloud', 'Firebase', 'STOP']) {
    ok(privHtml.includes(term), `/privacy covers "${term}"`);
  }

  const terms = await fetch(`${BASE}/terms`);
  const termsHtml = await terms.text();
  ok(terms.status === 200 && termsHtml.includes('Terms of Service') && termsHtml.includes('/privacy'), 'GET /terms returns 200 publicly and links /privacy');

  const indexHtml = readFileSync(join(ROOT, 'index.html'), 'utf8');
  ok(indexHtml.includes('class="land-foot"') && indexHtml.includes('href="/privacy"') && indexHtml.includes('href="/terms"'),
    'landing page & signup view link /privacy and /terms');

  // Sign up host and check SSRF blocking
  const signup = await reqJson('/api/signup', {
    method: 'POST',
    body: { name: 'Host Five', email: 'host5@example.com', password: 'password5555' },
  });
  ok(signup.status === 201 && !!signup.cookie, 'host signs up');
  const cookie = signup.cookie;

  const ssrfTargets = [
    `http://127.0.0.1:${PORT}/sample.ics`,
    `http://localhost:${PORT}/sample.ics`,
    'http://10.0.0.1/cal.ics',
    'http://172.16.0.1/cal.ics',
    'http://192.168.1.1/cal.ics',
    'http://169.254.169.254/latest/meta-data/',
    'http://metadata.google.internal/computeMetadata/v1/',
    'http://[::1]/cal.ics',
    'http://[fc00::1]/cal.ics',
    'http://[fe80::1]/cal.ics',
    'http://[::ffff:127.0.0.1]/cal.ics',
    'file:///etc/passwd',
  ];
  for (const badUrl of ssrfTargets) {
    const chk = await reqJson('/api/setup/check', { method: 'POST', cookie, body: { ical: badUrl } });
    ok(chk.status === 400 && chk.json?.ok === false, `POST /api/setup/check blocks SSRF URL ${badUrl}`, `${chk.status} ${JSON.stringify(chk.json)}`);
    const addP = await reqJson('/api/setup/property', { method: 'POST', cookie, body: { name: 'Bad Prop', ical: badUrl } });
    ok(addP.status === 400, `POST /api/setup/property blocks SSRF URL ${badUrl}`, `${addP.status}`);
  }

  // Cleaner SMS opt-in validation
  const missingConsent = await reqJson('/api/setup/cleaner', {
    method: 'POST',
    cookie,
    body: { name: 'Rosa M.', email: 'rosa@example.com', phone: '+15551234567', channels: ['email', 'sms'] },
  });
  ok(missingConsent.status === 400, 'rejects enabling SMS without explicit smsConsent: true');

  const falseConsent = await reqJson('/api/setup/cleaner', {
    method: 'POST',
    cookie,
    body: { name: 'Rosa M.', email: 'rosa@example.com', phone: '+15551234567', channels: ['sms'], smsConsent: false },
  });
  ok(falseConsent.status === 400, 'rejects SMS when smsConsent is false');

  const okCleaner = await reqJson('/api/setup/cleaner', {
    method: 'POST',
    cookie,
    body: { name: 'Rosa M.', email: 'rosa@example.com', phone: '+15551234567', channels: ['sms'], smsConsent: true },
  });
  ok(okCleaner.status === 200 && okCleaner.json?.cleaner?.smsConsent === true, 'saves cleaner with explicit smsConsent: true');

  const phoneChangeNoConsent = await reqJson('/api/setup/cleaner/update', {
    method: 'POST',
    cookie,
    body: { originalName: 'Rosa M.', phone: '+15557654321', channels: ['sms'] },
  });
  ok(phoneChangeNoConsent.status === 400, 'requires re-confirming smsConsent when cleaner phone number changes');

  // Upgrade to Pro so SMS quota > 0, then send test SMS
  const proKey = mintLicenseKey(LIC_SECRET, 'PHASE5');
  const red = await reqJson('/api/billing/redeem', { method: 'POST', cookie, body: { licenseKey: proKey } });
  ok(red.status === 200 && red.json?.user?.plan === 'pro', 'host upgraded to Pro via license');

  // Hosted: the host's checkbox alone does not start texts; the cleaner must opt in on their own link.
  const t0 = await reqJson('/api/notifications/test', { method: 'POST', cookie, body: { cleanerName: 'Rosa M.' } });
  ok(t0.json?.results?.[0]?.status === 'blocked' && /turn on text alerts/i.test(t0.json?.results?.[0]?.error || '') && twilioCalls.length === 0,
    'SMS blocked until the cleaner opts in on their own link', JSON.stringify(t0.json));
  const stRosa = await reqJson('/api/state', { cookie });
  const rosaLink = (stRosa.json?.cleaners || []).find(c => c.name === 'Rosa M.')?.link || '';
  const rosaTok = rosaLink.replace(/^\/c\//, '');
  ok(Boolean(rosaTok), 'host state exposes the cleaner link');
  const cView = await reqJson(`/api/c/${rosaTok}`);
  ok(cView.json?.sms?.required === true && cView.json?.sms?.optedIn === false && cView.json?.sms?.phoneLast4 === '4567'
    && /Reply STOP to opt out, HELP for help/.test(cView.json?.sms?.consentText || ''),
    'cleaner page offers SMS opt-in with consent wording');
  ok(cView.json?.sms?.hostEnabled === true, 'cleaner page reports the host has SMS on for this cleaner');

  // Host has SMS off for this cleaner: the card cannot opt in and no confirmation text goes out.
  const smsOff = await reqJson('/api/setup/cleaner/update', { method: 'POST', cookie, body: { originalName: 'Rosa M.', channels: ['email'] } });
  ok(smsOff.status === 200, 'host turns SMS off for the cleaner', JSON.stringify(smsOff.json));
  const viewOff = await reqJson(`/api/c/${rosaTok}`);
  ok(viewOff.json?.sms?.hostEnabled === false && viewOff.json?.sms?.optedIn === false,
    'cleaner page reports host SMS off', JSON.stringify(viewOff.json?.sms));
  const optInWhileOff = await reqJson(`/api/c/${rosaTok}/sms`, { method: 'POST', body: { optIn: true, agree: true } });
  ok(optInWhileOff.status === 409 && optInWhileOff.json?.hostEnabled === false && twilioCalls.length === 0,
    'opt-in is refused, and nothing is texted, while the host has SMS off', JSON.stringify(optInWhileOff.json));
  const pausedAlerts = await reqJson('/api/setup/cleaner/update', { method: 'POST', cookie, body: { originalName: 'Rosa M.', channels: ['sms'], notifyEnabled: false } });
  const viewPaused = await reqJson(`/api/c/${rosaTok}`);
  ok(pausedAlerts.status === 200 && viewPaused.json?.sms?.hostEnabled === false,
    'host pausing all alerts for the cleaner also counts as SMS off', JSON.stringify(pausedAlerts.json));
  const smsBackOn = await reqJson('/api/setup/cleaner/update', { method: 'POST', cookie, body: { originalName: 'Rosa M.', channels: ['sms'], notifyEnabled: true } });
  const viewOn = await reqJson(`/api/c/${rosaTok}`);
  ok(smsBackOn.status === 200 && viewOn.json?.sms?.hostEnabled === true, 'host turns SMS back on', JSON.stringify(smsBackOn.json));

  const noAgree = await reqJson(`/api/c/${rosaTok}/sms`, { method: 'POST', body: { optIn: true } });
  ok(noAgree.status === 400, 'cleaner opt-in requires ticking the consent box');
  const optIn = await reqJson(`/api/c/${rosaTok}/sms`, { method: 'POST', body: { optIn: true, agree: true } });
  ok(optIn.status === 200 && optIn.json?.optedIn === true && optIn.json?.confirmation?.ok === true
    && twilioCalls.length === 1 && /signed up for turnover alerts/.test(twilioCalls[0].params.get('Body') || ''),
    'cleaner opt-in saved and a confirmation text is sent', JSON.stringify(optIn.json));
  const again = await reqJson(`/api/c/${rosaTok}/sms`, { method: 'POST', body: { optIn: true, agree: true } });
  await reqJson(`/api/c/${rosaTok}/sms`, { method: 'POST', body: { optIn: false } });
  const reOptIn = await reqJson(`/api/c/${rosaTok}/sms`, { method: 'POST', body: { optIn: true, agree: true } });
  ok(again.status === 200 && again.json?.confirmation === null && reOptIn.status === 200 && reOptIn.json?.confirmation === null
    && twilioCalls.length === 1,
    'repeat or toggled opt-ins do not send more confirmation texts (24h, saved)');
  const stAfterOptIn = await reqJson('/api/state', { cookie });
  ok((stAfterOptIn.json?.cleaners || []).find(c => c.name === 'Rosa M.')?.smsCleanerOptedIn === true,
    'host board sees the cleaner opted in');

  const t1 = await reqJson('/api/notifications/test', { method: 'POST', cookie, body: { cleanerName: 'Rosa M.' } });
  ok(t1.status === 200 && t1.json?.results?.[0]?.status === 'sent', 'sends test SMS before STOP', JSON.stringify(t1.json));
  ok(twilioCalls.length === 2 && twilioCalls[1].params.get('Body')?.endsWith('Reply STOP to unsubscribe'),
    'mock Twilio received outbound SMS ending with Reply STOP to unsubscribe', twilioCalls[1]?.params?.get('Body'));

  const smsPage = await fetch(`${BASE}/sms`);
  const smsHtml = await smsPage.text();
  ok(smsPage.status === 200 && smsHtml.includes('SMS Turnover Alerts') && smsHtml.includes('Reply STOP to opt out, HELP for help')
    && smsHtml.includes('/privacy') && smsHtml.includes('/terms'),
    'GET /sms public program page shows the opt-in wording, STOP/HELP and policy links');

  // Twilio webhook signature verification + STOP blocking
  const hookUrl = `${BASE}/webhooks/twilio/sms`;
  const stopParams = new URLSearchParams({ From: '+15551234567', To: '+15550001111', Body: 'STOP' });

  const badSigRes = await fetch(hookUrl, {
    method: 'POST',
    headers: { 'Content-Type': 'application/x-www-form-urlencoded', 'X-Twilio-Signature': 'invalid-sig==' },
    body: stopParams.toString(),
  });
  ok(badSigRes.status === 403, 'Twilio webhook rejects invalid X-Twilio-Signature with 403');

  const validStopSig = twilioSig(hookUrl, stopParams, TWILIO_TOKEN);
  const stopRes = await fetch(hookUrl, {
    method: 'POST',
    headers: { 'Content-Type': 'application/x-www-form-urlencoded', 'X-Twilio-Signature': validStopSig },
    body: stopParams.toString(),
  });
  const stopXml = await stopRes.text();
  ok(stopRes.status === 200 && stopXml.includes('<Response></Response>'), 'signed Twilio STOP webhook returns 200 TwiML');

  const stAfterStop = await reqJson('/api/state', { cookie });
  const rosaAfterStop = stAfterStop.json?.cleaners?.find(c => c.name === 'Rosa M.');
  ok(rosaAfterStop?.smsOptedOut === true, 'cleaner marked smsOptedOut: true in /api/state');
  ok(existsSync(join(SERVER_DATA, 'sms-opt-outs.json')) && readFileSync(join(SERVER_DATA, 'sms-opt-outs.json'), 'utf8').includes('+15551234567'),
    'sms-opt-outs.json persists opted-out phone number');

  const tBlocked = await reqJson('/api/notifications/test', { method: 'POST', cookie, body: { cleanerName: 'Rosa M.' } });
  ok(tBlocked.status === 200 && tBlocked.json?.results?.[0]?.status === 'blocked',
    'SMS delivery is blocked after STOP', JSON.stringify(tBlocked.json));
  ok(twilioCalls.length === 2, 'mock Twilio received zero outbound requests after STOP');

  // Verify START clears opt-out
  const startParams = new URLSearchParams({ From: '+15551234567', To: '+15550001111', Body: 'START' });
  const validStartSig = twilioSig(hookUrl, startParams, TWILIO_TOKEN);
  const startRes = await fetch(hookUrl, {
    method: 'POST',
    headers: { 'Content-Type': 'application/x-www-form-urlencoded', 'X-Twilio-Signature': validStartSig },
    body: startParams.toString(),
  });
  ok(startRes.status === 200, 'signed Twilio START webhook returns 200');
  const stAfterStart = await reqJson('/api/state', { cookie });
  ok(stAfterStart.json?.cleaners?.find(c => c.name === 'Rosa M.')?.smsOptedOut === false, 'START clears cleaner smsOptedOut');

  const tResumed = await reqJson('/api/notifications/test', { method: 'POST', cookie, body: { cleanerName: 'Rosa M.' } });
  ok(tResumed.status === 200 && tResumed.json?.results?.[0]?.status === 'sent' && twilioCalls.length === 3,
    'SMS resumes cleanly after START');

  ok(verifyTwilioWebhookSignature({ requestUrl: hookUrl, params: stopParams, signature: validStopSig, authToken: TWILIO_TOKEN }).ok,
    'verifyTwilioWebhookSignature validates exact HMAC-SHA1 signature');

  console.log(`\nPhase 5 tests complete: ${passed} passed.`);
} finally {
  srv.kill('SIGTERM');
  mockTwilioSrv.close();
  try { rmSync(TMP, { recursive: true, force: true }); } catch {}
}
