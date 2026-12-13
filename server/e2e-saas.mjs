/* End-to-end test for Phase 1 multi-tenant SaaS mode (HOSTED_MODE=true):
   - bcrypt user accounts (signup validation, duplicate check, password hashing on disk)
   - isolated per-tenant data directories (${DATA_DIR}/tenants/{userId}/)
   - tenant isolation across properties, shares, cleaners, and mutations
   - Free-tier 1-property limit (403 on 2nd property, edit allowed, delete frees slot)
   - public share links (/s/:token, .ics) and cleaner links (/c/:token) across tenants
   - logout and /api/demo isolation */
import assert from 'node:assert/strict';
import { createServer } from 'node:http';
import { spawn } from 'node:child_process';
import { mkdtempSync, readFileSync, existsSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { sampleFeed } from './sample-feed.js';

const PORT = 8795;
const ICAL_PORT = 8895;
const BASE = `http://127.0.0.1:${PORT}`;
const TMP = mkdtempSync(join(tmpdir(), 'tb-saas-'));

let icalServer, srv, errOut = '';

async function req(path, { method = 'GET', body, cookie, bearer } = {}) {
  const headers = {};
  if (body !== undefined) headers['Content-Type'] = 'application/json';
  if (cookie) headers.Cookie = cookie;
  if (bearer) headers.Authorization = `Bearer ${bearer}`;
  const r = await fetch(BASE + path, {
    method,
    headers,
    body: body !== undefined ? JSON.stringify(body) : undefined,
  });
  const text = await r.text();
  let json = null;
  try { json = JSON.parse(text) } catch {}
  const setCookie = r.headers.getSetCookie ? r.headers.getSetCookie() : [r.headers.get('set-cookie')].filter(Boolean);
  const sessionPair = setCookie.map(c => c.split(';')[0]).find(c => c.startsWith('tb_session='));
  return { status: r.status, text, json, setCookie, sessionCookie: sessionPair || null };
}

try {
  // Local mock iCal server
  icalServer = createServer((rq, rs) => {
    const u = new URL(rq.url, 'http://x');
    const unit = u.searchParams.get('unit') || 'harbour';
    rs.writeHead(200, { 'Content-Type': 'text/calendar' });
    rs.end(sampleFeed(unit));
  });
  await new Promise(r => icalServer.listen(ICAL_PORT, '127.0.0.1', r));

  // Spawn Turn Board in HOSTED_MODE
  srv = spawn(process.execPath, ['server/server.js', '--port', String(PORT)], {
    env: {
      ...process.env,
      HOSTED_MODE: 'true',
      DATA_DIR: TMP,
      SESSION_SECRET: 'e2e-saas-secret-key',
      ADMIN_PASSWORD: '',
      TB_TEST_ALLOW_LOOPBACK_ICAL: '1',
      SQL_HOST: '',
    },
    stdio: ['ignore', 'pipe', 'pipe'],
  });
  srv.stderr.on('data', d => errOut += d);

  for (let i = 0; i < 40; i++) {
    try {
      const r = await fetch(`${BASE}/api/state`);
      if (r.ok) break;
    } catch {}
    await new Promise(r => setTimeout(r, 100));
  }

  // 1. Unauthenticated state + login/signup routes
  const anon = await req('/api/state');
  assert.equal(anon.status, 200);
  assert.deepEqual(anon.json, { needLogin: true, canSetUp: false, hostedMode: true });
  assert.equal((await req('/login')).status, 200);
  assert.equal((await req('/signup')).status, 200);
  assert.equal((await req('/api/me')).status, 401);

  // 2. Signup validation & bcrypt hashing
  assert.equal((await req('/api/signup', { method: 'POST', body: { email: 'not-an-email', password: 'password123' } })).status, 400);
  assert.equal((await req('/api/signup', { method: 'POST', body: { email: 'alice@example.com', password: 'short' } })).status, 400);

  const aliceUp = await req('/api/signup', {
    method: 'POST',
    body: { name: 'Alice Host', email: 'Alice@Example.com', password: 'alice-secret-password' },
  });
  assert.equal(aliceUp.status, 201, `Expected 201, got ${aliceUp.status}: ${aliceUp.text}`);
  assert.equal(aliceUp.json.user.email, 'alice@example.com');
  assert.equal(aliceUp.json.user.plan, 'free');
  assert.equal(aliceUp.json.user.propertyLimit, 1);
  assert.ok(aliceUp.json.token, 'signup returns bearer token');
  assert.ok(aliceUp.sessionCookie, 'signup sets tb_session cookie');
  const aliceId = aliceUp.json.user.id;
  const aliceCookie = aliceUp.sessionCookie;
  const aliceToken = aliceUp.json.token;

  // Duplicate email (case-insensitive)
  const dup = await req('/api/signup', {
    method: 'POST',
    body: { email: 'ALICE@example.com', password: 'another-password-123' },
  });
  assert.equal(dup.status, 409);

  // Check users.json stores bcrypt hash (never plaintext) and isolated tenant dir exists
  const usersRaw = readFileSync(join(TMP, 'users.json'), 'utf8');
  assert.ok(!usersRaw.includes('alice-secret-password'), 'plaintext password must never appear on disk');
  const usersJson = JSON.parse(usersRaw);
  assert.match(usersJson.users[0].passwordHash, /^\$2[ab]\$12\$/, 'password must be bcrypt cost 12');
  assert.ok(existsSync(join(TMP, 'tenants', aliceId, 'config.json')), 'isolated tenant config created');

  // 3. Login tests (bad password, unknown user, valid login)
  assert.equal((await req('/api/login', { method: 'POST', body: { email: 'alice@example.com', password: 'wrong-password' } })).status, 401);
  assert.equal((await req('/api/login', { method: 'POST', body: { email: 'nobody@example.com', password: 'wrong-password' } })).status, 401);
  const aliceIn = await req('/api/login', { method: 'POST', body: { email: 'alice@example.com', password: 'alice-secret-password' } });
  assert.equal(aliceIn.status, 200);
  assert.ok(aliceIn.sessionCookie && aliceIn.json.token);

  // /api/me works via cookie and bearer
  assert.equal((await req('/api/me', { cookie: aliceCookie })).json.user.id, aliceId);
  assert.equal((await req('/api/me', { bearer: aliceToken })).json.user.id, aliceId);

  // 4. Alice adds 1 property, 1 cleaner, 1 share link
  const p1 = await req('/api/setup/property', {
    method: 'POST',
    cookie: aliceCookie,
    body: { name: 'Harbour Studio', cleaner: 'Rosa M.', ical: `http://127.0.0.1:${ICAL_PORT}/?unit=harbour` },
  });
  assert.equal(p1.status, 200, p1.text);
  const aliceDoorId = p1.json.property.id;

  const cl1 = await req('/api/setup/cleaner', {
    method: 'POST',
    cookie: aliceCookie,
    body: { name: 'Rosa M.', email: 'rosa@example.com', channels: ['email'] },
  });
  assert.equal(cl1.status, 200, cl1.text);
  const rosaLink = cl1.json.cleaner.link;

  const sh1 = await req('/api/shares/new', {
    method: 'POST',
    cookie: aliceCookie,
    body: { name: 'Alice Cleaner Link' },
  });
  assert.equal(sh1.status, 200, sh1.text);
  const aliceShareLink = sh1.json.share.link;

  // 5. Free-tier 1-property limit enforcement
  const p2 = await req('/api/setup/property', {
    method: 'POST',
    cookie: aliceCookie,
    body: { name: 'Second Villa', cleaner: 'Rosa M.', ical: `http://127.0.0.1:${ICAL_PORT}/?unit=cedar` },
  });
  assert.equal(p2.status, 403, 'Free user must be blocked on 2nd property');
  assert.equal(p2.json.code, 'PROPERTY_LIMIT');
  assert.equal(p2.json.limit, 1);

  // Editing Alice's existing property is still allowed
  const p1Edit = await req('/api/setup/property', {
    method: 'POST',
    cookie: aliceCookie,
    body: { id: aliceDoorId, name: 'Harbour Studio Updated', cleaner: 'Rosa M.', ical: `http://127.0.0.1:${ICAL_PORT}/?unit=harbour` },
  });
  assert.equal(p1Edit.status, 200, p1Edit.text);

  // 6. Tenant isolation: Bob signs up and sees zero of Alice's data
  const bobUp = await req('/api/signup', {
    method: 'POST',
    body: { name: 'Bob Host', email: 'bob@example.com', password: 'bob-secret-password' },
  });
  assert.equal(bobUp.status, 201);
  const bobId = bobUp.json.user.id;
  const bobCookie = bobUp.sessionCookie;
  assert.notEqual(bobId, aliceId);
  assert.ok(existsSync(join(TMP, 'tenants', bobId, 'config.json')));

  const bobState = await req('/api/state', { cookie: bobCookie });
  assert.equal(bobState.json.doors.length, 0, 'Bob must not see Alice doors');
  assert.equal(bobState.json.shares.length, 0, 'Bob must not see Alice shares');
  assert.equal(bobState.json.cleaners.length, 0, 'Bob must not see Alice cleaners');

  // Bob cannot delete Alice's property
  const bobDelAlice = await req('/api/setup/property/delete', {
    method: 'POST',
    cookie: bobCookie,
    body: { id: aliceDoorId },
  });
  assert.equal(bobDelAlice.status, 404);

  // Bob adds his own 1 property (Free tier allows 1 per user)
  const bobProp = await req('/api/setup/property', {
    method: 'POST',
    cookie: bobCookie,
    body: { name: 'Cedar House', cleaner: 'Ade K.', ical: `http://127.0.0.1:${ICAL_PORT}/?unit=cedar` },
  });
  assert.equal(bobProp.status, 200, bobProp.text);

  // Alice still sees only her property
  const aliceState = await req('/api/state', { cookie: aliceCookie });
  assert.equal(aliceState.json.doors.length, 1);
  assert.equal(aliceState.json.doors[0].name, 'Harbour Studio Updated');

  // 7. Public share link + .ics + cleaner link work without login and stay scoped to Alice
  const pubPage = await req(aliceShareLink);
  assert.equal(pubPage.status, 200);
  const pubApi = await req('/api' + aliceShareLink);
  assert.equal(pubApi.status, 200);
  assert.ok(pubApi.json.jobs.length > 0);
  assert.ok(pubApi.json.jobs.every(j => j.door === 'Harbour Studio Updated'), 'share must only expose Alice property');

  const pubIcs = await req(aliceShareLink + '.ics');
  assert.equal(pubIcs.status, 200);
  assert.ok(pubIcs.text.includes('BEGIN:VCALENDAR') && pubIcs.text.includes('Harbour Studio Updated'));
  assert.ok(!pubIcs.text.includes('Cedar House'), 'share .ics must not leak Bob property');

  const pubCleaner = await req(rosaLink);
  assert.equal(pubCleaner.status, 200);
  const pubCleanerApi = await req('/api' + rosaLink);
  assert.equal(pubCleanerApi.status, 200);
  assert.equal(pubCleanerApi.json.cleaner.name, 'Rosa M.');
  assert.ok(pubCleanerApi.json.jobs.every(j => j.door === 'Harbour Studio Updated'));

  // 8. Deleting Alice's 1st property frees her Free-tier slot
  const del1 = await req('/api/setup/property/delete', {
    method: 'POST',
    cookie: aliceCookie,
    body: { id: aliceDoorId },
  });
  assert.equal(del1.status, 200);
  const replacement = await req('/api/setup/property', {
    method: 'POST',
    cookie: aliceCookie,
    body: { name: 'Lakeview Loft', cleaner: 'Rosa M.', ical: `http://127.0.0.1:${ICAL_PORT}/?unit=lakeview` },
  });
  assert.equal(replacement.status, 200, 'Deleting 1st property must free Free-tier slot');

  // 9. /api/demo leaks no tenant emails, properties, or tokens
  const demo = await req('/api/demo');
  assert.equal(demo.status, 200);
  assert.ok(!demo.text.includes('alice@example.com') && !demo.text.includes('bob@example.com'));
  assert.ok(!demo.text.includes('Harbour Studio Updated'));

  // 10. Logout clears cookie
  const out = await req('/api/logout', { method: 'POST', cookie: aliceCookie });
  assert.equal(out.status, 200);
  assert.ok(out.setCookie.some(c => c.startsWith('tb_session=;') && c.includes('Max-Age=0')));

  console.log('✓ multi-tenant SaaS auth, tenant isolation, bcrypt hashing, and Free-tier limit all passed');
} catch (err) {
  console.error(err);
  if (errOut) console.error('Server stderr:', errOut);
  process.exitCode = 1;
} finally {
  try { srv && srv.kill('SIGTERM') } catch {}
  try { icalServer && icalServer.close() } catch {}
  try { rmSync(TMP, { recursive: true, force: true }) } catch {}
}
