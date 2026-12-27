/* Stripe Checkout, Customer Portal, signed Stripe Webhooks, and Pro License Key verification.
   Uses Node's built-in fetch + node:crypto so there are zero extra runtime dependencies.

   Environment variables (server-side only):
     STRIPE_SECRET_KEY      - Stripe API secret key (sk_test_... / sk_live_...)
     STRIPE_PRICE_ID        - Recurring monthly/yearly Stripe Price ID (price_...)
     STRIPE_WEBHOOK_SECRET  - Stripe webhook signing secret (whsec_...)
     STRIPE_PRO_PRICE_LABEL - Optional display price label in UI, e.g. "$19/mo" (default "$19/mo")
     PRO_LICENSE_KEYS       - Optional comma-separated list of valid Pro license keys
     LICENSE_SIGNING_SECRET - Optional secret for verifying minted TBPRO-<id>-<sig> keys
*/
import { createHmac, createHash, timingSafeEqual, randomBytes } from 'node:crypto';
import { readFileSync, writeFileSync, renameSync, mkdirSync } from 'node:fs';
import { join, resolve } from 'node:path';

const DEFAULT_STRIPE_BASE = 'https://api.stripe.com';
const WEBHOOK_TOLERANCE_SEC = 300; // 5 minutes replay protection

function stripeBase() {
  return String(process.env.STRIPE_API_BASE || DEFAULT_STRIPE_BASE).replace(/\/+$/, '');
}

export function billingStatus() {
  const stripeKey = Boolean(process.env.STRIPE_SECRET_KEY);
  const stripePrice = Boolean(process.env.STRIPE_PRICE_ID);
  const stripeWebhook = Boolean(process.env.STRIPE_WEBHOOK_SECRET);
  const envKeys = parseEnvLicenseKeys();
  const licenseConfigured = envKeys.length > 0 || Boolean(process.env.LICENSE_SIGNING_SECRET);
  return {
    stripeConfigured: stripeKey && stripePrice,
    stripeWebhookConfigured: stripeWebhook,
    licenseConfigured,
    priceLabel: String(process.env.STRIPE_PRO_PRICE_LABEL || '$19/mo').trim() || '$19/mo',
    trialDays: trialDays(),
  };
}

function parseEnvLicenseKeys() {
  return String(process.env.PRO_LICENSE_KEYS || '')
    .split(/[\s,;]+/)
    .map(k => k.trim())
    .filter(k => k.length >= 8);
}

function eqConstant(a, b) {
  const ab = Buffer.from(String(a || ''));
  const bb = Buffer.from(String(b || ''));
  return ab.length > 0 && ab.length === bb.length && timingSafeEqual(ab, bb);
}

/* ---------- Signed License Keys (TBPRO-<8hex>-<16hex>) ---------- */
export function mintLicenseKey(signingSecret, keyId = randomBytes(4).toString('hex').toUpperCase()) {
  if (!signingSecret || String(signingSecret).length < 8) {
    throw new Error('LICENSE_SIGNING_SECRET must be at least 8 characters');
  }
  const cleanId = String(keyId).toUpperCase().replace(/[^A-Z0-9]/g, '').slice(0, 12);
  if (cleanId.length < 4) throw new Error('Invalid key ID');
  const sig = createHmac('sha256', String(signingSecret))
    .update(`TBPRO:${cleanId}`)
    .digest('hex')
    .slice(0, 16)
    .toUpperCase();
  return `TBPRO-${cleanId}-${sig}`;
}

export function verifyLicenseKeyFormat(rawKey) {
  const key = String(rawKey || '').trim();
  if (!key || key.length < 8 || key.length > 128) return { valid: false };

  // 1. Check signed TBPRO-<ID>-<SIG> format when LICENSE_SIGNING_SECRET is configured
  const signingSecret = process.env.LICENSE_SIGNING_SECRET || '';
  const upper = key.toUpperCase();
  const m = /^TBPRO-([A-Z0-9]{4,12})-([A-F0-9]{16})$/.exec(upper);
  if (m && signingSecret) {
    const expected = createHmac('sha256', signingSecret)
      .update(`TBPRO:${m[1]}`)
      .digest('hex')
      .slice(0, 16)
      .toUpperCase();
    if (eqConstant(m[2], expected)) {
      return { valid: true, kind: 'signed', label: `TBPRO-${m[1]}-••••`, normalizedKey: upper };
    }
  }

  // 2. Check static PRO_LICENSE_KEYS list in constant time
  const envKeys = parseEnvLicenseKeys();
  for (const candidate of envKeys) {
    if (eqConstant(key, candidate)) {
      const tail = candidate.slice(-4);
      return { valid: true, kind: 'static', label: `KEY-••••${tail}`, normalizedKey: candidate };
    }
  }

  return { valid: false };
}

function hashKey(normalizedKey) {
  return createHash('sha256').update(String(normalizedKey)).digest('hex');
}

/* ---------- License Claim Registry (${DATA_DIR}/licenses.json) ---------- */
export function createLicenseStore(dataDir) {
  const root = resolve(dataDir);
  mkdirSync(root, { recursive: true });
  const filePath = join(root, 'licenses.json');

  function load() {
    try {
      const d = JSON.parse(readFileSync(filePath, 'utf8'));
      if (d && typeof d === 'object' && d.claimed && typeof d.claimed === 'object') return d;
    } catch {}
    return { claimed: {} };
  }
  function save(doc) {
    const tmp = filePath + '.tmp';
    writeFileSync(tmp, JSON.stringify(doc, null, 2));
    renameSync(tmp, filePath);
  }

  function redeem({ rawKey, userId }) {
    const check = verifyLicenseKeyFormat(rawKey);
    if (!check.valid) {
      return { ok: false, status: 400, error: 'That license key is not valid. Double-check for typos and try again.' };
    }
    const digest = hashKey(check.normalizedKey);
    const doc = load();
    const existing = doc.claimed[digest];
    if (existing) {
      if (existing.userId === userId) {
        return { ok: true, alreadyOwned: true, label: existing.label || check.label };
      }
      return { ok: false, status: 409, error: 'That license key has already been redeemed on another account.' };
    }
    doc.claimed[digest] = {
      userId,
      label: check.label,
      kind: check.kind,
      claimedAt: new Date().toISOString(),
    };
    save(doc);
    return { ok: true, alreadyOwned: false, label: check.label };
  }

  return { filePath, redeem };
}

/* ---------- Stripe REST API Helpers ---------- */
async function stripeRequest(method, path, params = null, fetchImpl = fetch) {
  const key = process.env.STRIPE_SECRET_KEY || '';
  if (!key) throw new Error('Stripe is not configured on this server (missing STRIPE_SECRET_KEY).');

  const headers = {
    Authorization: `Bearer ${key}`,
    'Stripe-Version': '2024-06-20',
  };
  let body;
  if (params && method !== 'GET') {
    headers['Content-Type'] = 'application/x-www-form-urlencoded';
    body = new URLSearchParams(params).toString();
  }
  const r = await fetchImpl(`${stripeBase()}${path}`, {
    method,
    headers,
    body,
    signal: AbortSignal.timeout(15000),
  });
  const data = await r.json().catch(() => ({}));
  if (!r.ok) {
    const msg = data?.error?.message || `Stripe answered with HTTP ${r.status}`;
    const err = new Error(msg);
    err.status = r.status;
    err.stripeCode = data?.error?.code || null;
    err.stripeParam = data?.error?.param || null;
    throw err;
  }
  return data;
}

export function isMissingStripeCustomerError(err) {
  if (!err || (err.status !== 400 && err.status !== 404)) return false;
  const msg = String(err.message || '');
  if (/no such customer/i.test(msg)) return true;
  return err.stripeCode === 'resource_missing' && err.stripeParam === 'customer';
}

export async function createCheckoutSession({ user, origin, fetchImpl = fetch }) {
  const priceId = process.env.STRIPE_PRICE_ID || '';
  if (!priceId) throw new Error('Stripe price is not configured on this server (missing STRIPE_PRICE_ID).');

  const base = String(process.env.PUBLIC_APP_URL || origin || '').replace(/\/+$/, '');
  if (!/^https?:\/\//i.test(base)) throw new Error('Cannot determine application return URL.');

  const params = {
    mode: 'subscription',
    'line_items[0][price]': priceId,
    'line_items[0][quantity]': '1',
    client_reference_id: user.id,
    'metadata[userId]': user.id,
    'subscription_data[metadata][userId]': user.id,
    allow_promotion_codes: 'true',
    ...(trialDays() && !user.stripeCustomerId ? { 'subscription_data[trial_period_days]': String(trialDays()) } : {}),
    success_url: `${base}/?billing=success&session_id={CHECKOUT_SESSION_ID}`,
    cancel_url: `${base}/?billing=cancel`,
  };
  if (user.stripeCustomerId) {
    params.customer = user.stripeCustomerId;
  } else if (user.email) {
    params.customer_email = user.email;
  }

  const session = await stripeRequest('POST', '/v1/checkout/sessions', params, fetchImpl);
  if (!session.url) throw new Error('Stripe did not return a checkout URL.');
  return { id: session.id, url: session.url };
}

export async function createPortalSession({ customerId, origin, fetchImpl = fetch }) {
  if (!customerId) throw new Error('No Stripe customer record found for this account.');
  const base = String(process.env.PUBLIC_APP_URL || origin || '').replace(/\/+$/, '');
  if (!/^https?:\/\//i.test(base)) throw new Error('Cannot determine application return URL.');

  const session = await stripeRequest('POST', '/v1/billing_portal/sessions', {
    customer: customerId,
    return_url: `${base}/?billing=portal`,
  }, fetchImpl);
  if (!session.url) throw new Error('Stripe did not return a billing portal URL.');
  return { id: session.id, url: session.url };
}

export async function retrieveCheckoutSession(sessionId, fetchImpl = fetch) {
  const clean = String(sessionId || '').trim();
  if (!/^cs_[a-zA-Z0-9_]{8,}$/.test(clean)) {
    throw new Error('Invalid checkout session ID.');
  }
  return stripeRequest('GET', `/v1/checkout/sessions/${encodeURIComponent(clean)}`, null, fetchImpl);
}

/* ---------- Stripe Webhook Signature Verification ---------- */
export function verifyStripeWebhookSignature(rawBody, sigHeader, secret, nowSec = Math.floor(Date.now() / 1000)) {
  if (!secret) return { ok: false, error: 'Stripe webhook secret is not configured.' };
  if (!sigHeader || typeof sigHeader !== 'string') return { ok: false, error: 'Missing Stripe-Signature header.' };

  let timestamp = null;
  const v1Sigs = [];
  for (const part of sigHeader.split(',')) {
    const idx = part.indexOf('=');
    if (idx < 1) continue;
    const k = part.slice(0, idx).trim();
    const v = part.slice(idx + 1).trim();
    if (k === 't') timestamp = Number(v);
    else if (k === 'v1') v1Sigs.push(v);
  }
  if (!Number.isFinite(timestamp) || !v1Sigs.length) {
    return { ok: false, error: 'Malformed Stripe-Signature header.' };
  }
  if (Math.abs(nowSec - timestamp) > WEBHOOK_TOLERANCE_SEC) {
    return { ok: false, error: 'Webhook timestamp outside tolerance window.' };
  }

  const payload = `${timestamp}.${rawBody}`;
  const expected = createHmac('sha256', secret).update(payload, 'utf8').digest('hex');
  const matched = v1Sigs.some(sig => /^[a-f0-9]{64}$/i.test(sig) && eqConstant(sig.toLowerCase(), expected));
  if (!matched) return { ok: false, error: 'Invalid webhook signature.' };
  return { ok: true, timestamp };
}

/* past_due counts as active: Stripe is still retrying the card (Smart
   Retries run for weeks), so a single declined renewal must not cut a paying
   host off. Access ends when Stripe gives up and the subscription becomes
   canceled or unpaid. */
export function isActiveSubscriptionStatus(status) {
  return status === 'active' || status === 'trialing' || status === 'past_due';
}

/* Optional free trial, off unless STRIPE_TRIAL_DAYS is a positive whole number. */
export function trialDays() {
  const n = Number(process.env.STRIPE_TRIAL_DAYS || 0);
  return Number.isInteger(n) && n > 0 && n <= 90 ? n : 0;
}
