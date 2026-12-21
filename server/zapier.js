/* Outbound webhooks for Zapier (and any app that accepts a webhook: Make, n8n, ...).

   The workspace pastes one https URL (a Zapier "Catch Hook" URL). When a calendar
   check finds a new booking or a cancelled one, Turn Board POSTs a small JSON
   body to it. Each body is signed with the workspace's own secret:

     X-TurnBoard-Event:        cleaning.added | cleaning.cancelled | test
     X-TurnBoard-Timestamp:    <unix seconds when it was sent>
     X-TurnBoard-Signature-V2: t=<timestamp>,v2=<hex HMAC-SHA256 of "<timestamp>.<raw body>">
     X-TurnBoard-Signature:    sha256=<hex HMAC-SHA256 of the raw body>  (older form, kept so
                               existing receivers keep working; it doesn't stop a replay)

   A receiver should check V2 and refuse a timestamp more than 5 minutes off its
   own clock, so a copied delivery can't be sent to it again later.

   The URL goes through the same private-network checks as calendar links, must
   be https, and redirects are not followed, so a hook can't be pointed back at
   the server's own network.
*/
import { createHmac } from 'node:crypto';
import { promises as dnsPromises } from 'node:dns';
import { validateSafeIcalUrl, pinnedRequest } from './ssrf.js';

export const HOOK_EVENTS = ['cleaning.added', 'cleaning.cancelled', 'cleaning.changed'];
const LOG_MAX = 50;

export async function validateHookUrl(raw, { lookupFn = dnsPromises.lookup } = {}) {
  const s = String(raw || '').trim();
  if (!s) return { ok: false, error: 'Paste the webhook link from Zapier.' };
  if (s.length > 2000) return { ok: false, error: 'That link is too long.' };
  let u;
  try { u = new URL(s) } catch { return { ok: false, error: "That doesn't look like a web address." } }
  const allowLoopback = /^(1|true|yes)$/i.test(String(process.env.TB_TEST_ALLOW_LOOPBACK_ICAL || '').trim());
  // Tests may post to a local catcher over plain http; every other link must be https.
  const host = u.hostname.toLowerCase().replace(/^\[|\]$/g, '');
  const isLoopback = host === 'localhost' || host === '::1' || /^127(\.\d{1,3}){3}$/.test(host);
  if (u.protocol !== 'https:' && !(allowLoopback && isLoopback && u.protocol === 'http:'))
    return { ok: false, error: 'The webhook link needs to start with https://' };
  const check = await validateSafeIcalUrl(s, { lookupFn });
  if (!check.ok) {
    return { ok: false, error: check.blocked
      ? 'That address points to a private or local network, so Turn Board can’t send to it.'
      : String(check.error || 'That link could not be checked.').replace(/calendar/ig, 'webhook') };
  }
  return { ok: true, url: check.url, addresses: check.addresses };
}

export function signBodyV2(body, secret, timestamp) {
  const t = String(Math.floor(Number(timestamp)));
  return `t=${t},v2=` + createHmac('sha256', String(secret)).update(`${t}.${body}`).digest('hex');
}
export function signBody(body, secret) {
  return 'sha256=' + createHmac('sha256', String(secret)).update(body).digest('hex');
}

/* The fields a Zap can map. Flat on purpose: Zapier shows nested objects badly. */
export function jobFields(job) {
  if (!job) return {};
  return {
    property: job.door || '',
    property_id: job.doorId || '',
    client: job.client || '',
    cleaner: job.who || '',
    date: job.date || '',
    window_start: job.from || '',
    window_end: job.to || '',
    same_day: job.kind === 'sameday',
    next_check_in: job.next || '',
    timezone: job.timezone || '',
    turnover_id: job.id || '',
    booking_uid: job.uid || '',
  };
}

export function hookPayload(event, { job = null, change = null, workspace = '', origin = '' } = {}) {
  const f = jobFields(job);
  if (change && !f.property) { f.property = change.door || ''; f.property_id = change.doorId || ''; f.booking_uid = change.uid || ''; }
  return {
    event,
    sent_at: new Date().toISOString(),
    workspace: workspace || '',
    ...f,
    ...(change && change.was ? { previous_date: change.wasDate || '', previous_check_in: change.was.firstNight || '',
      previous_checkout: change.was.checkout || '' } : {}),
    app_link: origin ? `${origin.replace(/\/+$/, '')}/` : '',
  };
}

export function hookSettings(cfg) {
  const z = (cfg && cfg.zapier) || {};
  return {
    on: !!(z.url && z.on !== false),
    url: z.url || '',
    hasSecret: !!z.secret,
    events: Array.isArray(z.events) && z.events.length ? z.events.filter(e => HOOK_EVENTS.includes(e)) : HOOK_EVENTS.slice(),
  };
}

/* Mask everything after the host so the full hook URL (which is itself the
   credential) never goes back to the browser after it's saved. */
export function maskHookUrl(url) {
  try {
    const u = new URL(url);
    const tail = u.pathname.replace(/\/+$/, '');
    const last = tail.slice(-4);
    return `${u.origin}/…${last}`;
  } catch { return '' }
}

export async function deliverHook(z, payload, { fetchImpl = fetch, lookupFn = dnsPromises.lookup, timeoutMs = 10000, nowMs = Date.now() } = {}) {
  const check = await validateHookUrl(z.url, { lookupFn });
  if (!check.ok) return { ok: false, status: 0, error: check.error };
  const body = JSON.stringify(payload);
  const headers = {
    'Content-Type': 'application/json',
    'User-Agent': 'turn-board/1.0 (webhook)',
    'X-TurnBoard-Event': payload.event,
    ...(z.secret ? (() => {
      const ts = Math.floor(nowMs / 1000);
      return { 'X-TurnBoard-Timestamp': String(ts), 'X-TurnBoard-Signature-V2': signBodyV2(body, z.secret, ts),
        'X-TurnBoard-Signature': signBody(body, z.secret) };
    })() : {}),
  };
  try {
    // On the real network, connect only to the addresses just checked (no second DNS
    // lookup that could answer with a private address). Redirects are never followed.
    const r = fetchImpl === fetch
      ? await pinnedRequest(check.url, { addresses: check.addresses, method: 'POST',
        headers: { ...headers, 'Content-Length': String(Buffer.byteLength(body)) }, body, timeoutMs, maxBytes: 1024 * 1024 })
      : await fetchImpl(check.url, { method: 'POST', redirect: 'manual', signal: AbortSignal.timeout(timeoutMs), headers, body });
    if (r.status >= 300 && r.status < 400) return { ok: false, status: r.status, error: 'The webhook link redirected somewhere else. Paste the final link.' };
    if (!r.ok) return { ok: false, status: r.status, error: `The app answered HTTP ${r.status}.` };
    return { ok: true, status: r.status };
  } catch (err) {
    return { ok: false, status: 0, error: err?.name === 'TimeoutError' ? 'The app took too long to answer.' : String(err?.message || err) };
  }
}

export function logHook(store, entry) {
  store.zapierLog ||= [];
  store.zapierLog.unshift({ at: new Date().toISOString(), ...entry });
  store.zapierLog = store.zapierLog.slice(0, LOG_MAX);
}
