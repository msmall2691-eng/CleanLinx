/* End-to-end test for Phase 2 Billing:
   - Stripe Checkout session creation + Billing Portal + session sync verification
   - Signed Stripe Webhooks (signature/replay rejection, upgrade on checkout.session.completed, downgrade on subscription.deleted)
   - Pro License Keys (signed TBPRO-... keys + static PRO_LICENSE_KEYS, single-account claim enforcement, SHA-256 hash storage)
   - Unlimited properties unlocked for Pro users (and preserved safely on downgrade) */
import assert from 'node:assert/strict';
import { createServer } from 'node:http';
import { createHmac } from 'node:crypto';
import { spawn } from 'node:child_process';
import { mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { sampleFeed } from './sample-feed.js';
import { mintLicenseKey, createCheckoutSession, isActiveSubscriptionStatus, isMissingStripeCustomerError } from './billing.js';

const PORT = 8796;
const ICAL_PORT = 8896;
const STRIPE_PORT = 8897;
const BASE = `http://127.0.0.1:${PORT}`;
const TMP = mkdtempSync(join(tmpdir(), 'tb-bill-'));

const WEBHOOK_SECRET = 'whsec_test_turnboard_secret';
const LICENSE_SECRET = 'test_license_signing_secret_123';
const STATIC_KEY = 'STATIC-PRO-KEY-987654';

let icalServer, stripeServer, srv, errOut = '';
const stripeCalls = [];
const mockSessions = new Map();
const deletedCustomers = new Set();

function signStripe(rawBody, ts = Math.floor(Date.now() / 1000), secret = WEBHOOK_SECRET) {
  const sig = createHmac('sha256', secret).update(`${ts}.${rawBody}`, 'utf8').digest('hex');
  return `t=${ts},v1=${sig}`;
}

async function req(path, { method = 'GET', body, rawBody, headers: extra = {}, cookie } = {}) {
  const headers = { ...extra };
  if (cookie) headers.Cookie = cookie;
  let payload;
  if (rawBody !== undefined) {
    payload = rawBody;
    headers['Content-Type'] ||= 'application/json';
  } else if (body !== undefined) {
    payload = JSON.stringify(body);
    headers['Content-Type'] = 'application/json';
  }
  const r = await fetch(BASE + path, { method, headers, body: payload });
  const text = await r.text();
  let json = null;
  try { json = JSON.parse(text); } catch {}
  const setCookie = r.headers.getSetCookie ? r.headers.getSetCookie() : [r.headers.get('set-cookie')].filter(Boolean);
  const sessionCookie = setCookie.map(c => c.split(';')[0]).find(c => c.startsWith('tb_session=')) || null;
  return { status: r.status, text, json, sessionCookie };
}

try {
  // 1. Mock iCal server
  icalServer = createServer((rq, rs) => {
    const u = new URL(rq.url, 'http://x');
    rs.writeHead(200, { 'Content-Type': 'text/calendar' });
    rs.end(sampleFeed(u.searchParams.get('unit') || 'harbour'));
  });
  await new Promise(r => icalServer.listen(ICAL_PORT, '127.0.0.1', r));

  // 2. Mock Stripe API server
  stripeServer = createServer((rq, rs) => {
    let raw = '';
    rq.on('data', c => raw += c);
    rq.on('end', () => {
      stripeCalls.push({ method: rq.method, url: rq.url, auth: rq.headers.authorization, body: raw });
      if (rq.headers.authorization !== 'Bearer sk_test_mock_key') {
        rs.writeHead(401, { 'Content-Type': 'application/json' });
        return rs.end(JSON.stringify({ error: { message: 'Invalid API key' } }));
      }
      if (rq.method === 'POST' && rq.url === '/v1/checkout/sessions') {
        const p = new URLSearchParams(raw);
        if (p.get('customer') && deletedCustomers.has(p.get('customer'))) {
          rs.writeHead(400, { 'Content-Type': 'application/json' });
          return rs.end(JSON.stringify({ error: { code: 'resource_missing', param: 'customer', message: `No such customer: '${p.get('customer')}'` } }));
        }
        const id = 'cs_test_' + Math.random().toString(36).slice(2, 12);
        const session = {
          id,
          url: `https://checkout.stripe.com/c/pay/${id}`,
          client_reference_id: p.get('client_reference_id'),
          metadata: { userId: p.get('metadata[userId]') },
          customer: p.get('customer') || 'cus_mock_' + id.slice(-6),
          subscription: 'sub_mock_' + id.slice(-6),
          payment_status: 'paid',
          status: 'complete',
        };
        mockSessions.set(id, session);
        rs.writeHead(200, { 'Content-Type': 'application/json' });
        return rs.end(JSON.stringify(session));
      }
      if (rq.method === 'GET' && rq.url.startsWith('/v1/checkout/sessions/')) {
        const id = decodeURIComponent(rq.url.slice('/v1/checkout/sessions/'.length));
        const session = mockSessions.get(id);
        if (!session) {
          rs.writeHead(404, { 'Content-Type': 'application/json' });
          return rs.end(JSON.stringify({ error: { message: 'No such checkout session' } }));
        }
        rs.writeHead(200, { 'Content-Type': 'application/json' });
        return rs.end(JSON.stringify(session));
      }
      if (rq.method === 'POST' && rq.url === '/v1/billing_portal/sessions') {
        const p = new URLSearchParams(raw);
        if (deletedCustomers.has(p.get('customer'))) {
          rs.writeHead(400, { 'Content-Type': 'application/json' });
          return rs.end(JSON.stringify({ error: { code: 'resource_missing', param: 'customer', message: `No such customer: '${p.get('customer')}'` } }));
        }
        rs.writeHead(200, { 'Content-Type': 'application/json' });
        return rs.end(JSON.stringify({
          id: 'bps_test_1',
          url: `https://billing.stripe.com/p/session/${p.get('customer')}`,
        }));
      }
      rs.writeHead(404, { 'Content-Type': 'application/json' });
      rs.end(JSON.stringify({ error: { message: 'Unhandled mock route' } }));
    });
  });
  await new Promise(r => stripeServer.listen(STRIPE_PORT, '127.0.0.1', r));

  // 3. Spawn Turn Board server in HOSTED_MODE with mock Stripe + License secrets
  srv = spawn(process.execPath, ['server/server.js', '--port', String(PORT)], {
    env: {
      ...process.env,
      HOSTED_MODE: 'true',
      DATA_DIR: TMP,
      SESSION_SECRET: 'e2e-billing-session-secret',
      STRIPE_API_BASE: `http://127.0.0.1:${STRIPE_PORT}`,
      STRIPE_SECRET_KEY: 'sk_test_mock_key',
      STRIPE_PRICE_ID: 'price_test_pro_monthly',
      STRIPE_WEBHOOK_SECRET: WEBHOOK_SECRET,
      STRIPE_PRO_PRICE_LABEL: '$19/mo',
      LICENSE_SIGNING_SECRET: LICENSE_SECRET,
      PRO_LICENSE_KEYS: STATIC_KEY,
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

  // Unauthenticated billing endpoints rejected
  assert.equal((await req('/api/billing/status')).status, 401);
  assert.equal((await req('/api/billing/checkout', { method: 'POST', body: {} })).status, 401);
  assert.equal((await req('/api/billing/portal', { method: 'POST', body: {} })).status, 401);
  assert.equal((await req('/api/billing/redeem', { method: 'POST', body: { licenseKey: STATIC_KEY } })).status, 401);

  // Sign up Alice
  const aliceUp = await req('/api/signup', {
    method: 'POST',
    body: { name: 'Alice', email: 'alice@example.com', password: 'password1234' },
  });
  assert.equal(aliceUp.status, 201);
  const aliceId = aliceUp.json.user.id;
  const aliceCookie = aliceUp.sessionCookie;

  // Verify billing status in /api/state
  const st0 = await req('/api/state', { cookie: aliceCookie });
  assert.equal(st0.json.billing.stripeConfigured, true);
  assert.equal(st0.json.billing.licenseConfigured, true);
  assert.equal(st0.json.billing.priceLabel, '$19/mo');

  // Alice adds 1st property; 2nd property blocked on Free
  assert.equal((await req('/api/setup/property', {
    method: 'POST', cookie: aliceCookie,
    body: { name: 'Unit 1', ical: `http://127.0.0.1:${ICAL_PORT}/?unit=harbour` },
  })).status, 200);
  assert.equal((await req('/api/setup/property', {
    method: 'POST', cookie: aliceCookie,
    body: { name: 'Unit 2', ical: `http://127.0.0.1:${ICAL_PORT}/?unit=cedar` },
  })).status, 403);

  // Stripe Checkout creation
  const co = await req('/api/billing/checkout', { method: 'POST', cookie: aliceCookie, body: {} });
  assert.equal(co.status, 200, co.text);
  assert.ok(co.json.url.startsWith('https://checkout.stripe.com/'));

  // Stripe Webhook security checks: missing sig, bad sig, stale timestamp
  const hookEvent = JSON.stringify({
    id: 'evt_1',
    type: 'checkout.session.completed',
    data: {
      object: {
        client_reference_id: aliceId,
        customer: 'cus_alice_123',
        subscription: 'sub_alice_123',
        payment_status: 'paid',
      },
    },
  });
  assert.equal((await req('/webhooks/stripe', { method: 'POST', rawBody: hookEvent })).status, 400);
  assert.equal((await req('/webhooks/stripe', {
    method: 'POST', rawBody: hookEvent,
    headers: { 'Stripe-Signature': signStripe(hookEvent, Math.floor(Date.now() / 1000), 'wrong_secret') },
  })).status, 400);
  assert.equal((await req('/webhooks/stripe', {
    method: 'POST', rawBody: hookEvent,
    headers: { 'Stripe-Signature': signStripe(hookEvent, Math.floor(Date.now() / 1000) - 600) },
  })).status, 400);

  // Valid signed webhook upgrades Alice to Pro
  const okHook = await req('/webhooks/stripe', {
    method: 'POST', rawBody: hookEvent,
    headers: { 'Stripe-Signature': signStripe(hookEvent) },
  });
  assert.equal(okHook.status, 200, okHook.text);

  // A multi-byte character split across two TCP chunks must not break the signature.
  {
    const { request } = await import('node:http');
    const evt = JSON.stringify({ id: 'evt_split', type: 'customer.updated', data: { object: { name: 'José Núñez' } } });
    const buf = Buffer.from(evt, 'utf8');
    const cut = buf.indexOf(Buffer.from('é', 'utf8')) + 1; // between the two bytes of é
    const status = await new Promise((resolve, reject) => {
      const rq = request(`${BASE}/webhooks/stripe`, { method: 'POST', headers: {
        'Content-Type': 'application/json', 'Content-Length': buf.length, 'Stripe-Signature': signStripe(evt) } },
        rs => { rs.resume(); rs.on('end', () => resolve(rs.statusCode)); });
      rq.on('error', reject);
      rq.write(buf.subarray(0, cut));
      setTimeout(() => rq.end(buf.subarray(cut)), 60);
    });
    assert.equal(status, 200, 'signed webhook split mid-character is accepted');
  }

  const stPro = await req('/api/state', { cookie: aliceCookie });
  assert.equal(stPro.json.user.plan, 'pro');
  assert.equal(stPro.json.user.propertyLimit, null);
  assert.equal(stPro.json.user.billingSource, 'stripe');
  assert.equal(stPro.json.user.hasStripeCustomer, true);

  // Alice can now add 2nd and 3rd properties!
  assert.equal((await req('/api/setup/property', {
    method: 'POST', cookie: aliceCookie,
    body: { name: 'Unit 2', ical: `http://127.0.0.1:${ICAL_PORT}/?unit=cedar` },
  })).status, 200);
  assert.equal((await req('/api/setup/property', {
    method: 'POST', cookie: aliceCookie,
    body: { name: 'Unit 3', ical: `http://127.0.0.1:${ICAL_PORT}/?unit=lakeview` },
  })).status, 200);

  // Alice opens Stripe Billing Portal
  const portal = await req('/api/billing/portal', { method: 'POST', cookie: aliceCookie, body: {} });
  assert.equal(portal.status, 200, portal.text);
  assert.equal(portal.json.url, 'https://billing.stripe.com/p/session/cus_alice_123');

  // Unit: optional trial is only offered to first-time customers, and status mapping
  {
    const saved = { ...process.env };
    Object.assign(process.env, { STRIPE_PRICE_ID: 'price_x', STRIPE_SECRET_KEY: 'sk_test_x', STRIPE_TRIAL_DAYS: '14', PUBLIC_APP_URL: 'https://turn-board.app' });
    const bodies = [];
    const fake = async (_u, init) => { bodies.push(String(init.body)); return new Response(JSON.stringify({ id: 'cs_1', url: 'https://checkout.stripe.com/x' }), { status: 200 }); };
    await createCheckoutSession({ user: { id: 'u_new', email: 'n@example.com' }, fetchImpl: fake });
    await createCheckoutSession({ user: { id: 'u_old', email: 'o@example.com', stripeCustomerId: 'cus_old' }, fetchImpl: fake });
    assert.ok(bodies[0].includes('trial_period_days%5D=14') || bodies[0].includes('trial_period_days]=14'), 'trial offered to a new customer');
    assert.ok(!bodies[1].includes('trial_period_days'), 'no second trial for a returning customer');
    for (const k of Object.keys(process.env)) if (!(k in saved)) delete process.env[k];
    Object.assign(process.env, saved);
    assert.deepEqual(['active', 'trialing', 'past_due', 'unpaid', 'canceled', 'incomplete_expired'].map(isActiveSubscriptionStatus),
      [true, true, true, false, false, false]);
  }

  // No free trial unless STRIPE_TRIAL_DAYS is set
  const coCall = stripeCalls.find(c => c.url.startsWith('/v1/checkout/sessions') && c.method === 'POST');
  assert.ok(coCall && !coCall.body.includes('trial_period_days'), 'checkout has no trial by default');

  // A failed renewal keeps Pro while Stripe retries (past_due), and a failed invoice alone never downgrades
  for (const [id, type, object] of [
    ['evt_pd1', 'invoice.payment_failed', { customer: 'cus_alice_123', subscription: 'sub_alice_123' }],
    ['evt_pd2', 'customer.subscription.updated', { id: 'sub_alice_123', customer: 'cus_alice_123', status: 'past_due' }],
  ]) {
    const ev = JSON.stringify({ id, type, created: Math.floor(Date.now() / 1000) - 10, data: { object } });
    assert.equal((await req('/webhooks/stripe', { method: 'POST', rawBody: ev, headers: { 'Stripe-Signature': signStripe(ev) } })).status, 200);
    const st = await req('/api/state', { cookie: aliceCookie });
    assert.equal(st.json.user.plan, 'pro', `${type} must keep Pro while Stripe retries`);
  }
  const stRetry = await req('/api/state', { cookie: aliceCookie });
  assert.ok(stRetry.json.doors.every(d => d.paused === false), 'no property is paused while Pro');

  // Stripe events can arrive late or out of order: none of these may take Pro away
  const nowS = Math.floor(Date.now() / 1000);
  for (const [id, type, object, created] of [
    ['evt_late1', 'customer.subscription.created', { id: 'sub_alice_123', customer: 'cus_alice_123', status: 'incomplete' }, nowS - 120],
    ['evt_late2', 'customer.subscription.deleted', { id: 'sub_OLD', customer: 'cus_alice_123', status: 'canceled' }, nowS],
    ['evt_late3', 'customer.subscription.updated', { id: 'sub_alice_123', customer: 'cus_alice_123', status: 'unpaid' }, nowS - 3600],
  ]) {
    const ev = JSON.stringify({ id, type, created, data: { object } });
    assert.equal((await req('/webhooks/stripe', { method: 'POST', rawBody: ev, headers: { 'Stripe-Signature': signStripe(ev) } })).status, 200);
    const st = await req('/api/state', { cookie: aliceCookie });
    assert.equal(st.json.user.plan, 'pro', `a late ${type} (${object.id}, ${object.status}) must not downgrade`);
  }

  // A late "active" for an older subscription must not take over from the current one
  {
    const lateOld = JSON.stringify({ id: 'evt_late5', type: 'customer.subscription.updated', created: nowS - 7200,
      data: { object: { id: 'sub_OLDER', customer: 'cus_alice_123', status: 'active' } } });
    assert.equal((await req('/webhooks/stripe', { method: 'POST', rawBody: lateOld, headers: { 'Stripe-Signature': signStripe(lateOld) } })).status, 200);
  }

  // Subscription cancelled webhook downgrades Alice to Free without deleting existing properties
  const cancelEvent = JSON.stringify({
    id: 'evt_2',
    type: 'customer.subscription.deleted',
    data: { object: { id: 'sub_alice_123', customer: 'cus_alice_123', status: 'canceled' } },
  });
  assert.equal((await req('/webhooks/stripe', {
    method: 'POST', rawBody: cancelEvent,
    headers: { 'Stripe-Signature': signStripe(cancelEvent) },
  })).status, 200);

  const stDown0 = await req('/api/state', { cookie: aliceCookie });
  assert.equal(stDown0.json.user.plan, 'free');
  // A late "updated: active" for the subscription that just ended doesn't bring Pro back
  const lateActive = JSON.stringify({ id: 'evt_late4', type: 'customer.subscription.updated', created: nowS - 60,
    data: { object: { id: 'sub_alice_123', customer: 'cus_alice_123', status: 'active' } } });
  assert.equal((await req('/webhooks/stripe', { method: 'POST', rawBody: lateActive, headers: { 'Stripe-Signature': signStripe(lateActive) } })).status, 200);
  const stDown = await req('/api/state', { cookie: aliceCookie });
  assert.equal(stDown.json.user.plan, 'free', 'a late event for an ended subscription must not restore Pro');
  assert.equal(stDown.json.doors.length, 3, 'Existing properties must never be deleted on downgrade');
  // Beyond the Free limit, the later properties are paused: kept, but not scheduled or alerted
  assert.deepEqual(stDown.json.doors.map(d => [d.name, d.paused]), [['Unit 1', false], ['Unit 2', true], ['Unit 3', true]]);
  const pausedIds = new Set(stDown.json.doors.filter(d => d.paused).map(d => d.id));
  assert.ok(stDown.json.jobs.every(j => !pausedIds.has(j.doorId)), 'paused properties have no jobs on the schedule');
  assert.ok(stDown.json.jobs.some(j => j.doorId === stDown.json.doors[0].id), 'the first property keeps its schedule');
  assert.equal((await req('/api/setup/property', {
    method: 'POST', cookie: aliceCookie,
    body: { name: 'Unit 4', ical: `http://127.0.0.1:${ICAL_PORT}/?unit=harbour` },
  })).status, 403, 'Adding new property after downgrade must be blocked');

  // Bob signs up and verifies Checkout session sync (cannot steal Alice's session)
  const bobUp = await req('/api/signup', {
    method: 'POST',
    body: { name: 'Bob', email: 'bob@example.com', password: 'password1234' },
  });
  const bobCookie = bobUp.sessionCookie;
  assert.equal((await req('/api/billing/sync', {
    method: 'POST', cookie: bobCookie, body: { sessionId: co.json.sessionId },
  })).status, 403, 'Bob must not be able to sync Alice checkout session');

  const bobCo = await req('/api/billing/checkout', { method: 'POST', cookie: bobCookie, body: {} });
  const bobSync = await req('/api/billing/sync', {
    method: 'POST', cookie: bobCookie, body: { sessionId: bobCo.json.sessionId },
  });
  assert.equal(bobSync.status, 200, bobSync.text);
  assert.equal(bobSync.json.user.plan, 'pro');

  // Stale / deleted Stripe customer recovery (e.g. test-mode ID left after switching to live keys)
  assert.equal(isMissingStripeCustomerError({ status: 400, stripeCode: 'resource_missing', stripeParam: 'customer', message: "No such customer: 'cus_123'" }), true);
  assert.equal(isMissingStripeCustomerError({ status: 404, message: 'No such customer' }), true);
  assert.equal(isMissingStripeCustomerError({ status: 500, message: 'No such customer' }), false);
  assert.equal(isMissingStripeCustomerError({ status: 400, stripeCode: 'card_declined', message: 'Card declined' }), false);

  // Checkout recovery: Alice has stale cus_alice_123; checkout clears it and retries with customer_email
  deletedCustomers.add('cus_alice_123');
  const callsBeforeAliceRetry = stripeCalls.length;
  const aliceRetryCo = await req('/api/billing/checkout', { method: 'POST', cookie: aliceCookie, body: {} });
  assert.equal(aliceRetryCo.status, 200, aliceRetryCo.text);
  assert.ok(aliceRetryCo.json.url.startsWith('https://checkout.stripe.com/'));
  const retryCalls = stripeCalls.slice(callsBeforeAliceRetry).filter(c => c.method === 'POST' && c.url === '/v1/checkout/sessions');
  assert.equal(retryCalls.length, 2, 'checkout should fail once with stale customer then retry without it');
  assert.ok(retryCalls[1].body.includes('customer_email=alice%40example.com') && !retryCalls[1].body.includes('customer=cus_alice_123'),
    'checkout retry must use customer_email without stale customer');

  // Portal recovery: Bob's customer is gone; portal clears stale ID with 400 while preserving Pro access
  const bobCustomerId = mockSessions.get(bobCo.json.sessionId).customer;
  deletedCustomers.add(bobCustomerId);
  const bobPortal = await req('/api/billing/portal', { method: 'POST', cookie: bobCookie, body: {} });
  assert.equal(bobPortal.status, 400, bobPortal.text);
  assert.equal(bobPortal.json.cleared, true);
  assert.ok(/no longer active/i.test(bobPortal.json.error || ''), bobPortal.text);
  const bobAfterPortal = await req('/api/state', { cookie: bobCookie });
  assert.equal(bobAfterPortal.json.user.plan, 'pro', 'portal recovery must never downgrade an active Pro user');
  assert.equal(bobAfterPortal.json.user.hasStripeCustomer, false, 'stale stripeCustomerId must be cleared');

  // License Key Unlock: Carol redeems a signed TBPRO-... key
  const carolUp = await req('/api/signup', {
    method: 'POST',
    body: { name: 'Carol', email: 'carol@example.com', password: 'password1234' },
  });
  const carolCookie = carolUp.sessionCookie;

  // Bad key rejected
  assert.equal((await req('/api/billing/redeem', {
    method: 'POST', cookie: carolCookie, body: { licenseKey: 'TBPRO-FAKE-0000000000000000' },
  })).status, 400);

  const mintedKey = mintLicenseKey(LICENSE_SECRET);
  const carolRedeem = await req('/api/billing/redeem', {
    method: 'POST', cookie: carolCookie, body: { licenseKey: mintedKey },
  });
  assert.equal(carolRedeem.status, 200, carolRedeem.text);
  assert.equal(carolRedeem.json.user.plan, 'pro');
  assert.equal(carolRedeem.json.user.billingSource, 'license');
  assert.equal(carolRedeem.json.alreadyOwned, false);

  // Carol can add 2 properties
  assert.equal((await req('/api/setup/property', {
    method: 'POST', cookie: carolCookie,
    body: { name: 'Carol 1', ical: `http://127.0.0.1:${ICAL_PORT}/?unit=harbour` },
  })).status, 200);
  assert.equal((await req('/api/setup/property', {
    method: 'POST', cookie: carolCookie,
    body: { name: 'Carol 2', ical: `http://127.0.0.1:${ICAL_PORT}/?unit=cedar` },
  })).status, 200);

  // Re-redeeming Carol's own key is idempotent
  const carolAgain = await req('/api/billing/redeem', {
    method: 'POST', cookie: carolCookie, body: { licenseKey: mintedKey },
  });
  assert.equal(carolAgain.status, 200);
  assert.equal(carolAgain.json.alreadyOwned, true);

  // Dave cannot reuse Carol's claimed key (409), but can redeem a static PRO_LICENSE_KEYS key
  const daveUp = await req('/api/signup', {
    method: 'POST',
    body: { name: 'Dave', email: 'dave@example.com', password: 'password1234' },
  });
  const daveCookie = daveUp.sessionCookie;
  assert.equal((await req('/api/billing/redeem', {
    method: 'POST', cookie: daveCookie, body: { licenseKey: mintedKey },
  })).status, 409);

  const daveRedeem = await req('/api/billing/redeem', {
    method: 'POST', cookie: daveCookie, body: { licenseKey: STATIC_KEY },
  });
  assert.equal(daveRedeem.status, 200, daveRedeem.text);
  assert.equal(daveRedeem.json.user.plan, 'pro');

  // Verify raw license keys are NEVER stored in plaintext on disk
  const licDisk = readFileSync(join(TMP, 'licenses.json'), 'utf8');
  assert.ok(!licDisk.includes(mintedKey), 'signed license key must be hashed on disk');
  assert.ok(!licDisk.includes(STATIC_KEY), 'static license key must be hashed on disk');

  console.log('✓ Phase 2 billing (Stripe Checkout, Portal, signed Webhooks, and Pro License Keys) all passed');
} catch (err) {
  console.error(err);
  if (errOut) console.error('Server stderr:', errOut);
  process.exitCode = 1;
} finally {
  try { srv && srv.kill('SIGTERM'); } catch {}
  try { icalServer && icalServer.close(); } catch {}
  try { stripeServer && stripeServer.close(); } catch {}
  try { rmSync(TMP, { recursive: true, force: true }); } catch {}
}
