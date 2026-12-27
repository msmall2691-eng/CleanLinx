#!/usr/bin/env node
/* Turn Board polling server.
   Fetches each door's iCal on a schedule (browsers can't — no CORS header),
   derives turnovers, diffs against the last poll to find real changes, keeps
   linen state, sends cleaner email/SMS alerts, and pushes shifts to Connecteam.

   Supports two modes:
   - Single-tenant self-hosted (default): one config.json/store.json, optional ADMIN_PASSWORD.
   - Multi-tenant SaaS (HOSTED_MODE=true): bcrypt user accounts, isolated per-user
     directories at ${DATA_DIR}/tenants/{userId}/, and Free-tier 1-property limit.

   node server/server.js [--port 8787] [--config server/config.json] [--once] [--dry-run] [--hosted]
*/
import { createServer } from 'node:http';
import { createHmac, timingSafeEqual, randomBytes } from 'node:crypto';
import { mkdirSync, readFileSync, writeFileSync, existsSync, renameSync, statSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { parseFeed, deriveJobs, mergeFeeds, eventsToIcs, sourceOf, blocksToAsk, applyBlockAnswers, findOverlaps } from '../turnover-core.js';
import { pushShifts, deleteShift, updateShifts, listShifts, ownShiftTitles, zonedToEpochSeconds, LIST_MAX_DAYS, jobToShift } from './connecteam.js';
import { hookSettings, hookPayload, deliverHook, logHook as logZapier, validateHookUrl, maskHookUrl, HOOK_EVENTS } from './zapier.js';
import { renderPrivacyHtml, renderTermsHtml, renderSmsProgramHtml, SMS_CONSENT_TEXT } from './legal.js';
import { safeFetchIcal } from './ssrf.js';
import { createAnalytics } from './analytics.js';
import { feedDue } from './feed-backoff.js';
import { buildCsp, withScriptNonce } from './csp.js';
import {
  PLAN_QUOTAS,
  isValidEmail,
  normalizePhone,
  normalizeChannels,
  providerStatus,
  sendEmail,
  sendSms,
  formatPasswordResetEmail,
  formatTeamInviteEmail,
  formatEmailVerificationEmail,
  dispatchTurnoverNotification,
  createSmsOptOutStore,
  isSmsStopMessage,
  isSmsStartMessage,
  verifyTwilioWebhookSignature,
  formatHostDoneEmail,
  formatLateCleanEmail,
} from './notify.js';
import {
  createTenantManager,
  signSessionToken,
  verifySessionTokenDetailed,
  FREE_PROPERTY_LIMIT,
} from './tenants.js';
import {
  billingStatus,
  createLicenseStore,
  createCheckoutSession,
  createPortalSession,
  retrieveCheckoutSession,
  verifyStripeWebhookSignature,
  isActiveSubscriptionStatus,
  isMissingStripeCustomerError,
} from './billing.js';
import {
  isSqlConfigured,
  getPublicFirebaseConfig,
  verifyFirebaseIdToken,
  syncUserToSql,
  syncWorkspaceToSql,
  recordCompletionInSql,
  deleteCompletionInSql,
  createBackupInSql,
  listBackupsInSql,
  deleteWorkspaceDataInSql,
  syncSmsOptOutToSql,
  removeSmsOptOutFromSql,
  hydrateFromSql,
  ensureSqlSchema,
  sqlLane,
  runLatest,
  storeJsonForSql,
} from './pg-store.js';

// A styled page for cleaner (/c/) and shared schedule (/s/) links that no longer
// work, usually because the host made a new link. Matches the Blue glow look.
function sendLinkNotFound(res, kind) {
  const what = kind === 'cleaner' ? 'cleaning schedule' : 'shared schedule';
  res.writeHead(404, { 'Content-Type': 'text/html; charset=utf-8', 'Cache-Control': 'no-store' });
  return res.end('<!doctype html><html lang="en"><head><meta charset="utf-8">'
    + '<meta name="viewport" content="width=device-width,initial-scale=1,viewport-fit=cover">'
    + '<meta name="robots" content="noindex"><title>Link not active · Turn Board</title>'
    + '<link rel="icon" href="/favicon-v2-32.png" type="image/png">'
    + '<link rel="stylesheet" href="https://fonts.googleapis.com/css2?family=Geist:wght@400;500;600&display=swap">'
    + '<style>:root{color-scheme:light}*{box-sizing:border-box}'
    + 'body{margin:0;min-height:100vh;display:grid;place-items:center;padding:24px;'
    + 'font:15px/1.55 "Geist",system-ui,-apple-system,"Segoe UI",sans-serif;color:#0f172a;'
    + 'background:#f6f7f9 radial-gradient(60rem 30rem at 50% -10%,rgba(37,99,235,.10),transparent 70%)}'
    + '.card{width:100%;max-width:420px;background:#fff;border:1px solid #e5e7eb;border-radius:16px;'
    + 'padding:28px 26px;box-shadow:0 1px 2px rgba(15,23,42,.04),0 12px 32px -12px rgba(37,99,235,.18)}'
    + '.mark{width:40px;height:40px;border-radius:11px;background:#2563eb;display:grid;place-items:center;margin-bottom:18px}'
    + 'h1{font-size:20px;line-height:1.3;font-weight:600;letter-spacing:-.01em;margin:0 0 8px}'
    + 'p{margin:0 0 10px;color:#475569}p.small{font-size:13px;color:#64748b;margin:16px 0 0}'
    + 'a{color:#2563eb;text-decoration:none;font-weight:500}a:hover{text-decoration:underline}</style></head>'
    + '<body><main class="card">'
    + '<div class="mark" aria-hidden="true"><svg width="20" height="20" viewBox="0 0 24 24" fill="none" stroke="#fff" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><rect x="3" y="4" width="18" height="18" rx="2"/><path d="M16 2v4M8 2v4M3 10h18"/></svg></div>'
    + '<h1>This link isn\'t active anymore</h1>'
    + `<p>This ${what} link may have been replaced with a new one.</p>`
    + '<p>Ask the host who sent it for the latest link.</p>'
    + '<p class="small"><a href="/">Turn Board</a> · turnover schedules for short-term rentals</p>'
    + '</main></body></html>');
}


const HERE = dirname(fileURLToPath(import.meta.url));
const arg = (k, d) => { const i = process.argv.indexOf(k); return i > -1 ? process.argv[i + 1] : d };
const has = k => process.argv.includes(k);

/* Hosted, the container filesystem is wiped on every deploy — DATA_DIR must point
   at a mounted volume or the config and schedule vanish on the next push. */
const DATA_DIR    = process.env.DATA_DIR || HERE;
try { mkdirSync(DATA_DIR, { recursive: true }) } catch {}
const HOSTED_MODE = /^(1|true|yes)$/i.test(String(process.env.HOSTED_MODE || '').trim()) || has('--hosted');
const CONFIG_PATH = arg('--config', join(DATA_DIR, 'config.json'));
const OPEN_SETUP  = has('--open-setup');
const STORE_PATH  = arg('--store',  join(DATA_DIR, 'store.json'));
const PORT        = +arg('--port', process.env.PORT || 8787);
const ADMIN_PW    = process.env.ADMIN_PASSWORD || '';
const SESSION_SECRET = process.env.SESSION_SECRET || randomBytes(32).toString('hex');
const DRY         = has('--dry-run');

const log = (...a) => console.log(new Date().toISOString().slice(11, 19), ...a);

function loadJson(p, fallback) {
  try { return JSON.parse(readFileSync(p, 'utf8')) } catch { return fallback }
}
function saveJson(p, obj) {
  const tmp = p + '.tmp';
  writeFileSync(tmp, JSON.stringify(obj, null, 2));
  renameSync(tmp, p);
}

/* ---------- tenant vs single-tenant storage ---------- */
let tenantMgr = null;
const analytics = createAnalytics({ dataDir: DATA_DIR, timezone: process.env.TZ || 'America/New_York' });
// The site owner's admin page. Locked strictly to the owner's verified email in production.
const OWNER_ADMIN_EMAIL = 'msmall2691@gmail.com';
const PLATFORM_ADMIN_EMAILS = process.env.ALLOW_TEST_ADMIN_EMAILS === '1'
  ? new Set(String(process.env.PLATFORM_ADMIN_EMAILS || '').split(',').map(e => e.trim().toLowerCase()).filter(Boolean))
  : new Set([OWNER_ADMIN_EMAIL]);
const PLATFORM_INTERNAL_EMAILS = new Set(String(process.env.PLATFORM_INTERNAL_EMAILS || '')
  .split(',').map(e => e.trim().toLowerCase()).filter(Boolean));
const TEST_EMAIL_RE = /@example\.(com|org|net)$/i;
function isTestEmail(email) {
  return TEST_EMAIL_RE.test(String(email || '').trim().toLowerCase());
}
function isInternalAccount(email) {
  const e = String(email || '').trim().toLowerCase();
  if (!e) return false;
  return PLATFORM_ADMIN_EMAILS.has(e) || PLATFORM_INTERNAL_EMAILS.has(e)
    || analytics.isInternalEmail(e) || isTestEmail(e);
}
function isPlatformAdmin(user) {
  return HOSTED_MODE && !!user && !!user.emailVerified
    && PLATFORM_ADMIN_EMAILS.has(String(user.email || '').toLowerCase());
}
function isAdminOrInternalRequest(req) {
  if (!HOSTED_MODE) return false;
  try {
    const sess = getHostedSession(req);
    if (!sess) return false;
    const u = tenantMgr.getUserById(sess.user.id);
    return isPlatformAdmin(u) || isInternalAccount(u?.email);
  } catch { return false; }
}
const PUBLIC_ANALYTICS_EVENTS = new Set([
  'signup_opened', 'login_opened', 'pricing_viewed', 'faq_viewed',
  'tour_played', 'sample_tapped', 'upgrade_clicked',
  'app_schedule', 'app_props', 'app_cleaners', 'app_notify',
  'app_share', 'app_integrations', 'app_team', 'app_billing', 'app_account',
]);

/* Optional session-replay & heatmap analytics (Microsoft Clarity and/or PostHog).
   Disabled unless the corresponding env var is set and passes strict validation. */
const CLARITY_PROJECT_ID = (() => {
  const raw = String(process.env.CLARITY_PROJECT_ID || '').trim();
  return /^[a-zA-Z0-9]{6,20}$/.test(raw) ? raw : '';
})();
const POSTHOG_KEY = (() => {
  const raw = String(process.env.POSTHOG_KEY || '').trim();
  return /^phc_[a-zA-Z0-9_-]{10,120}$/.test(raw) ? raw : '';
})();
const POSTHOG_HOST = (() => {
  const raw = String(process.env.POSTHOG_HOST || 'https://us.i.posthog.com').trim();
  try {
    const u = new URL(raw);
    return u.protocol === 'https:' ? u.origin : 'https://us.i.posthog.com';
  } catch { return 'https://us.i.posthog.com'; }
})();
const POSTHOG_ASSET_HOST = POSTHOG_HOST === 'https://us.i.posthog.com'
  ? 'https://us-assets.i.posthog.com'
  : POSTHOG_HOST === 'https://eu.i.posthog.com'
    ? 'https://eu-assets.i.posthog.com'
    : POSTHOG_HOST;
const POSTHOG_ORIGINS = POSTHOG_KEY ? [...new Set([POSTHOG_HOST, POSTHOG_ASSET_HOST])] : [];
const CSP_ANALYTICS_OPTS = {
  clarity: Boolean(CLARITY_PROJECT_ID),
  posthogHost: POSTHOG_KEY ? POSTHOG_HOST : '',
  posthogOrigins: POSTHOG_ORIGINS,
};

function analyticsHeadSnippet(nonce) {
  if (!CLARITY_PROJECT_ID && !POSTHOG_KEY) return '';
  const parts = [];
  if (CLARITY_PROJECT_ID) {
    parts.push(`(function(c,l,a,r,i,t,y){c[a]=c[a]||function(){(c[a].q=c[a].q||[]).push(arguments)};t=l.createElement(r);t.async=1;t.src="https://www.clarity.ms/tag/"+i;y=l.getElementsByTagName(r)[0];y.parentNode.insertBefore(t,y);})(window,document,"clarity","script",${JSON.stringify(CLARITY_PROJECT_ID)});`);
  }
  if (POSTHOG_KEY) {
    parts.push(`!function(t,e){var o,n,p,r;e.__SV||(window.posthog=e,e._i=[],e.init=function(i,s,a){function g(t,e){var o=e.split(".");2==o.length&&(t=t[o[0]],e=o[1]),t[e]=function(){t.push([e].concat(Array.prototype.slice.call(arguments,0)))}}(p=t.createElement("script")).type="text/javascript",p.crossOrigin="anonymous",p.async=!0,p.src=${JSON.stringify(POSTHOG_ASSET_HOST)}+"/static/array.js",(r=t.getElementsByTagName("script")[0]).parentNode.insertBefore(p,r);var u=e;for(void 0!==a?u=e[a]=[]:a="posthog",u.people=u.people||[],u.toString=function(t){var e="posthog";return"posthog"!==a&&(e+="."+a),t||(e+=" (stub)"),e},u.people.toString=function(){return u.toString(1)+".people (stub)"},o="init capture register register_once unregister identify reset opt_out_capturing has_opted_out_capturing opt_in_capturing".split(" "),n=0;n<o.length;n++)g(u,o[n]);e._i.push([i,s,a])},e.__SV=1)}(document,window.posthog||[]);posthog.init(${JSON.stringify(POSTHOG_KEY)},{api_host:${JSON.stringify(POSTHOG_HOST)},person_profiles:"identified_only",session_recording:{maskAllInputs:true}});`);
  }
  return `<script nonce="${nonce}">(function(){try{if(localStorage.getItem("tb_analytics_ignore")==="1")return;var p=location.pathname;if(p==="/reset"||p==="/verify")return;}catch{}${parts.join('')}})();</script>`;
}
let licenseStore = null;
let singleCtx = null;

const DEFAULT_CHECKLIST = [
  'Strip and remake all beds',
  'Sanitize bathroom and kitchen',
  'Restock essentials and toiletries',
  'Lock up and check thermostat',
];
function normalizeChecklist(raw) {
  let arr = [];
  if (Array.isArray(raw)) arr = raw;
  else if (typeof raw === 'string') arr = raw.split(/\r?\n/);
  const clean = arr.map(s => String(s || '').trim().slice(0, 120)).filter(Boolean).slice(0, 20);
  return clean.length ? clean : [...DEFAULT_CHECKLIST];
}
/* Proof photos are large base64 strings. Lists sent to the board, synced to
   Postgres, or saved as backups carry a hasPhoto flag instead; the image itself
   is fetched one at a time from /api/completion-photo. */
function withoutPhoto(comp) {
  if (!comp || typeof comp !== 'object') return comp;
  const { photoDataUrl, sqlSynced, ...rest } = comp;
  return { ...rest, hasPhoto: Boolean(photoDataUrl || comp.hasPhoto) };
}
function withoutPhotos(completions) {
  return Object.fromEntries(Object.entries(completions || {}).map(([k, v]) => [k, withoutPhoto(v)]));
}
function buildWorkspaceSnapshot(ctx, { includePhotos = true } = {}) {
  const safeConfig = {
    timezone: ctx.config.timezone || 'America/New_York',
    pollMinutes: ctx.config.pollMinutes || 30,
    doors: (ctx.config.doors || []).map(d => ({ ...d, checklist: normalizeChecklist(d.checklist) })),
    cleaners: (ctx.config.cleaners || []).map(c => ({
      name: c.name,
      email: c.email || '',
      phone: c.phone || '',
      channels: normalizeChannels(c.channels),
      notifyEnabled: c.notifyEnabled !== false,
    })),
    shares: (ctx.config.shares || []).map(s => ({
      id: s.id, name: s.name, properties: s.properties || [], note: s.note || '',
    })),
    notifications: notificationSettings(ctx),
    branding: ctx.config.branding || {},
    members: ctx.config.members || [],
  };
  const safeStore = {
    lastPoll: ctx.store.lastPoll || null,
    completions: includePhotos ? (ctx.store.completions || {}) : withoutPhotos(ctx.store.completions),
    doors: Object.fromEntries(
      Object.entries(ctx.store.doors || {}).map(([k, v]) => [k, {
        lastOk: v?.lastOk || null,
        failures: v?.failures || 0,
        linen: v?.linen || null,
      }])
    ),
  };
  return {
    exportedAt: new Date().toISOString(),
    workspaceId: ctx.workspaceId || 'self-hosted',
    config: safeConfig,
    store: safeStore,
  };
}
function syncUserBestEffort(user) {
  if (!HOSTED_MODE || !isSqlConfigured() || !user) return;
  const raw = tenantMgr?.getRawUserById(user.id) || (user.email ? user : null);
  if (!raw) return;
  const uid = raw.firebaseUid || raw.id;
  syncUserToSql({
    uid,
    userId: raw.id,
    email: raw.email,
    name: raw.name || '',
    plan: raw.plan === 'pro' ? 'pro' : 'free',
    emailVerified: Boolean(raw.emailVerified),
    authJson: raw,
  }).catch(e => log('sql user sync warning:', e.message));
}
/* Writes a completion row and marks it sqlSynced once Postgres confirms, so
   the workspace row can then drop its copy of the photo. */
const completionWritesInFlight = new Set();
function recordCompletionBestEffort(ctx, comp) {
  if (!HOSTED_MODE || !isSqlConfigured() || !ctx?.workspaceId || !comp?.jobId) return;
  const key = ctx.workspaceId + '\n' + comp.jobId;
  if (completionWritesInFlight.has(key)) return;
  completionWritesInFlight.add(key);
  const { sqlSynced, hasPhoto, checklist, ...fields } = comp;
  sqlLane('completion\n' + key, () => {
    // Undone while waiting its turn: nothing to write.
    if (ctx.store.completions?.[comp.jobId] !== comp) return null;
    return recordCompletionInSql({ workspaceId: ctx.workspaceId, ...fields, checklistJson: checklist || [] });
  })
    .then(() => {
      if (ctx.store.completions?.[comp.jobId] === comp && !comp.sqlSynced) {
        comp.sqlSynced = true;
        ctx.saveStore();
      }
    })
    .catch(e => log('sql completion sync warning:', e.message))
    .finally(() => completionWritesInFlight.delete(key));
}
/* An undone completion: delete its row after any insert still queued for it.
   A delete that fails is remembered and tried again on the next workspace sync,
   so a restore from Postgres can't bring the completion back. */
function deleteCompletionBestEffort(ctx, jobId) {
  if (!HOSTED_MODE || !isSqlConfigured() || !ctx?.workspaceId || !jobId) return;
  const pending = ctx.store.sqlPendingDeletes ||= {};
  pending[jobId] = pending[jobId] || new Date().toISOString();
  const key = ctx.workspaceId + '\n' + jobId;
  if (completionDeletesInFlight.has(key)) return;
  completionDeletesInFlight.add(key);
  sqlLane('completion\n' + ctx.workspaceId + '\n' + jobId, () => {
    if (ctx.store.completions?.[jobId]) return 'redone';
    return deleteCompletionInSql(ctx.workspaceId, jobId);
  })
    .then(() => { delete pending[jobId]; ctx.saveStore(); })
    .catch(e => log('sql completion delete warning:', e.message))
    .finally(() => completionDeletesInFlight.delete(key));
}
const completionDeletesInFlight = new Set();
function syncWorkspaceBestEffort(ctx) {
  if (!HOSTED_MODE || !isSqlConfigured() || !ctx?.workspaceId) return;
  // Backfill completions whose row never reached Postgres, or is stale.
  for (const comp of Object.values(ctx.store.completions || {})) {
    if (comp && !comp.sqlSynced) recordCompletionBestEffort(ctx, comp);
  }
  for (const jobId of Object.keys(ctx.store.sqlPendingDeletes || {})) {
    if (!ctx.store.completions?.[jobId]) deleteCompletionBestEffort(ctx, jobId);
    else delete ctx.store.sqlPendingDeletes[jobId];
  }
  // Only the newest copy is written: saves made while a write is in flight
  // collapse into one more write, read from the workspace when it starts.
  runLatest('workspace\n' + ctx.workspaceId, async () => {
    const owner = tenantMgr?.getRawUserById(ctx.workspaceId);
    if (!owner) return;
    const b = ctx.config.branding || {};
    await syncWorkspaceToSql({
      id: ctx.workspaceId,
      ownerUid: owner.firebaseUid || owner.id,
      name: String(b.workspaceName || '').trim() || (owner.name ? `${owner.name}'s Board` : 'Turn Board'),
      accentColor: String(b.accentColor || '').trim(),
      customDomain: String(b.customDomain || '').trim(),
      plan: owner.plan === 'pro' ? 'pro' : 'free',
      configJson: ctx.config,
      storeJson: storeJsonForSql(ctx.store),
    });
  }, e => log('sql workspace sync warning:', e.message));
}

if (HOSTED_MODE && isSqlConfigured()) {
  try {
    await ensureSqlSchema();
  } catch (e) {
    log('sql schema setup warning:', e.message);
  }
  try {
    const hr = await hydrateFromSql({
      dataDir: DATA_DIR,
      defaultTimezone: process.env.TZ || 'America/New_York',
    });
    if (hr.hydrated) {
      log(`hydrated from Cloud SQL: ${hr.usersRestored} user(s), ${hr.workspacesRestored} workspace(s), ${hr.optOutsRestored} SMS opt-out(s)`);
    }
  } catch (e) {
    log('sql startup hydration warning:', e.message);
  }
}

const smsOptOutStore = createSmsOptOutStore(DATA_DIR, {
  onOptOut: (entry) => {
    if (HOSTED_MODE && isSqlConfigured()) {
      syncSmsOptOutToSql(entry).catch(e => log('sql sms opt-out sync warning:', e.message));
    }
  },
  onOptIn: (phone) => {
    if (HOSTED_MODE && isSqlConfigured()) {
      removeSmsOptOutFromSql(phone).catch(e => log('sql sms opt-in sync warning:', e.message));
    }
  },
});

if (HOSTED_MODE) {
  tenantMgr = createTenantManager({
    dataDir: DATA_DIR,
    defaultTimezone: process.env.TZ || 'America/New_York',
    onWorkspaceSave: (ctx) => syncWorkspaceBestEffort(ctx),
    onUserSave: (rawUser) => syncUserBestEffort(rawUser),
  });
  licenseStore = createLicenseStore(DATA_DIR);
} else {
  let config = loadJson(CONFIG_PATH, null);
  if (!config) {
    config = { timezone: process.env.TZ || 'America/New_York', pollMinutes: 30, doors: [], shares: [] };
    try { writeFileSync(CONFIG_PATH, JSON.stringify(config, null, 2)); log(`created a fresh config at ${CONFIG_PATH}`) }
    catch (e) { console.error(`Cannot write ${CONFIG_PATH}: ${e.message}`); process.exit(2) }
  }
  const store = loadJson(STORE_PATH, { doors: {}, changes: [], lastPoll: null, completions: {} });
  if (!store.completions || typeof store.completions !== 'object') store.completions = {};
  singleCtx = {
    userId: null,
    user: null,
    config,
    store,
    saveConfig: () => saveJson(CONFIG_PATH, singleCtx.config),
    saveStore: () => saveJson(STORE_PATH, singleCtx.store),
  };
}

/* Dates follow the workspace's own time zone, not the server's (UTC). In UTC
   "today" turned into tomorrow every evening in the Americas, and that day's
   cleanings dropped off the schedule and the cleaner's link. */
const DEFAULT_TZ = 'America/New_York';
// True once the workspace zone shouldn't be replaced by a browser guess:
// the host picked it, a guess was already saved, or it was set to something
// other than the starting default before this setting existed.
const tzSettled = (ctx) => !!(ctx.config.timezoneChosen || ctx.config.timezoneAuto
  || (ctx.config.timezone && ctx.config.timezone !== DEFAULT_TZ));
function validTimezone(tz) {
  if (!tz || typeof tz !== 'string' || tz.length > 64) return false;
  try { new Intl.DateTimeFormat('en-US', { timeZone: tz }); return true; } catch { return false; }
}
function tzOf(ctx) {
  const tz = ctx && ctx.config && ctx.config.timezone;
  return validTimezone(tz) ? tz : DEFAULT_TZ;
}
function ymdIn(tz, ms = Date.now()) {
  try {
    const parts = new Intl.DateTimeFormat('en-US', { timeZone: tz, year: 'numeric', month: '2-digit', day: '2-digit' })
      .formatToParts(new Date(ms));
    const get = t => parts.find(x => x.type === t)?.value;
    return `${get('year')}-${get('month')}-${get('day')}`;
  } catch { return new Date(ms).toISOString().slice(0, 10); }
}
function addDays(ymd, n) {
  const d = new Date(ymd + 'T12:00:00Z');
  d.setUTCDate(d.getUTCDate() + n);
  return d.toISOString().slice(0, 10);
}
const today = (ctx) => ymdIn(tzOf(ctx));
/* "rosa m" and "Rosa M. " are the same cleaner. */
const cleanName = (v) => String(v ?? '').replace(/\s+/g, ' ').trim().replace(/\.$/, '').toLowerCase();
const sameName = (a, b) => !!cleanName(a) && cleanName(a) === cleanName(b);
/* Whether a property is this cleaner's, matched the way the cleaner page lists it. */
const cleansDoor = (door, c) => !!door && !!c && (sameName(door.cleaner, c.name) || sameName(door.who, c.name));
/* The property's usual cleaner, or a cleaner picked for one of its cleans. */
const worksDoor = (ctx, door, c) => cleansDoor(door, c)
  || (!!door && !!c && jobsFor(door, null, ctx).some(j => j.picked && sameName(j.who, c.name)));

/* ---------- polling & jobs (tenant-scoped) ---------- */
/* A property's other calendar links (Vrbo, Booking.com, direct), besides door.ical. */
const MAX_EXTRA_LINKS = 3;
function extraLinks(door) {
  return (Array.isArray(door.icalExtra) ? door.icalExtra : [])
    .map(u => String(u || '').trim()).filter(Boolean).slice(0, MAX_EXTRA_LINKS);
}
/* What the dashboard may know about a property's calendar links: which sites, and
   whether each is working. Never the addresses, which work like passwords. */
/* After merging: how many stays and true owner blocks the property has. */
function mergedSummary(st) {
  if (!st || !st.extra) return null;
  const ev = parseFeed(st.ics || '');
  const guests = ev.filter(e => !e.isBlock);
  const bySite = {};
  for (const g of guests) bySite[g.source || 'Calendar'] = (bySite[g.source || 'Calendar'] || 0) + 1;
  return { guests: guests.length, blocks: ev.length - guests.length, bySite };
}
function linkSummary(door, st) {
  if (door.homeDates) return [];
  const extra = (st && st.extra) || [];
  return [{ source: sourceOf(door.ical), main: true, failures: (st && st.failures) || 0 },
    ...extraLinks(door).map((url, i) => {
      const x = extra.find(e => e.url === url) || {};
      return { source: sourceOf(url), index: i, failures: x.failures || 0, error: x.failures ? (x.error || 'not reachable') : null };
    })];
}
/* A link that suddenly lists no upcoming guest stays, when its last good copy had
   several, is far more often a hiccup at the booking site than every guest cancelling
   at once. Keep the last good copy until the empty answer repeats this many times.
   A single upcoming stay going away is an ordinary cancellation and goes through. */
/* A calendar that suddenly lists nothing is believed only after it has come back
   empty on 3 checks spread over at least an hour, so a site's brief outage (or someone
   pressing Sync three times) never reads as every booking cancelled. */
const EMPTY_CONFIRM_POLLS = 3;
const EMPTY_CONFIRM_MS = 60 * 60 * 1000;
const EMPTY_GUARD_MIN_STAYS = 2;
function upcomingGuestCount(text, t) {
  return parseFeed(text || '').filter(e => !e.isBlock && e.checkout >= t).length;
}
/* Returns the text to keep, or null to hold the last good copy for now. */
function guardEmptyFeed(holder, prevText, text, t, nowMs = Date.now()) {
  if (upcomingGuestCount(text, t) > 0 || upcomingGuestCount(prevText, t) < EMPTY_GUARD_MIN_STAYS) {
    holder.emptyStreak = 0;
    delete holder.emptySince;
    return text;
  }
  holder.emptyStreak = (holder.emptyStreak || 0) + 1;
  if (!holder.emptySince) holder.emptySince = new Date(nowMs).toISOString();
  if (holder.emptyStreak >= EMPTY_CONFIRM_POLLS && nowMs - Date.parse(holder.emptySince) >= EMPTY_CONFIRM_MS) {
    holder.emptyStreak = 0;
    delete holder.emptySince;
    return text;
  }
  return null;
}
const heldMessage = (holder) =>
  `the calendar listed no bookings, so the last good copy is kept until it stays empty for an hour (check ${holder.emptyStreak})`;

async function pollDoor(door, fetchImpl = fetch, ctx = singleCtx, { scheduled = false } = {}) {
  const st = ctx.store.doors[door.id] ||= { seenUids: null, ics: '', failures: 0, lastOk: null, linen: null };
  const now = () => new Date().toISOString();
  const grab = async (url) => {
    const r = await safeFetchIcal(url, { fetchImpl, headers: { 'User-Agent': 'turn-board/0.1 (calendar sync)' }, timeoutMs: 20000 });
    if (!r.ok) throw new Error(`HTTP ${r.status}`);
    const text = await r.text();
    if (!parseFeed(text).length && text.indexOf('BEGIN:VCALENDAR') === -1) throw new Error('not an iCal document');
    return text;
  };
  /* Each link is fetched, paced and kept on its own: an Airbnb outage never
     stops a healthy Vrbo link from updating, and the reverse. The main link's
     last good copy is kept apart from the merged schedule (st.ics). */
  if (st.mainIcs === undefined) st.mainIcs = st.ics || '';
  let fresh = false, mainError = null;
  if (!scheduled || feedDue(st)) {
    st.lastTry = now();
    try {
      // Encode each visit as a local calendar entry for the existing sync and assignment pipeline.
      const text = door.homeDates ? eventsToIcs(door.homeDates.map(date => ({
        uid: 'home-' + date, firstNight: addDays(date, -1), checkout: date,
        summary: 'Home cleaning', source: 'Residential'
      }))) : guardEmptyFeed(st, st.mainIcs, await grab(door.ical), today(ctx));
      Object.assign(st, { failures: 0, lastOk: now() });
      if (text === null) mainError = heldMessage(st);
      else { st.mainIcs = text; fresh = true; }
    } catch (err) {
      st.failures = (st.failures || 0) + 1;
      mainError = String(err.message || err);
    }
  }
  const extras = extraLinks(door);
  if (extras.length) {
    const prev = new Map((st.extra || []).map(x => [x.url, x]));
    const next = [];
    for (const url of extras) {
      const x = { ...(prev.get(url) || { ics: '', failures: 0, lastOk: null }), url, source: sourceOf(url) };
      if (!scheduled || feedDue(x)) {
        x.lastTry = now();
        try {
          const text = guardEmptyFeed(x, x.ics, await grab(url), today(ctx));
          Object.assign(x, { failures: 0, lastOk: now(), error: text === null ? heldMessage(x) : null });
          if (text !== null) { x.ics = text; fresh = true; }
        } catch (e) {
          Object.assign(x, { failures: (x.failures || 0) + 1, error: String(e.message || e) });
        }
      }
      next.push(x);
    }
    st.extra = next;
  } else {
    delete st.extra;
  }
  if (!fresh) return { ok: false, error: mainError || 'no link was due', changes: [] };

  st.ics = st.extra
    ? eventsToIcs(mergeFeeds([{ source: sourceOf(door.ical), text: st.mainIcs },
        ...st.extra.filter(x => x.ics).map(x => ({ source: x.source, text: x.ics }))]))
    : st.mainIcs;
  const events = parseFeed(st.ics);
  const guestUids = events.filter(e => !e.isBlock).map(e => e.uid);
  const changes = [];
  const live = new Map(events.filter(e => !e.isBlock).map(e => [e.uid, e]));
  if (st.seenUids) {
    const seen = new Set(st.seenUids);
    const wasStays = st.seenStays || {};
    for (const [uid, e] of live) {
      if (!seen.has(uid)) {
        changes.push({ type: 'added', doorId: door.id, door: door.name, uid,
          firstNight: e.firstNight, checkout: e.checkout, at: now() });
        continue;
      }
      // Same booking, new dates: the clean moves with it.
      const was = wasStays[uid];
      if (was && (was[0] !== e.firstNight || was[1] !== e.checkout))
        changes.push({ type: 'changed', doorId: door.id, door: door.name, uid,
          firstNight: e.firstNight, checkout: e.checkout,
          was: { firstNight: was[0], checkout: was[1] }, at: now() });
    }
    for (const uid of seen) if (!live.has(uid))
      changes.push({ type: 'removed', doorId: door.id, door: door.name, uid, at: now() });
  }
  st.seenUids = guestUids;
  st.seenStays = Object.fromEntries([...live].map(([uid, e]) => [uid, [e.firstNight, e.checkout]]));
  return mainError
    ? { ok: false, error: mainError, events: events.length, changes }
    : { ok: true, events: events.length, changes };
}

/* Which client a property belongs to. Optional; mostly used by cleaners who
   run several hosts' rentals from one account. Plain text, trimmed and capped. */
function cleanClient(v) {
  return String(v ?? '').replace(/\s+/g, ' ').trim().slice(0, 80);
}

/* A property's events with the host's answers about blocked dates applied:
   a block they called a guest stay becomes a guest, and gets a clean. */
function doorEvents(door, st) {
  return applyBlockAnswers(parseFeed(st?.ics || ''), door.blockKinds);
}
const hasGuestAnswers = (door) => Object.values(door.blockKinds || {}).includes('guest');

/* What the schedule asks about a property's blocked dates, and what it was told. */
function blockInfo(door, st, ctx) {
  const t = today(ctx);
  const answers = door.blockKinds || {};
  // With a second site's link the blocks it explains are already matched;
  // what's left is the host's own.
  const questions = extraLinks(door).length ? [] : blocksToAsk(parseFeed(st?.ics || ''), { today: t, answers });
  const answered = Object.entries(answers).map(([key, kind]) => {
    const [firstNight, checkout] = key.split('_');
    return { key, firstNight, checkout, kind };
  }).filter(a => a.checkout >= t).sort((a, b) => a.firstNight.localeCompare(b.firstNight));
  return { questions, answered };
}

/* Guest counts the host typed in, by stay ("firstNight_checkout"). Calendar
   links don't carry them. Kept on the property, like answers about blocks. */
const MAX_GUESTS = 50;
function guestCount(door, firstNight, checkout) {
  if (!firstNight || !checkout) return null;
  const n = (door.guestCounts || {})[`${firstNight}_${checkout}`];
  return Number.isInteger(n) && n > 0 ? n : null;
}

function jobsFor(door, stIn, ctx = singleCtx) {
  const st = stIn || (ctx ? ctx.store.doors[door.id] : null);
  if (!st || !st.ics) return [];
  const jobs = deriveJobs({
    id: door.id, name: door.name, hostName: door.who || '', platform: door.homeDates ? 'residential' : door.platform || 'ical',
    cleanerId: door.cleaner || '', cleanMinutes: door.minutes || 120,
    checkoutTime: door.checkout || '11:00', checkinTime: door.checkin || '15:00',
  }, doorEvents(door, st));
  const L = st.linen || null;
  const linenPick = L && L.status === 'offsite' ? (L.where || 'the laundromat') : null;
  const linenStuck = !!(L && L.status === 'dirtyout');
  const tz = door.timezone || ctx?.config?.timezone || 'America/New_York';
  /* A cleaner picked for one clean on the schedule wins over the property's
     usual cleaner. "" there means that clean has no cleaner. */
  const picked = ctx?.config?.assignments || {};
  return jobs.map(j => ({
    id: j.id, doorId: door.id, door: door.name, client: door.client || '',
    who: Object.hasOwn(picked, j.id) ? picked[j.id] : (door.cleaner || door.who || ''),
    picked: Object.hasOwn(picked, j.id),
    date: j.date, kind: j.kind, slack: j.slackDays, next: j.nextArrival, blocked: j.blockedAfter, source: j.source || '', marked: !!j.marked,
    minutes: j.minutes, from: j.windowStart, to: j.windowEnd, uid: j.uid,
    guests: guestCount(door, j.stayFrom, j.date), nextGuests: guestCount(door, j.nextArrival, j.nextCheckout),
    linen: L, linenPick, linenStuck, timezone: tz,
  }));
}

function allJobs(ctx = singleCtx) {
  const paused = pausedDoorIds(ctx);
  return (ctx.config.doors || []).filter(d => !paused.has(d.id))
    .flatMap(d => jobsFor(d, null, ctx)).sort((a, b) => a.date.localeCompare(b.date));
}

function notificationSettings(ctx) {
  const n = ctx.config.notifications || {};
  return {
    enabled: n.enabled !== false,
    sameDayOnly: !!n.sameDayOnly,
    includeLinenNotes: n.includeLinenNotes !== false,
    replyTo: String(n.replyTo || '').trim(),
    hostDone: n.hostDone !== false,
    hostLate: n.hostLate !== false,
  };
}
/* Field checks for what the setup pages send. A bad value is answered with a
   message, never saved: a broken time or date would break the calendar feed. */
const MAX_NAME = 80;
const isHhMm = v => typeof v === 'string' && /^([01]\d|2[0-3]):[0-5]\d$/.test(v);
const isYmd = v => {
  if (typeof v !== 'string' || !/^\d{4}-\d{2}-\d{2}$/.test(v)) return false;
  const d = new Date(`${v}T00:00:00Z`);
  return !Number.isNaN(d.getTime()) && d.toISOString().slice(0, 10) === v;
};
const isStayKey = (k, parts = 2) => typeof k === 'string' && k.split('_').length === parts && k.split('_').every(isYmd);
/* A name: a string (or number), trimmed, no longer than MAX_NAME. Returns null when it isn't one. */
const nameField = v => (typeof v === 'string' || typeof v === 'number') ? String(v).trim() : null;
function cleanText(v, max) {
  return String(v ?? '').replace(/\r\n?/g, '\n').replace(/[ \t]+/g, ' ').replace(/\n{3,}/g, '\n\n').trim().slice(0, max);
}
function ownerEmailOf(ctx) {
  /* The address saved on the Alerts page wins; the account email is the fallback. */
  return ctx.config.notifications?.replyTo || ctx.config.notifications?.hostEmail
    || ctx.workspaceOwner?.email || (HOSTED_MODE && tenantMgr && ctx.workspaceId ? tenantMgr.getUserById(ctx.workspaceId)?.email : '') || '';
}
function appUrlFor(ctx, origin = '') {
  const b = brandingFor(ctx);
  const base = String((b.customDomain ? `https://${b.customDomain}` : '') || origin || process.env.PUBLIC_APP_URL || '').replace(/\/+$/, '');
  return base ? `${base}/app` : '';
}
/* Tell the host, by email, that a clean was marked done. Only the first time
   a job is marked done, not when the cleaner edits it later. Host notes don't
   count against the cleaner alert quota. */
async function notifyHostDone(ctx, comp, { origin = '', fetchImpl = fetch } = {}) {
  const settings = notificationSettings(ctx);
  if (!settings.hostDone) return { ok: false, skipped: true, reason: 'Host done notes are off' };
  const to = ownerEmailOf(ctx);
  if (!isValidEmail(to)) return { ok: false, skipped: true, reason: 'No host email on file' };
  const brand = brandingFor(ctx);
  const msg = formatHostDoneEmail(comp, { workspaceName: brand.workspaceName, appUrl: appUrlFor(ctx, origin) });
  const r = await sendEmail({ to, ...msg }, { fetchImpl, dryRun: DRY }).catch(e => ({ ok: false, status: 'failed', error: e.message }));
  logNotification(ctx, { trigger: 'host-done', jobId: comp.jobId, door: comp.doorName, date: comp.date, kind: 'done',
    cleaner: comp.cleanerName, channel: 'email', to, status: r.status, provider: r.provider || null,
    summary: msg.subject, error: r.error || r.note || '' });
  ctx.saveStore();
  return r;
}
function nowMinutesIn(tz) {
  try {
    const p = new Intl.DateTimeFormat('en-US', { timeZone: tz, hour: '2-digit', minute: '2-digit', hourCycle: 'h23' }).formatToParts(new Date());
    return (+p.find(x => x.type === 'hour').value) * 60 + (+p.find(x => x.type === 'minute').value);
  } catch { return null; }
}
/* Two hours before check-in, warn the host once about a same-day clean that
   isn't marked done yet. Runs after each scheduled calendar check. */
const LATE_WARN_MINUTES = 120;
async function checkLateCleans(ctx, { fetchImpl = fetch } = {}) {
  const settings = notificationSettings(ctx);
  if (!settings.hostLate) return [];
  const to = ownerEmailOf(ctx);
  if (!isValidEmail(to)) return [];
  const day = today(ctx);
  const now = nowMinutesIn(tzOf(ctx));
  if (now === null) return [];
  const done = ctx.store.completions || {};
  ctx.store.lateWarned ||= {};
  const out = [];
  for (const j of allJobs(ctx)) {
    if (j.date !== day || j.kind !== 'sameday' || done[j.id] || ctx.store.lateWarned[j.id]) continue;
    const [h, m] = String(j.to || '').split(':').map(Number);
    if (!Number.isFinite(h)) continue;
    const checkin = h * 60 + (m || 0);
    if (now < checkin - LATE_WARN_MINUTES || now >= checkin) continue;
    const msg = formatLateCleanEmail(j, { workspaceName: brandingFor(ctx).workspaceName, appUrl: appUrlFor(ctx) });
    const r = await sendEmail({ to, ...msg }, { fetchImpl, dryRun: DRY }).catch(e => ({ ok: false, status: 'failed', error: e.message }));
    ctx.store.lateWarned[j.id] = new Date().toISOString();
    logNotification(ctx, { trigger: 'host-late', jobId: j.id, door: j.door, date: j.date, kind: 'late',
      cleaner: j.who, channel: 'email', to, status: r.status, provider: r.provider || null,
      summary: msg.subject, error: r.error || r.note || '' });
    out.push({ jobId: j.id, status: r.status });
  }
  const keys = Object.keys(ctx.store.lateWarned);
  if (keys.length > 200) for (const k of keys.slice(0, keys.length - 200)) delete ctx.store.lateWarned[k];
  if (out.length) ctx.saveStore();
  return out;
}
function currentMonthKey() {
  return new Date().toISOString().slice(0, 7);
}
function workspaceOwnerOf(ctx) {
  return ctx?.workspaceOwner || (ctx?.workspaceId && tenantMgr ? tenantMgr.getUserById(ctx.workspaceId) : ctx?.user);
}
function workspacePlan(ctx) {
  if (!HOSTED_MODE) return 'pro';
  return workspaceOwnerOf(ctx)?.plan === 'pro' ? 'pro' : 'free';
}
/* Properties beyond the plan's limit, e.g. after a Pro subscription ends.
   They are kept (nothing is deleted) but not polled, scheduled or alerted
   until the workspace is Pro again; the earliest-added ones stay active. */
function pausedDoorIds(ctx) {
  if (!HOSTED_MODE || workspacePlan(ctx) === 'pro') return new Set();
  const lim = workspaceOwnerOf(ctx)?.propertyLimit;
  const limit = Number.isInteger(lim) && lim >= 0 ? lim : FREE_PROPERTY_LIMIT;
  return new Set((ctx.config.doors || []).slice(limit).map(d => d.id));
}
function notificationUsageInfo(ctx) {
  const month = currentMonthKey();
  const bucket = (ctx.store.notificationUsage && ctx.store.notificationUsage[month]) || { email: 0, sms: 0 };
  if (!HOSTED_MODE) {
    return { month, emailUsed: bucket.email || 0, smsUsed: bucket.sms || 0, emailLimit: null, smsLimit: null, plan: 'self-hosted' };
  }
  const plan = workspacePlan(ctx);
  const q = PLAN_QUOTAS[plan] || PLAN_QUOTAS.free;
  return { month, emailUsed: bucket.email || 0, smsUsed: bucket.sms || 0, emailLimit: q.email, smsLimit: q.sms, plan };
}
function incrementUsage(ctx, channel) {
  const month = currentMonthKey();
  ctx.store.notificationUsage ||= {};
  ctx.store.notificationUsage[month] ||= { email: 0, sms: 0 };
  ctx.store.notificationUsage[month][channel] = (ctx.store.notificationUsage[month][channel] || 0) + 1;
}
function brandingFor(ctx) {
  if (HOSTED_MODE && tenantMgr && ctx?.workspaceId) {
    return tenantMgr.getBranding(ctx.workspaceId);
  }
  const b = ctx?.config?.branding || {};
  return {
    workspaceName: String(b.workspaceName || '').trim() || 'Turn Board',
    customWorkspaceName: String(b.workspaceName || '').trim(),
    accentColor: String(b.accentColor || '').trim(),
    customDomain: '',
  };
}
function findCleanerByName(ctx, name) {
  if (!cleanName(name)) return null;
  return (ctx.config.cleaners || []).find(c => sameName(c.name, name)) || null;
}
/* The saved cleaner a typed name means. Exact (ignoring case, extra spaces and
   a final dot) first; otherwise the one saved cleaner whose name starts with
   what was typed, so "Rosa" finds "Rosa M.". Two such cleaners: no guess. */
function resolveCleaner(ctx, typed) {
  const shown = String(typed ?? '').replace(/\s+/g, ' ').trim();
  const t = cleanName(shown);
  if (!t) return { name: '', cleaner: null, how: 'none', options: [] };
  const list = ctx.config.cleaners || [];
  const exact = list.find(c => cleanName(c.name) === t);
  if (exact) return { name: exact.name, cleaner: exact, how: 'exact', options: [] };
  const near = list.filter(c => cleanName(c.name).startsWith(t + ' '));
  if (near.length === 1) return { name: near[0].name, cleaner: near[0], how: 'near', typed: shown, options: [] };
  return { name: shown, cleaner: null, how: near.length ? 'ambiguous' : 'unknown', options: near.map(c => c.name) };
}
/* What the host is told after assigning a name, so a typo can't fail silently. */
function cleanerNote(r) {
  if (r.how === 'near') return `Assigned to ${r.name}, your saved cleaner.`;
  if (r.how === 'ambiguous') return `More than one saved cleaner could be "${r.name}" (${r.options.join(', ')}). Type the full name so the right one gets alerts.`;
  if (r.how === 'unknown') return `"${r.name}" isn't one of your saved cleaners yet, so they won't get a schedule link or alerts. Add them on the Cleaners page with the same name.`;
  return '';
}
function logNotification(ctx, entry) {
  ctx.store.notificationLog = [{
    id: 'nt' + Date.now().toString(36) + Math.random().toString(36).slice(2, 6),
    at: new Date().toISOString(),
    ...entry,
  }, ...(ctx.store.notificationLog || [])].slice(0, 100);
}
/* Hosted, texts go only to cleaners who opted in themselves on their own
   schedule link, for the exact number they opted in with. A host ticking
   "has consented" is not enough on its own (carrier rules for toll-free and
   10DLC need the recipient's own opt-in). Self-hosted keeps the host's word. */
function cleanerSmsOptedIn(c) {
  if (!HOSTED_MODE) return true;
  if (!c || !c.smsSelfOptIn) return false;
  const p = normalizePhone(c.phone || '');
  return Boolean(p) && normalizePhone(c.smsSelfOptInPhone || '') === p;
}
/* The host's side of the switch: SMS is one of this cleaner's channels and
   their alerts are not turned off. Both sides must be on for a text to go. */
function hostSmsEnabledFor(c) {
  return Boolean(c) && c.notifyEnabled !== false && normalizeChannels(c.channels).includes('sms');
}
/* A send counts as made when it went out, or in a --dry-run. A preview because no email
   or SMS provider is set up sent nothing: the cleaning isn't marked alerted (so it is
   sent once a provider is added) and doesn't count against the month's quota. */
const delivered = r => r.status === 'sent' || (r.status === 'preview' && !r.unconfigured);
async function notifyForJob(job, { ctx = singleCtx, cleaner: cleanerIn = null, trigger = 'auto', channels = null, isTest = false, origin = '', force = false, schedule = null, change = null, retrying = false, idempotencyKey: retryKeyIn = '', fetchImpl = fetch } = {}) {
  const settings = notificationSettings(ctx);
  const cleaner = cleanerIn || findCleanerByName(ctx, job.who);
  if (!cleaner) return { ok: false, skipped: true, reason: 'No cleaner profile matched for ' + (job.who || 'this property'), results: [] };
  if (!isTest && job.doorId && pausedDoorIds(ctx).has(job.doorId)) {
    return { ok: false, skipped: true, reason: 'Property is paused on the Free plan. Upgrade to Pro to turn it back on.', results: [] };
  }
  if (trigger === 'auto' || trigger === 'intro') {
    if (!settings.enabled) return { ok: false, skipped: true, reason: 'Notifications paused', results: [] };
    if (cleaner.notifyEnabled === false) return { ok: false, skipped: true, reason: 'Notifications disabled for cleaner', results: [] };
    if (trigger === 'auto' && !change && settings.sameDayOnly && job.kind !== 'sameday') return { ok: false, skipped: true, reason: 'Same-day only rule active', results: [] };
  }
  const desired = channels ? normalizeChannels(channels) : normalizeChannels(cleaner.channels);
  if (!desired.length) return { ok: false, skipped: true, reason: 'No email or SMS channel enabled for ' + cleaner.name, results: [] };

  ctx.store.notified ||= {};
  const many = Array.isArray(schedule) && schedule.length ? schedule : null;
  // A schedule message is kept per cleaner, so a cleaner who takes over a
  // property still gets the cleanings that were already sent to the last one.
  // Every send is also kept under the cleaner who got it, so a schedule
  // message later skips what that cleaner already has from any alert.
  const mine = cleaner.token ? `:${cleaner.token}` : '';
  const who = trigger === 'intro' ? mine : '';
  const isNew = (j, ch) => !ctx.store.notified[`${j.id}:${ch}${who}`];
  // A cancelled or moved cleaning goes only to a cleaner who was told about it on that
  // channel, and once per change (tag), so a cleaner never hears of one they never had.
  // What each channel was last told about this cleaning is kept in store.told, so a
  // booking that moves back and forth, or is cancelled, re-booked and cancelled again,
  // gets a message each time it differs from what the cleaner last heard.
  const tag = change ? `:${change.type}:${job.date}` : '';
  ctx.store.told ||= {};
  const told = ch => ctx.store.told[`${job.id}:${ch}`];
  const needsChange = ch => {
    const tl = told(ch);
    if (!tl) return !!ctx.store.notified[`${job.id}:${ch}`] && !ctx.store.notified[`${job.id}:${ch}${tag}`];
    if (tl.cancelled) return false;
    return change.type === 'cancelled' || tl.date !== job.date || tl.from !== job.from || tl.to !== job.to;
  };
  const pending = change
    ? desired.filter(needsChange)
    : desired.filter(ch => force || isTest || (many ? many.some(j => isNew(j, ch)) : isNew(job, ch)));
  if (!pending.length) return { ok: true, skipped: true, reason: 'Already notified', results: [] };

  // Enforce monthly plan quotas in HOSTED_MODE
  const usage = notificationUsageInfo(ctx);
  const allowed = [];
  const blockedResults = [];
  for (const ch of pending) {
    if (ch === 'sms' && (cleaner.smsOptOut || smsOptOutStore.isOptedOut(cleaner.phone))) {
      blockedResults.push({
        channel: 'sms', ok: false, status: 'blocked', to: cleaner.phone || '',
        provider: 'twilio',
        error: 'Recipient opted out of SMS notifications (replied STOP).',
      });
      continue;
    }
    if (ch === 'sms' && !cleanerSmsOptedIn(cleaner)) {
      blockedResults.push({
        channel: 'sms', ok: false, status: 'blocked', to: cleaner.phone || '',
        provider: 'twilio',
        error: `Waiting for ${cleaner.name || 'the cleaner'} to turn on text alerts from their schedule link.`,
      });
      continue;
    }
    if (HOSTED_MODE) {
      const limit = ch === 'sms' ? usage.smsLimit : usage.emailLimit;
      const used = ch === 'sms' ? usage.smsUsed : usage.emailUsed;
      if (limit === 0) {
        blockedResults.push({
          channel: ch, ok: false, status: 'blocked', to: ch === 'sms' ? cleaner.phone : cleaner.email,
          error: `${ch.toUpperCase()} alerts require Turn Board Pro.`,
        });
        continue;
      }
      if (limit !== null && used >= limit) {
        blockedResults.push({
          channel: ch, ok: false, status: 'blocked', to: ch === 'sms' ? cleaner.phone : cleaner.email,
          error: `Monthly ${ch.toUpperCase()} quota reached (${used}/${limit}).`,
        });
        continue;
      }
    }
    allowed.push(ch);
  }

  const brand = brandingFor(ctx);
  const customBase = brand.customDomain ? `https://${brand.customDomain}` : '';
  const baseOrigin = String(customBase || origin || process.env.PUBLIC_APP_URL || '').replace(/\/+$/, '');
  const cleanerUrl = baseOrigin && cleaner.token ? `${baseOrigin}/c/${cleaner.token}` : '';
  const ownerEmail = ctx.workspaceOwner?.email || (HOSTED_MODE && tenantMgr && ctx.workspaceId ? tenantMgr.getUserById(ctx.workspaceId)?.email : '') || '';
  const replyTo = settings.replyTo || ownerEmail;

  /* Each automatic alert gets its own key, kept with its retry, so a retry after a
     timeout (the first send may have gone through) isn't delivered twice. A later alert
     about the same booking (cancelled, then back) gets a new key, so it is never taken
     for a repeat. Manual sends and tests carry no key. */
  const idempotencyKey = trigger === 'auto' && !force && !isTest
    ? (retryKeyIn || 'tb-' + randomBytes(20).toString('hex'))
    : '';
  const dispatched = allowed.length ? await dispatchTurnoverNotification({
    job,
    cleaner,
    cleanerUrl,
    includeLinenNotes: settings.includeLinenNotes,
    replyTo,
    workspaceName: brand.workspaceName,
    channels: allowed,
    isTest,
    schedule: many,
    change,
    fetchImpl,
    dryRun: DRY,
    isPhoneOptedOut: (p) => smsOptOutStore.isOptedOut(p),
    idempotencyKey,
  }) : [];

  const results = [...dispatched, ...blockedResults];

  for (const r of results) {
    if (r.optedOut && r.channel === 'sms' && cleaner.phone) smsOptOutStore.markOptOut(cleaner.phone, 'STOP');
    if (delivered(r)) {
      const at = new Date().toISOString();
      if (change) {
        ctx.store.notified[`${job.id}:${r.channel}${tag}`] = at;
        ctx.store.told[`${job.id}:${r.channel}`] = { date: job.date, from: job.from, to: job.to, at,
          ...(change.type === 'cancelled' ? { cancelled: true } : {}) };
        // Cancelled: if the booking comes back, it is news again.
        if (change.type === 'cancelled') {
          delete ctx.store.notified[`${job.id}:${r.channel}`];
          if (mine) delete ctx.store.notified[`${job.id}:${r.channel}${mine}`];
        }
      } else if (!isTest) for (const j of (many || [job])) {
        ctx.store.notified[`${j.id}:${r.channel}`] = at;
        if (mine) ctx.store.notified[`${j.id}:${r.channel}${mine}`] = at;
        ctx.store.told[`${j.id}:${r.channel}`] = { date: j.date, from: j.from, to: j.to, at };
      }
      incrementUsage(ctx, r.channel);
    } else if (!retrying && !isTest && !many && (trigger === 'auto') && isTransientFailure(r)) {
      queueRetry(ctx, { kind: 'notify', channel: r.channel, job, change, cleaner: cleaner.name, error: r.error || '',
        ...(idempotencyKey ? { idempotencyKey } : {}) });
    }
    logNotification(ctx, {
      trigger,
      jobId: job.id,
      door: many ? [...new Set(many.map(j => j.door))].join(', ') : job.door,
      date: job.date,
      kind: change ? change.type : many ? 'schedule' : job.kind,
      cleaner: cleaner.name,
      channel: r.channel,
      to: r.to || '',
      status: r.status,
      provider: r.provider || null,
      summary: r.summary || '',
      error: r.error || r.note || '',
    });
  }
  ctx.saveStore();
  return { ok: results.some(r => r.ok), skipped: false, results };
}

/* When a cleaner is first assigned (property added or changed, or the cleaner
   saved after the property), send one message with the cleanings already
   booked in the next two weeks. Jobs it covers count as alerted, so saving
   again doesn't send them twice. */
const INTRO_DAYS = 14;
async function sendScheduleIntro(ctx, cleaner, { origin = '', fetchImpl = fetch } = {}) {
  if (!cleaner) return null;
  const from = today(ctx), until = addDays(from, INTRO_DAYS);
  const jobs = allJobs(ctx).filter(j => sameName(j.who, cleaner.name) && j.date >= from && j.date <= until);
  if (!jobs.length) return { sent: false, count: 0, reason: 'No cleanings booked in the next two weeks yet.' };
  const r = await notifyForJob(jobs[0], { ctx, cleaner, trigger: 'intro', schedule: jobs, origin, fetchImpl });
  const okCh = r.results.filter(delivered).map(x => x.channel);
  if (okCh.length) log(`intro ${cleaner.name}: ${jobs.length} cleaning(s) by ${okCh.join('+')}`);
  return {
    sent: okCh.length > 0, count: jobs.length, channels: okCh,
    reason: okCh.length ? '' : (r.reason || r.results.map(x => x.error).filter(Boolean)[0]
      || (r.results.some(x => x.unconfigured) ? 'no email or text service is set up on this server yet' : '')),
  };
}
function introNote(intro, name) {
  if (!intro) return '';
  if (intro.sent) return `${name} was sent the ${intro.count} cleaning${intro.count === 1 ? '' : 's'} already booked.`;
  if (intro.reason === 'Already notified') return '';
  return intro.reason ? `${name} wasn't sent the cleanings already booked: ${intro.reason}` : '';
}

/* Retries for alerts and webhooks that failed for a reason that may pass: a network
   error, a timeout, a 429 or a 5xx. A 4xx (bad address, bad key) is not retried.
   Tried again after 5 min, 15 min, 1 h, 3 h and 6 h, then given up and logged. */
const RETRY_DELAYS_MS = [5, 15, 60, 180, 360].map(m => m * 60 * 1000);
const RETRY_QUEUE_MAX = 200;
function isTransientFailure(r) {
  if (!r || r.status !== 'failed') return false;
  const m = /HTTP (\d{3})/.exec(String(r.error || ''));
  if (!m) return true; // network error or timeout
  const code = +m[1];
  return code === 408 || code === 425 || code === 429 || code >= 500;
}
function isTransientHook(d) {
  if (!d || d.ok) return false;
  if (!d.status) return !/private or local network|start with https|look like a web address|too long/i.test(String(d.error || ''));
  return d.status === 408 || d.status === 425 || d.status === 429 || d.status >= 500;
}
function retryKey(item) {
  return item.kind === 'notify'
    ? `notify:${item.channel}:${item.job?.id}:${item.change?.type || 'new'}:${item.job?.date}`
    : `hook:${item.payload?.event}:${item.payload?.turnover_id || item.payload?.booking_uid}:${item.date}`;
}
function queueRetry(ctx, item) {
  const q = ctx.store.retryQueue ||= [];
  const key = retryKey(item);
  if (q.some(x => retryKey(x) === key)) return;
  q.push({ ...item, attempts: 0, nextAt: new Date(Date.now() + RETRY_DELAYS_MS[0]).toISOString(),
    error: String(item.error || '').slice(0, 200) });
  if (q.length > RETRY_QUEUE_MAX) q.splice(0, q.length - RETRY_QUEUE_MAX);
}
/* At most this many sends per run, so a long queue can't hold up the calendar checks. */
const RETRY_PER_RUN = 20;
async function processRetries(ctx, { fetchImpl = fetch, nowMs = Date.now() } = {}) {
  const q = ctx.store.retryQueue || [];
  if (!q.length || ctx.retrying) return { tried: 0 };
  ctx.retrying = true;
  try {
    const keep = [];
    let tried = 0;
    // Once a provider or the webhook app can't be reached, the rest wait for the next round.
    const down = new Set();
    const later = (item) => { item.nextAt = new Date(nowMs + RETRY_DELAYS_MS[Math.min(item.attempts, RETRY_DELAYS_MS.length - 1)]).toISOString(); keep.push(item); };
    for (const item of q.slice()) {
      if (Date.parse(item.nextAt) > nowMs || tried >= RETRY_PER_RUN) { keep.push(item); continue; }
      const lane = item.kind === 'hook' ? 'hook' : `notify:${item.channel}`;
      if (down.has(lane)) { later(item); continue; }
      let failure = null;
      if (item.kind === 'notify') {
        const cleaner = findCleanerByName(ctx, item.cleaner);
        if (!cleaner) continue;
        // A new-cleaning alert is only still worth sending if that cleaning still stands.
        const job = item.change ? item.job : allJobs(ctx).find(j => j.id === item.job?.id && j.date >= today(ctx));
        if (!job) continue;
        tried++;
        const nr = await notifyForJob(job, { ctx, cleaner, trigger: 'auto', channels: [item.channel],
          change: item.change || null, retrying: true, idempotencyKey: item.idempotencyKey || '', fetchImpl });
        const r = (nr.results || []).find(x => x.channel === item.channel);
        if (!r || !isTransientFailure(r)) continue;
        if (!/HTTP \d{3}/.test(String(r.error || ''))) down.add(lane);
        failure = r;
      } else if (item.kind === 'hook') {
        if (!hookSettings(ctx.config).on || DRY) continue;
        if (!hookStillTrue(ctx, item.payload)) continue; // the booking changed again since
        tried++;
        const d = await deliverHook(ctx.config.zapier || {}, item.payload, { fetchImpl, timeoutMs: 5000 });
        logZapier(ctx.store, { event: item.payload?.event, property: item.property, date: item.date,
          ok: d.ok, status: d.status, error: d.error || null, retry: item.attempts + 1 });
        if (!isTransientHook(d)) continue;
        if (!d.status) down.add(lane);
        failure = d;
      } else continue;
      item.attempts += 1;
      item.error = String(failure.error || '').slice(0, 200);
      if (item.attempts >= RETRY_DELAYS_MS.length) {
        log(`gave up on ${item.kind} ${item.channel || item.payload?.event || ''} after ${item.attempts + 1} tries: ${item.error}`);
        continue;
      }
      item.nextAt = new Date(nowMs + RETRY_DELAYS_MS[item.attempts]).toISOString();
      keep.push(item);
    }
    // Anything queued while this ran is kept too.
    const seen = new Set(q);
    for (const item of (ctx.store.retryQueue || [])) if (!seen.has(item)) keep.push(item);
    ctx.store.retryQueue = keep;
    return { tried };
  } finally {
    ctx.retrying = false;
  }
}

/* A queued webhook is sent late only if it still says what is true now: an added or
   moved cleaning that is still on that date, or a cancelled one that is still gone. */
function hookStillTrue(ctx, payload) {
  const id = payload?.turnover_id;
  if (!id) return true;
  const job = allJobs(ctx).find(j => j.id === id);
  if (payload.event === 'cleaning.cancelled') return !job;
  return !!job && job.date === payload.date;
}

/* Records of what was sent are only needed while the cleaning is ahead. Drop them a
   week after its date (or, for alert records that carry no date, after 400 days),
   so the store doesn't grow with every booking ever seen. */
function pruneSentRecords(ctx, nowMs = Date.now()) {
  const cutoff = addDays(today(ctx), -7);
  for (const [k, v] of Object.entries(ctx.store.pushed || {}))
    if (v && typeof v === 'object' && v.date && v.date < cutoff) delete ctx.store.pushed[k];
  for (const [k, v] of Object.entries(ctx.store.told || {}))
    if (!v || (v.date && v.date < cutoff)) delete ctx.store.told[k];
  const old = nowMs - 400 * 864e5;
  for (const [k, v] of Object.entries(ctx.store.notified || {}))
    if (Date.parse(v) < old) delete ctx.store.notified[k];
}

/* One workspace's calendar checks run one at a time: a "Sync now" during the scheduled
   check waits for it, instead of both reading and writing the same bookings at once.
   A check that is already waiting to run is joined rather than queued again (a manual
   one only joins a manual one, since a scheduled check skips links that are backing off). */
/* Kept by workspace id, not on ctx: each request works on its own copy of ctx. */
const pollLanes = new Map();
const laneOf = ctx => {
  const k = ctx.workspaceId || '';
  if (!pollLanes.has(k)) pollLanes.set(k, { tail: null, queued: null });
  return pollLanes.get(k);
};
function inPollLane(ctx, fn) {
  const lane = laneOf(ctx);
  const p = (lane.tail || Promise.resolve()).catch(() => {}).then(fn);
  const tail = p.finally(() => { if (lane.tail === tail) lane.tail = null; });
  tail.catch(() => {});
  lane.tail = tail;
  return p;
}
function pollTenant(ctx, fetchImpl = fetch, opts = {}) {
  const scheduled = !!opts.scheduled;
  const lane = laneOf(ctx);
  const q = lane.queued;
  if (q && (!q.scheduled || scheduled)) return q.promise;
  const entry = { scheduled };
  entry.promise = inPollLane(ctx, () => {
    if (lane.queued === entry) lane.queued = null;
    return pollTenantNow(ctx, fetchImpl, { scheduled });
  });
  lane.queued = entry;
  return entry.promise;
}
async function pollTenantNow(ctx, fetchImpl = fetch, { scheduled = false } = {}) {
  const out = [];
  const paused = pausedDoorIds(ctx);
  for (const door of (ctx.config.doors || [])) {
    if (paused.has(door.id)) continue;
    // Scheduled syncs pace links that keep failing (see feed-backoff.js);
    // a manual sync always tries.
    const fst = ctx.store.doors[door.id];
    if (scheduled && !feedDue(fst) && !(fst?.extra || []).some(x => feedDue(x))) continue;
    const hooks = hookSettings(ctx.config);
    const jobsBefore = jobsFor(door, null, ctx);
    const r = await pollDoor(door, fetchImpl, ctx, { scheduled });
    out.push({ door: door.name, ...r });
    if (r.changes.length) {
      ctx.store.changes ||= [];
      ctx.store.changes.unshift(...r.changes);
      const t = today(ctx);
      const doorJobs = jobsFor(door, null, ctx);
      // The clean a change is about, before and after it. A changed booking's old
      // clean date goes into the change, so webhooks and alerts can say what moved.
      for (const ch of r.changes) {
        if (ch.type !== 'changed') continue;
        const before = jobsBefore.find(j => j.uid === ch.uid);
        if (before) ch.wasDate = before.date;
      }
      if (hooks.on) await sendChangeHooks(ctx, door, r.changes, jobsBefore, { fetchImpl });
      if (notificationSettings(ctx).enabled) {
        for (const ch of r.changes) {
          let job = null, change = null;
          if (ch.type === 'added') {
            job = doorJobs.find(j => j.uid === ch.uid && j.date >= t);
          } else if (ch.type === 'removed') {
            job = jobsBefore.find(j => j.uid === ch.uid && j.date >= t);
            change = { type: 'cancelled' };
          } else if (ch.type === 'changed') {
            job = doorJobs.find(j => j.uid === ch.uid && j.date >= t);
            const before = jobsBefore.find(j => j.uid === ch.uid);
            // Moved within the same day's window: nothing for the cleaner to do differently.
            if (job && before && before.date === job.date && before.from === job.from && before.to === job.to) job = null;
            if (job && before) change = { type: 'moved', wasDate: before.date };
          }
          if (!job) continue;
          const nr = await notifyForJob(job, { ctx, trigger: 'auto', change, fetchImpl });
          if (nr.results.length) {
            const summary = nr.results.map(x => `${x.channel}:${x.status}`).join(', ');
            log(`notify ${change ? change.type + ' ' : ''}${door.name} (${job.date}) -> ${job.who}: ${summary}`);
          }
        }
      }
    }
    log(r.ok ? `polled ${door.name}: ${r.events} events${r.changes.length ? `, ${r.changes.length} change(s)` : ''}`
             : `FAILED ${door.name}: ${r.error} (${ctx.store.doors[door.id].failures} in a row)`);
  }
  try { await processRetries(ctx, { fetchImpl }); }
  catch (e) { log('retry queue error:', e.message); }
  pruneSentRecords(ctx);
  ctx.store.changes = (ctx.store.changes || []).slice(0, 200);
  ctx.store.lastPoll = new Date().toISOString();
  ctx.saveStore();
  if (scheduled) {
    try { await checkLateCleans(ctx, { fetchImpl }); }
    catch (e) { log('late clean check error:', e.message); }
  }
  // Hosted accounts that turned on "send automatically" get new cleanings pushed
  // to Connecteam after each scheduled check. (Self-hosted keeps its own timer.)
  const ct = ctx.config.connecteam || {};
  if (HOSTED_MODE && scheduled && ct.autoSync && ct.apiKey && ct.schedulerId) {
    try { await syncConnecteam({ ctx, fetchImpl, dryRun: DRY }); }
    catch (e) { log('connecteam auto-sync error:', e.message); }
  }
  return out;
}

/* One webhook per new, moved or cancelled booking, for upcoming cleanings only.
   A delivery that fails for a reason that may pass is queued for a retry. */
async function sendChangeHooks(ctx, door, changes, jobsBefore, { fetchImpl = fetch } = {}) {
  const z = ctx.config.zapier || {};
  const hooks = hookSettings(ctx.config);
  const wanted = new Set(hooks.events);
  const workspace = brandingFor(ctx).workspaceName;
  const jobsNow = jobsFor(door, null, ctx);
  const now = today(ctx);
  let sent = 0, unreachable = false;
  const EVENT_OF = { added: 'cleaning.added', removed: 'cleaning.cancelled', changed: 'cleaning.changed' };
  for (const ch of changes) {
    const event = EVENT_OF[ch.type] || null;
    if (!event || !wanted.has(event)) continue;
    const job = (ch.type === 'removed' ? jobsBefore : jobsNow).find(j => j.uid === ch.uid && j.date >= now);
    if (!job) continue;
    if (++sent > 25) break; // a feed that suddenly lists everything shouldn't flood the Zap
    const payload = hookPayload(event, { job, change: ch, workspace, origin: PUBLIC_ORIGIN });
    if (DRY) { log(`webhook ${event} ${door.name} ${job.date}: not sent (dry run)`); continue; }
    // An app that can't be reached at all won't answer the next one either, and every
    // account's calendar check waits on this loop: queue the rest for a retry instead.
    if (unreachable) { queueRetry(ctx, { kind: 'hook', payload, property: door.name, date: job.date, error: 'not tried: app unreachable' }); continue; }
    const res = await deliverHook(z, payload, { fetchImpl, timeoutMs: 5000 });
    logZapier(ctx.store, { event, property: door.name, date: job.date, ok: res.ok, status: res.status, error: res.error || null });
    if (!res.ok) log(`webhook ${event} ${door.name} ${job.date}: ${res.error}`);
    if (isTransientHook(res)) queueRetry(ctx, { kind: 'hook', payload, property: door.name, date: job.date, error: res.error || '' });
    if (!res.ok && !res.status) unreachable = true;
  }
}

async function pollAll(fetchImpl = fetch, opts = {}) {
  if (HOSTED_MODE) {
    const all = [];
    for (const userId of tenantMgr.listUserIds()) {
      const ctx = tenantMgr.getTenant(userId);
      if ((ctx.config.doors || []).length) {
        all.push(...(await pollTenant(ctx, fetchImpl, opts)));
      }
    }
    return all;
  }
  return pollTenant(singleCtx, fetchImpl, opts);
}

/* Older versions kept only "sent at" for each shift, not Connecteam's ID, so a later
   cancel or move could not reach it. Read the shifts Connecteam has in the coming days
   and match them back:
   - a booking still there whose shift (same start and title) is found keeps that ID;
   - for the rest (cancelled, or moved before the upgrade), a leftover shift is removed
     only when its title and Connecteam's creation time show this Turn Board sent it,
     so a shift someone made by hand is never touched.
   Anything still unclear is listed for removal by hand, once. */
const sameIds = (a, b) => [...(a || [])].map(String).sort().join() === [...(b || [])].map(String).sort().join();
async function adoptLegacyShifts(ctx, { ct, pushedKey, everyJob, t, horizon, fetchImpl }) {
  const out = { removed: [], manual: [], problems: [] };
  const legacy = Object.entries(pushedKey).filter(([, rec]) => !rec || typeof rec !== 'object'
    || (!rec.shiftId && !rec.unmatched));
  if (!legacy.length) return out;
  const tz = ct.timezone || ctx.config.timezone || 'America/New_York';
  const days = Math.min(LIST_MAX_DAYS - 2, Math.max(horizon, 1) + 1);
  const startTime = zonedToEpochSeconds(t, '00:00', tz);
  const endTime = zonedToEpochSeconds(addDays(t, days), '00:00', tz);
  const list = await listShifts(ct, { startTime, endTime, fetchImpl });
  if (!list.ok) { out.problems.push(`couldn't read Connecteam shifts to match older ones: ${list.error}`); return out; }

  const claimed = new Set(Object.values(pushedKey).map(r => r && typeof r === 'object' && r.shiftId).filter(Boolean).map(String));
  const doorName = id => (ctx.config.doors || []).find(d => d.id === String(id).split(':')[0])?.name || '';
  const at = new Date().toISOString();
  const unresolved = new Map(); // door name -> [record ids]
  const lastListed = addDays(t, days - 1);
  for (const [id, rec] of legacy) {
    const job = everyJob.get(id);
    if (job && job.date < t) { delete pushedKey[id]; continue; } // already past: nothing left to change
    if (job && job.date > lastListed) { markUnmatched(id); continue; } // beyond what Connecteam lets us read
    if (job) {
      const sh = jobToShift(job, ct);
      const hit = list.shifts.find(s => s && !claimed.has(String(s.id)) && s.startTime === sh.startTime && s.title === sh.title);
      if (hit) {
        claimed.add(String(hit.id));
        // Record what Connecteam actually has, so a different end time or cleaner there
        // is seen below as a change and updated.
        pushedKey[id] = { at: (typeof rec === 'string' ? rec : rec?.at) || at, shiftId: String(hit.id), date: job.date,
          door: job.door, startTime: hit.startTime, endTime: Number(hit.endTime) || sh.endTime,
          assignedUserIds: Array.isArray(hit.assignedUserIds) ? hit.assignedUserIds : sh.assignedUserIds };
        continue;
      }
    }
    const name = job?.door || (rec && typeof rec === 'object' && rec.door) || doorName(id);
    if (!unresolved.has(name)) unresolved.set(name, []);
    unresolved.get(name).push({ id, sentAt: Date.parse(typeof rec === 'string' ? rec : rec?.at) || 0 });
  }

  /* A leftover shift is removed only with evidence that this Turn Board sent it: its
     title is the property's Turn Board title AND Connecteam's creation time is within
     a few minutes of when an unresolved record says it was sent. A same-titled shift
     made by hand, or one with no creation time, is never deleted: it's listed instead. */
  const SENT_WITHIN_MS = 10 * 60 * 1000;
  const createdMs = s => { const v = Number(s?.creationTime); return !v ? 0 : v > 1e12 ? v : v * 1000; };
  for (const [name, recs] of unresolved) {
    const titles = new Set(ownShiftTitles(name));
    const leftovers = list.shifts.filter(s => s && titles.has(s.title) && !claimed.has(String(s.id)));
    const ownerOf = s => recs.find(r => r.sentAt && createdMs(s) && Math.abs(createdMs(s) - r.sentAt) <= SENT_WITHIN_MS);
    const ours = leftovers.filter(ownerOf);
    const unclear = leftovers.length - ours.length;
    const cleared = new Set();
    let failed = false;
    for (const s of ours) {
      const d = await deleteShift(s.id, ct, { fetchImpl });
      if (d.ok) { claimed.add(String(s.id)); cleared.add(ownerOf(s).id); out.removed.push({ id: String(s.id), reason: 'stale' }); }
      else { failed = true; out.problems.push(`couldn't remove an older ${name} shift: ${d.error}`); }
    }
    if (failed) continue; // try again next sync
    if (unclear) out.manual.push(`${name}: ${unclear} shift(s) titled like Turn Board's that no booking matches`);
    // A record whose old shift was removed: a booking still there is sent again with its
    // time now. One with nothing found: don't send it again (it may have been removed by
    // hand), and a cancelled one is simply forgotten.
    for (const { id } of recs) {
      if (cleared.has(id) || !everyJob.get(id)) delete pushedKey[id];
      else markUnmatched(id);
    }
  }
  return out;

  function markUnmatched(id) {
    const job = everyJob.get(id);
    const rec = pushedKey[id];
    if (!job) { delete pushedKey[id]; return; }
    const sh = jobToShift(job, ct);
    pushedKey[id] = { at: (typeof rec === 'string' ? rec : rec?.at) || at, shiftId: null, unmatched: true,
      date: job.date, door: job.door, startTime: sh.startTime, endTime: sh.endTime, assignedUserIds: sh.assignedUserIds };
  }
}

async function syncConnecteam({ dryRun = DRY, fetchImpl = fetch, ctx = singleCtx } = {}) {
  const ct = ctx.config.connecteam || {};
  if (!ct.schedulerId || (!ct.apiKey && !dryRun))
    return { ok: false, problems: ['connecteam.schedulerId and connecteam.apiKey must be set in the config'] };
  const horizon = ct.horizonDays || 30;
  const until = addDays(today(ctx), horizon);
  const due = allJobs(ctx).filter(j => j.date >= today(ctx) && j.date <= until);

  const pushedKey = ctx.store.pushed ||= {};

  const t = today(ctx);
  const everyJob = new Map((ctx.config.doors || []).flatMap(d => jobsFor(d, null, ctx)).map(j => [j.id, j]));
  const removed = [], manual = [], deleteProblems = [];
  let moved = 0;

  /* Shifts sent by older versions have no saved ID. Look them up once in Connecteam. */
  if (!dryRun) {
    const found = await adoptLegacyShifts(ctx, { ct, pushedKey, everyJob, t, horizon, fetchImpl });
    removed.push(...found.removed);
    manual.push(...found.manual);
    deleteProblems.push(...found.problems);
  }

  /* Shifts already sent whose booking was cancelled are taken off Connecteam; a moved
     one is updated in place (or, if that fails, removed and sent again below).
     Paused properties count as still there: pausing must not delete their shifts. */
  const toMove = [];
  for (const [id, rec] of Object.entries(pushedKey)) {
    if (!rec || typeof rec !== 'object' || !rec.date || rec.date < t) continue; // older record, or already past
    const job = everyJob.get(id);
    let reason = null;
    if (!job) reason = 'cancelled';
    else {
      const sh = jobToShift(job, ct);
      if (sh.startTime !== rec.startTime || sh.endTime !== rec.endTime) reason = 'moved';
      // A different cleaner (or none) mapped to the property: update the shift too.
      else if (Array.isArray(rec.assignedUserIds) && sameIds(rec.assignedUserIds, sh.assignedUserIds) === false) reason = 'moved';
    }
    if (!reason) continue;
    if (!rec.shiftId) { manual.push(`${rec.door || id} ${rec.date} (${reason})`); continue; }
    if (reason === 'moved') { toMove.push({ id, shiftId: rec.shiftId, job }); continue; }
    if (dryRun) { removed.push({ id, reason }); continue; }
    const d = await deleteShift(rec.shiftId, ct, { fetchImpl });
    if (d.ok) { delete pushedKey[id]; removed.push({ id, reason }); }
    else deleteProblems.push(`couldn't remove the ${rec.door || ''} ${rec.date} shift: ${d.error}`);
  }
  if (toMove.length && !dryRun) {
    const u = await updateShifts(toMove, ct, { fetchImpl });
    const at = new Date().toISOString();
    for (const { shiftId, shift } of u.updated) {
      const m = toMove.find(x => x.shiftId === shiftId);
      pushedKey[m.id] = { at, shiftId, date: m.job.date, door: m.job.door, startTime: shift.startTime, endTime: shift.endTime,
        assignedUserIds: shift.assignedUserIds };
      moved++;
    }
    // An update Connecteam refused (the shift was deleted there, say): remove and resend.
    for (const shiftId of u.failed) {
      const m = toMove.find(x => x.shiftId === shiftId);
      const d = await deleteShift(shiftId, ct, { fetchImpl });
      if (d.ok) { delete pushedKey[m.id]; removed.push({ id: m.id, reason: 'moved' }); }
      else deleteProblems.push(`couldn't move the ${m.job.door} shift to ${m.job.date}: ${u.problems[0] || d.error}`);
    }
  } else if (dryRun) moved = toMove.length;

  const fresh = due.filter(j => !pushedKey[j.id]);
  const res = await pushShifts(fresh, ct, { dryRun, fetchImpl });
  if (!dryRun) {
    // Record every shift Connecteam accepted, even when a later batch failed,
    // so the next sync doesn't send those again.
    const at = new Date().toISOString();
    fresh.slice(0, res.ok ? fresh.length : (res.sent || 0)).forEach((j, i) => {
      const sh = res.shifts?.[i] || jobToShift(j, ct);
      pushedKey[j.id] = { at, shiftId: res.ids?.[i] || null, date: j.date, door: j.door,
        startTime: sh.startTime, endTime: sh.endTime, assignedUserIds: sh.assignedUserIds };
    });
    const problems = [...deleteProblems, ...(res.ok ? [] : (res.problems || []))];
    if (manual.length) problems.push(`Remove by hand in Connecteam (sent before Turn Board kept shift IDs): ${manual.slice(0, 5).join(', ')}`);
    ctx.store.connecteamLast = { at, ok: !!res.ok && !deleteProblems.length, sent: res.ok ? fresh.length : (res.sent || 0),
      removed: removed.length, moved, problem: problems.length ? String(problems[0]).slice(0, 300) : null };
    ctx.saveStore();
  }
  log(`connecteam sync: ${res.ok ? 'ok' : 'FAILED'} — ${fresh.length} new of ${due.length} due, ${moved} moved, ${removed.length} removed`
    + (dryRun ? ' (dry run)' : '') + (res.problems.length ? ` — ${res.problems[0]}` : '')
    + (deleteProblems.length ? ` — ${deleteProblems[0]}` : ''));
  return { ...res, due: due.length, attempted: fresh.length, moved, removed: removed.length, manual };
}

function integrationsState(ctx, { revealSecret = false } = {}) {
  const ct = ctx.config.connecteam || {};
  const z = ctx.config.zapier || {};
  const hooks = hookSettings(ctx.config);
  return {
    connecteam: {
      schedulerId: ct.schedulerId || null,
      hasKey: !!ct.apiKey,
      autoSync: !!ct.autoSync,
      userIdByDoor: ct.userIdByDoor || {},
      sentCount: Object.keys(ctx.store.pushed || {}).length,
      lastSync: ctx.store.connecteamLast || null,
    },
    zapier: {
      on: hooks.on,
      saved: !!z.url,
      urlHint: z.url ? maskHookUrl(z.url) : '',
      events: hooks.events,
      secret: revealSecret ? (z.secret || null) : null,
      log: (ctx.store.zapierLog || []).slice(0, 10),
    },
    properties: (ctx.config.doors || []).map(d => ({ id: d.id, name: d.name, cleaner: d.cleaner || d.who || '' })),
  };
}

/* ---------- http helpers ---------- */
const json = (res, code, body) => {
  res.writeHead(code, { 'Content-Type': 'application/json' });
  res.end(JSON.stringify(body, null, 2));
};
const MAX_BODY_BYTES = 512 * 1024;
const readRaw = req => new Promise((resolve, reject) => {
  // Keep raw bytes and decode once at the end: decoding chunk by chunk corrupts a
  // multi-byte character split across two chunks, which breaks Stripe's signature check.
  const chunks = []; let bytes = 0, tooBig = false;
  req.on('data', c => {
    bytes += c.length;
    if (bytes > MAX_BODY_BYTES) { tooBig = true; return; }
    chunks.push(typeof c === 'string' ? Buffer.from(c) : c);
  });
  req.on('end', () => tooBig ? reject(new HttpError(413, 'That request is too large.')) : resolve(Buffer.concat(chunks).toString('utf8')));
  req.on('error', reject);
});
/* A request body is a JSON object, or empty. Anything else is answered 400 (bad JSON,
   or not an object) or 413 (too large) by the handler's catch, never read as {}. */
class HttpError extends Error { constructor(status, msg) { super(msg); this.status = status; } }
const readBody = async req => {
  const raw = await readRaw(req);
  if (!raw || !raw.trim()) return {};
  let v;
  try { v = JSON.parse(raw); } catch { throw new HttpError(400, "That request isn't valid JSON."); }
  if (!v || typeof v !== 'object' || Array.isArray(v)) throw new HttpError(400, 'The request body must be a JSON object.');
  return v;
};

/* ---------- linen helpers ---------- */
const LINEN_STATUSES = ['onsite', 'offsite', 'dirtyout', 'unknown'];
const LINEN_ALIASES = {
  on_site: 'onsite', 'on-site': 'onsite', at_property: 'onsite', delivered: 'onsite',
  stocked: 'onsite', clean_on_site: 'onsite', returned: 'onsite',
  off_site: 'offsite', 'off-site': 'offsite', at_laundry: 'offsite', at_laundromat: 'offsite',
  ready_for_pickup: 'offsite', pickup: 'offsite', collect: 'offsite',
  dirty_out: 'dirtyout', 'dirty-out': 'dirtyout', dropped: 'dirtyout', in_wash: 'dirtyout',
  sent_to_laundry: 'dirtyout', processing: 'dirtyout',
};
function normaliseStatus(raw) {
  const v = String(raw ?? '').trim().toLowerCase().replace(/\s+/g, '_');
  if (LINEN_STATUSES.includes(v)) return v;
  return LINEN_ALIASES[v] || null;
}
function resolveDoor(ctx, ref) {
  if (!ref) return null;
  const s = String(ref).trim().toLowerCase();
  const doors = ctx.config.doors || [];
  return doors.find(d => String(d.id).toLowerCase() === s)
      || doors.find(d => String(d.name).toLowerCase() === s)
      || doors.find(d => String(d.externalId || '').toLowerCase() === s)
      || null;
}
function setLinen(ctx, door, { status, where, note, by, via }) {
  const st = ctx.store.doors[door.id] ||= { seenUids: null, ics: '', failures: 0, lastOk: null, linen: null };
  st.linen = { status, where: where || '', note: note || '',
    by: by || '', via: via || 'ui', at: new Date().toISOString() };
  ctx.saveStore();
  return st.linen;
}

/* ---------- share / cleaner lookup (single or multi-tenant) ---------- */
function resolveShareToken(tok) {
  if (HOSTED_MODE) return tenantMgr.findTenantByShareToken(tok);
  const share = (singleCtx.config.shares || []).find(s => s.token && s.token === tok) || null;
  return share ? { ctx: singleCtx, share } : null;
}
function resolveCleanerToken(tok) {
  if (HOSTED_MODE) return tenantMgr.findTenantByCleanerToken(tok);
  const cleaner = (singleCtx.config.cleaners || []).find(c => c.token && c.token === tok) || null;
  return cleaner ? { ctx: singleCtx, cleaner } : null;
}
function jobsForShare(ctx, sh) {
  const all = allJobs(ctx).filter(j => j.date >= today(ctx));
  if (!sh.properties || !sh.properties.length) return all;
  return all.filter(j => sh.properties.includes(j.doorId));
}
function shareIcs(ctx, sh) {
  const esc = v => String(v).replace(/([,;\\])/g, '\\$1').replace(/\n/g, '\\n');
  const stamp = new Date().toISOString().replace(/[-:]/g, '').slice(0, 15) + 'Z';
  const tz = ctx.config.timezone || 'America/New_York';
  const L = ['BEGIN:VCALENDAR', 'VERSION:2.0', 'PRODID:-//Turn Board//EN', 'CALSCALE:GREGORIAN',
    'METHOD:PUBLISH', 'X-WR-CALNAME:' + esc(sh.name || 'Cleaning schedule'),
    'X-PUBLISHED-TTL:PT1H', 'REFRESH-INTERVAL;VALUE=DURATION:PT1H'];
  for (const j of jobsForShare(ctx, sh)) {
    const d = j.date.replace(/-/g, '');
    L.push('BEGIN:VEVENT', `UID:${esc(j.id)}@turnboard`, `DTSTAMP:${stamp}`,
      `DTSTART;TZID=${tz}:${d}T${j.from.replace(':', '')}00`,
      `DTEND;TZID=${tz}:${d}T${j.to.replace(':', '')}00`,
      `SUMMARY:${esc((j.kind === 'sameday' ? '⚡ ' : '') + j.door)}`,
      `LOCATION:${esc(j.door)}`,
      `DESCRIPTION:${esc(
        (j.kind === 'sameday' ? `SAME-DAY — next guest arrives ${j.next}` : 'No rush — nobody arriving that day')
        + (j.who ? `\nCleaner: ${j.who}` : ''))}`,
      'END:VEVENT');
  }
  L.push('END:VCALENDAR');
  return L.join('\r\n');
}
/* The cleaner's own calendar feed: their cleanings for the next two months,
   with the address as the location. Door codes and access notes stay on the
   cleaner page only, not in a calendar that syncs to other services. */
function cleanerIcs(ctx, c, pageUrl = '') {
  const esc = v => String(v).replace(/([,;\\])/g, '\\$1').replace(/\n/g, '\\n');
  const stamp = new Date().toISOString().replace(/[-:]/g, '').slice(0, 15) + 'Z';
  const tz = tzOf(ctx);
  const doors = new Map((ctx.config.doors || []).map(d => [d.id, d]));
  const brand = brandingFor(ctx).workspaceName || 'Turn Board';
  const L = ['BEGIN:VCALENDAR', 'VERSION:2.0', 'PRODID:-//Turn Board//EN', 'CALSCALE:GREGORIAN',
    'METHOD:PUBLISH', 'X-WR-CALNAME:' + esc(`${brand} cleanings`),
    'X-PUBLISHED-TTL:PT1H', 'REFRESH-INTERVAL;VALUE=DURATION:PT1H'];
  for (const j of jobsForCleaner(ctx, c.name, 60)) {
    const d = j.date.replace(/-/g, '');
    const addr = doors.get(j.doorId)?.address || '';
    L.push('BEGIN:VEVENT', `UID:${esc(j.id)}@turnboard-c`, `DTSTAMP:${stamp}`,
      `DTSTART;TZID=${tz}:${d}T${j.from.replace(':', '')}00`,
      `DTEND;TZID=${tz}:${d}T${j.to.replace(':', '')}00`,
      `SUMMARY:${esc('Clean ' + j.door + (j.kind === 'sameday' ? ' (same-day)' : ''))}`,
      `LOCATION:${esc(addr || j.door)}`,
      `DESCRIPTION:${esc(
        (j.kind === 'sameday' ? `Same-day: next guest arrives ${j.to}` : 'No guest arriving that day')
        + (j.nextGuests ? `\nSet up for ${j.nextGuests} guest${j.nextGuests === 1 ? '' : 's'}` : '')
        + (pageUrl ? `\nChecklist and details: ${pageUrl}` : ''))}`,
      'END:VEVENT');
  }
  L.push('END:VCALENDAR');
  return L.join('\r\n');
}
function jobsForCleaner(ctx, name, days = 3) {
  const from = today(ctx);
  const until = addDays(from, days);
  return allJobs(ctx).filter(j => sameName(j.who, name) && j.date >= from && j.date <= until);
}

/* ---------- auth & request context ---------- */
function isLocal(req) {
  const a = (req.socket.remoteAddress || '').replace(/^::ffff:/, '');
  return a === '127.0.0.1' || a === '::1' || a === 'localhost';
}
function hostOf(req) {
  return String(req.headers['x-forwarded-host'] || req.headers.host || `localhost:${PORT}`).split(',')[0].trim();
}
/* In production PUBLIC_APP_URL is the canonical origin. Prefer it over
   Host / X-Forwarded-Host so a spoofed or proxy-rewritten header can't change
   Stripe return URLs, cleaner links in alerts, or the Twilio signature URL. */
const PUBLIC_ORIGIN = (() => {
  try {
    const u = new URL(String(process.env.PUBLIC_APP_URL || '').trim());
    return /^https?:$/.test(u.protocol) ? u.origin : '';
  } catch { return ''; }
})();
function originOf(req) {
  if (PUBLIC_ORIGIN) return PUBLIC_ORIGIN;
  const proto = String(req.headers['x-forwarded-proto'] || '').split(',')[0].trim()
    || (req.socket.encrypted ? 'https' : 'http');
  return `${proto}://${hostOf(req)}`;
}
const singleSessionCookie = () => createHmac('sha256', SESSION_SECRET).update('owner').digest('hex');
function singleSignedIn(req) {
  const want = singleSessionCookie();
  const m = /(?:^|;\s*)tb_owner=([a-f0-9]{64})/.exec(req.headers.cookie || '');
  const got = m && m[1];
  return !!got && got.length === want.length && timingSafeEqual(Buffer.from(got), Buffer.from(want));
}
function mayAdminSingle(req) {
  if (OPEN_SETUP) return true;
  if (ADMIN_PW) return singleSignedIn(req);
  return isLocal(req);
}

function verifyHostedToken(rawTok) {
  const parsed = verifySessionTokenDetailed(rawTok, SESSION_SECRET);
  if (!parsed) return null;
  if (tenantMgr.getTokenVersion(parsed.userId) !== parsed.tokenVersion) return null;
  return tenantMgr.getUserById(parsed.userId);
}
function getHostedSession(req) {
  const auth = String(req.headers.authorization || '');
  if (auth.startsWith('Bearer ')) {
    const user = verifyHostedToken(auth.slice(7).trim());
    if (user) return { user, via: 'bearer' };
  }
  const m = /(?:^|;\s*)tb_session=([^;]+)/.exec(req.headers.cookie || '');
  if (m && m[1]) {
    const user = verifyHostedToken(m[1].trim());
    if (user) return { user, via: 'cookie' };
  }
  return null;
}
function isCsrfSafe(req, via) {
  if (via === 'bearer' || req.method === 'GET' || req.method === 'HEAD' || req.method === 'OPTIONS') return true;
  const origin = req.headers.origin;
  if (!origin) return true;
  try { return new URL(origin).host === hostOf(req); } catch { return false; }
}
function setHostedCookie(req, res, token) {
  const isHttps = originOf(req).startsWith('https');
  const attrs = isHttps
    ? 'HttpOnly; Secure; SameSite=None; Partitioned; Path=/'
    : 'HttpOnly; SameSite=Lax; Path=/';
  res.setHeader('Set-Cookie', `tb_session=${token}; ${attrs}; Max-Age=${60 * 60 * 24 * 30}`);
}
function clearAuthCookies(req, res) {
  const isHttps = originOf(req).startsWith('https');
  const hostedAttrs = isHttps ? 'HttpOnly; Secure; SameSite=None; Partitioned; Path=/' : 'HttpOnly; SameSite=Lax; Path=/';
  res.setHeader('Set-Cookie', [
    `tb_owner=; HttpOnly; SameSite=Lax; Path=/; Max-Age=0`,
    `tb_session=; ${hostedAttrs}; Max-Age=0`,
  ]);
}

function getAdminContext(req) {
  if (HOSTED_MODE) {
    const sess = getHostedSession(req);
    if (!sess) return { ok: false, status: 401, error: 'Sign in first.' };
    if (!isCsrfSafe(req, sess.via)) return { ok: false, status: 403, error: 'Cross-site request blocked.' };
    const workspaceId = tenantMgr.getActiveWorkspaceId(sess.user.id);
    const role = tenantMgr.getRoleInWorkspace(sess.user.id, workspaceId) || 'owner';
    const workspaceOwner = tenantMgr.getUserById(workspaceId) || sess.user;
    const t = tenantMgr.getTenant(workspaceId);
    return { ok: true, ctx: { ...t, user: sess.user, workspaceOwner, workspaceId, role } };
  }
  if (!mayAdminSingle(req)) return { ok: false, status: 401, error: 'Sign in first.' };
  return { ok: true, ctx: { ...singleCtx, role: 'owner', workspaceOwner: null } };
}

function canWriteWorkspace(ctx) {
  return !HOSTED_MODE || ctx.role === 'owner' || ctx.role === 'cohost';
}
function isWorkspaceOwner(ctx) {
  return !HOSTED_MODE || ctx.role === 'owner';
}

const newSecret = () => randomBytes(18).toString('base64url');
const slug = (s) => String(s).toLowerCase().replace(/[^a-z0-9]+/g, '-').replace(/^-|-$/g, '').slice(0, 40) || 'property';
function freeId(ctx, base) {
  let id = base, i = 2;
  while ((ctx.config.doors || []).some(d => d.id === id)) id = base + '-' + (i++);
  return id;
}

/* The name a calendar export gives itself (X-WR-CALNAME), when it's a real
   name and not the site's generic label. Used to name a property the host
   added by pasting only its link. */
function calendarName(text) {
  const m = /^X-WR-CALNAME(?:;[^:\r\n]*)?:(.*)$/mi.exec(String(text || ''));
  if (!m) return '';
  const n = m[1].replace(/\\([,;\\])/g, '$1').replace(/\\n/gi, ' ').replace(/\s+/g, ' ').trim().slice(0, 60);
  if (!n || /^(calendar|ical|reservations?|bookings?|airbnb|vrbo|homeaway|booking\.com)( calendar| ical)?$/i.test(n) || /:\/\//.test(n)) return '';
  return n;
}
/* A name for a property added from its link alone: the calendar's own name,
   or the site's ("Airbnb rental"), numbered if that's taken. The host can
   rename it any time. */
function nameFromLink(ctx, url, calName) {
  const site = sourceOf(url);
  const base = calName || (site === 'Calendar' ? 'My rental' : `${site} rental`);
  const taken = new Set((ctx.config.doors || []).map(d => String(d.name || '').toLowerCase()));
  if (!taken.has(base.toLowerCase())) return base;
  for (let i = 2; ; i++) if (!taken.has(`${base} ${i}`.toLowerCase())) return `${base} ${i}`;
}

async function inspectCalendar(urlStr, fetchImpl = fetch, ctx = null) {
  try {
    const r = await safeFetchIcal(urlStr, {
      fetchImpl,
      headers: { 'User-Agent': 'turn-board/0.1' },
      timeoutMs: 15000,
    });
    if (!r.ok) return { ok: false, error: `the calendar site answered with an error (${r.status})` };
    const text = await r.text();
    if (text.indexOf('BEGIN:VCALENDAR') === -1)
      return { ok: false, error: "that link didn't give back a calendar — check you copied the export link, not the page you were on" };
    const events = parseFeed(text);
    const guests = events.filter(e => !e.isBlock);
    const future = guests.filter(e => e.checkout >= today(ctx));
    const derived = deriveJobs({
      id: 'preview', name: 'Preview', checkoutTime: '11:00', checkinTime: '15:00', cleanMinutes: 120,
    }, events).filter(j => j.date >= today(ctx)).sort((a, b) => a.date.localeCompare(b.date));
    return {
      ok: true,
      calName: calendarName(text),
      events: events.length,
      guests: guests.length,
      upcoming: future.length,
      blocks: events.length - guests.length,
      sameDayCount: derived.filter(j => j.kind === 'sameday').length,
      nextCheckout: future.sort((a, b) => a.checkout.localeCompare(b.checkout))[0]?.checkout || null,
      preview: derived.slice(0, 3).map(j => ({
        date: j.date,
        kind: j.kind,
        slack: j.slackDays,
        next: j.nextArrival || null,
      })),
    };
  } catch (e) {
    if (e?.blocked || e?.statusCode === 400) {
      return { ok: false, blocked: Boolean(e.blocked), error: String(e.message || e) };
    }
    return { ok: false, error: 'could not reach that link: ' + String(e?.message || e) };
  }
}

function logHook(ctx, entry) {
  ctx.store.hookLog = [{ at: new Date().toISOString(), ...entry }, ...(ctx.store.hookLog || [])].slice(0, 50);
  ctx.saveStore();
}

/* ---------- HTTP server ---------- */
const PUBLIC_STATIC_FILES = new Set([
  'index.html',
  'shared.html',
  'cleaner.html',
  'turnover-core.js',
  'demo-data.js',
  'favicon.ico',
  'sw.js',
  'manifest.json',
  'icon-192.svg',
  'icon-512.svg',
  'icon-192.png',
  'icon-512.png',
  'icon-v2.svg',
  'icon-v2-192.png',
  'icon-v2-512.png',
  'favicon-v2-32.png',
  'apple-touch-icon-v2.png',
  'og-image.png',
  'app-tour.mp4',
  'app-tour-poster.jpg',
]);
// Public site pages (Home lives at /); each one serves the app shell, which picks the page.
const SITE_PAGE_PATHS = new Set(['/how-it-works', '/pricing', '/faq']);
const BUILD_STAMP = Date.now().toString(36);
const IMMUTABLE_EXTS = new Set(['.png', '.svg', '.ico']);
const AUTH_RATE_WINDOW_MS = 15 * 60 * 1000;
const AUTH_RATE_MAX = +(process.env.AUTH_RATE_LIMIT || 40);

const API_RATE_WINDOW_MS = 60 * 1000;
const API_RATE_MAX = +(process.env.API_RATE_LIMIT || 120);
const apiHits = new Map();
function checkApiRateLimit(req) {
  const ip = String(req.headers['x-forwarded-for'] || req.socket.remoteAddress).split(',')[0].trim();
  const now = Date.now();
  const list = (apiHits.get(ip) || []).filter(ts => now - ts < API_RATE_WINDOW_MS);
  if (list.length >= API_RATE_MAX) return false;
  list.push(now);
  apiHits.set(ip, list);
  if (apiHits.size > 5000) {
    for (const [k, v] of apiHits) {
      if (!v.length || now - v[v.length - 1] >= API_RATE_WINDOW_MS) apiHits.delete(k);
    }
  }
  return true;
}
const authHits = new Map();
function checkAuthRateLimit(req) {
  const ip = String(req.headers['x-forwarded-for'] || req.socket.remoteAddress || 'unknown').split(',')[0].trim();
  const now = Date.now();
  const list = (authHits.get(ip) || []).filter(ts => now - ts < AUTH_RATE_WINDOW_MS);
  if (list.length >= AUTH_RATE_MAX) {
    authHits.set(ip, list);
    return false;
  }
  list.push(now);
  authHits.set(ip, list);
  if (authHits.size > 5000) {
    for (const [k, v] of authHits) {
      if (!v.length || now - v[v.length - 1] >= AUTH_RATE_WINDOW_MS) authHits.delete(k);
    }
  }
  return true;
}

const FIREBASE_AUTH_ORIGIN = (() => {
  const domain = getPublicFirebaseConfig()?.authDomain;
  return domain ? `https://${domain}` : '';
})();

const server = createServer(async (req, res) => {
  const nonce = randomBytes(16).toString('base64');
  res.setHeader('X-Content-Type-Options', 'nosniff');
  res.setHeader('Referrer-Policy', 'strict-origin-when-cross-origin');
  res.setHeader('X-Frame-Options', 'SAMEORIGIN');
  res.setHeader('Content-Security-Policy', buildCsp(nonce, FIREBASE_AUTH_ORIGIN, CSP_ANALYTICS_OPTS));
  if (PUBLIC_ORIGIN && PUBLIC_ORIGIN.startsWith('https:')) {
    res.setHeader('Strict-Transport-Security', 'max-age=63072000; includeSubDomains');
  }
  const url = new URL(req.url, 'http://x');
  if (url.pathname.startsWith('/api/') && !checkApiRateLimit(req)) {
    return json(res, 429, { error: 'Too many requests. Please slow down.' });
  }
  if (req.method === 'OPTIONS') return json(res, 204, {});
  if (url.pathname === '/healthz' && req.method === 'GET') {
    return json(res, 200, { ok: true, mode: HOSTED_MODE ? 'hosted' : 'single-tenant' });
  }
  /* ---- Email capture / subscribe endpoint ---- */
  if (url.pathname === '/api/subscribe' && req.method === 'POST') {
    try {
      const b = await readBody(req);
      const email = b?.email;
      if (email && /^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(email)) {
        log(`subscribe: ${email}`);
        const subsFile = join(DATA_DIR, 'subscribers.json');
        let subs = [];
        try { subs = JSON.parse(readFileSync(subsFile, 'utf8')); } catch {}
        if (!subs.find(s => s.email === email)) {
          subs.push({ email, ts: new Date().toISOString() });
          writeFileSync(subsFile, JSON.stringify(subs, null, 2));
        }
      }
    } catch {}
    return json(res, 200, { ok: true });
  }

  /* A page view, sent by the page itself once it has loaded. Pages report this
     rather than the server counting HTML it sends, because the app's offline
     cache serves repeat visits without asking the server for the page. */
  if (url.pathname === '/api/hit' && req.method === 'POST') {
    let body = '';
    req.on('data', c => { if (body.length < 1024) body += c; });
    req.on('end', () => {
      if (HOSTED_MODE && !isAdminOrInternalRequest(req)) {
        try {
          const b = JSON.parse(body || '{}');
          const p = String(b.p || '').replace(/\/+$/, '') || '/';
          const page = b.p === 'cleaner' ? 'cleaner page' : b.p === 'owner' ? 'owner page'
            : p.startsWith('/invite/') ? 'invite link'
            : (p === '/' || SITE_PAGE_PATHS.has(p) || ['/login', '/signup', '/reset', '/verify'].includes(p)) ? p : 'other';
          analytics.recordVisit(req, page, typeof b.r === 'string' ? b.r.slice(0, 300) : '', typeof b.u === 'string' ? b.u.slice(0, 60) : '');
        } catch { /* ignore a bad body */ }
      }
      res.writeHead(204); res.end();
    });
    return;
  }
  /* Anonymous public funnel event beacon (whitelisted names only, no PII, skips bots & admins). */
  if (url.pathname === '/api/event' && req.method === 'POST') {
    let body = '';
    req.on('data', c => { if (body.length < 512) body += c; });
    req.on('end', () => {
      if (HOSTED_MODE && !isAdminOrInternalRequest(req)) {
        try {
          const b = JSON.parse(body || '{}');
          const name = String(b.e || '').trim();
          if (PUBLIC_ANALYTICS_EVENTS.has(name)) analytics.recordEvent(req, name);
        } catch { /* ignore a bad body */ }
      }
      res.writeHead(204); res.end();
    });
    return;
  }
  if (url.pathname === '/api/client-error' && req.method === 'POST') {
    let body = '';
    req.on('data', c => { if (body.length < 2048) body += c; });
    req.on('end', () => {
      try { const e = JSON.parse(body); console.error('[client]', e.msg, e.src ? `${e.src}:${e.line}` : ''); } catch {}
      json(res, 204, {});
    });
    return;
  }
  try {
    /* ---- Auth routes ---- */
    if (url.pathname === '/api/firebase-config' && req.method === 'GET') {
      const cfg = HOSTED_MODE ? getPublicFirebaseConfig() : null;
      return json(res, 200, { enabled: Boolean(cfg), config: cfg });
    }
    if (req.method === 'POST' && ['/api/signup', '/api/login', '/api/auth/google', '/api/password/forgot', '/api/password/reset'].includes(url.pathname)) {
      if (!checkAuthRateLimit(req)) {
        return json(res, 429, { error: 'Too many authentication attempts. Please wait a few minutes and try again.' });
      }
    }
    if (url.pathname === '/api/auth/google' && req.method === 'POST') {
      if (!HOSTED_MODE) return json(res, 404, { error: 'Google sign-in is only available in hosted multi-tenant mode.' });
      const b = await readBody(req);
      if (!b.idToken) return json(res, 400, { error: 'Missing Google sign-in token.' });
      let decoded;
      try {
        decoded = await verifyFirebaseIdToken(b.idToken);
      } catch (err) {
        await new Promise(r => setTimeout(r, 200));
        return json(res, 401, { error: String(err.message || 'Invalid or expired Google sign-in token.') });
      }
      const resUser = tenantMgr.findOrCreateGoogleUser({
        firebaseUid: decoded.uid,
        email: decoded.email,
        name: decoded.name || '',
        emailVerified: Boolean(decoded.email_verified),
      });
      if (!resUser.ok) return json(res, resUser.status, { error: resUser.error });
      if (b.inviteToken) {
        tenantMgr.acceptInvite({ rawToken: b.inviteToken, userId: resUser.user.id });
      }
      syncUserBestEffort(resUser.user);
      if (resUser.created) {
        analytics.recordActivity({ type: 'signup', userId: resUser.user.id, email: resUser.user.email, detail: 'Google' });
      }
      const token = signSessionToken(resUser.user.id, SESSION_SECRET, 60 * 60 * 24 * 30, resUser.tokenVersion || 0);
      setHostedCookie(req, res, token);
      log(`google sign-in: ${resUser.user.id} (${resUser.user.email})`);
      return json(res, 200, { ok: true, user: resUser.user, token });
    }
    if (url.pathname === '/api/signup' && req.method === 'POST') {
      if (!HOSTED_MODE) return json(res, 404, { error: 'Signups are only available in hosted multi-tenant mode.' });
      const b = await readBody(req);
      const created = await tenantMgr.createUser({ email: b.email, password: b.password, name: b.name });
      if (!created.ok) return json(res, created.status, { error: created.error });
      if (b.inviteToken) {
        tenantMgr.acceptInvite({ rawToken: b.inviteToken, userId: created.user.id });
      }
      syncUserBestEffort(created.user);
      analytics.recordActivity({ type: 'signup', userId: created.user.id, email: created.user.email });
      const token = signSessionToken(created.user.id, SESSION_SECRET, 60 * 60 * 24 * 30, created.tokenVersion || 0);
      setHostedCookie(req, res, token);
      log(`new account: ${created.user.id} (${created.user.email})`);
      return json(res, 201, { ok: true, user: created.user, token });
    }

    if (url.pathname === '/api/login' && req.method === 'POST') {
      const b = await readBody(req);
      if (HOSTED_MODE) {
        const user = await tenantMgr.verifyUser({ email: b.email, password: b.password });
        if (!user) {
          await new Promise(r => setTimeout(r, 200));
          return json(res, 401, { error: 'Invalid email or password.' });
        }
        if (b.inviteToken) {
          tenantMgr.acceptInvite({ rawToken: b.inviteToken, userId: user.id });
        }
        const token = signSessionToken(user.id, SESSION_SECRET, 60 * 60 * 24 * 30, tenantMgr.getTokenVersion(user.id));
        setHostedCookie(req, res, token);
        return json(res, 200, { ok: true, user, token });
      }
      if (!ADMIN_PW) return json(res, 400, { error: 'No password is set on this server.' });
      const a = Buffer.from(String(b.password || '').padEnd(72).slice(0, 72));
      const c = Buffer.from(ADMIN_PW.padEnd(72).slice(0, 72));
      if (!timingSafeEqual(a, c) || String(b.password || '').length !== ADMIN_PW.length) {
        await new Promise(r => setTimeout(r, 400));
        return json(res, 401, { error: 'That password is not right.' });
      }
      const secure = originOf(req).startsWith('https') ? ' Secure;' : '';
      res.setHeader('Set-Cookie',
        `tb_owner=${singleSessionCookie()}; HttpOnly; SameSite=Lax; Path=/;${secure} Max-Age=${60 * 60 * 24 * 30}`);
      return json(res, 200, { ok: true });
    }

    /* ---- Password Reset (non-enumerating, hashed single-use token, 30m TTL) ---- */
    if (url.pathname === '/api/password/forgot' && req.method === 'POST') {
      if (!HOSTED_MODE) return json(res, 404, { error: 'Password reset is only available in hosted mode.' });
      const b = await readBody(req);
      const email = String(b.email || '').trim().toLowerCase();
      if (!isValidEmail(email)) return json(res, 400, { error: 'Enter a valid email address.' });
      const created = tenantMgr.createPasswordReset(email);
      if (created) {
        const base = String(process.env.PUBLIC_APP_URL || originOf(req)).replace(/\/+$/, '');
        const resetUrl = `${base}/reset?token=${encodeURIComponent(created.token)}`;
        const mail = formatPasswordResetEmail({ name: created.user.name, resetUrl });
        const sent = await sendEmail({ to: created.user.email, ...mail });
        log(`password reset requested for ${created.user.id} (${sent.status})`);
      }
      // Never disclose whether the email exists and never return the token in the HTTP response.
      return json(res, 200, {
        ok: true,
        message: 'If an account matches that email, a password reset link has been sent. Check your inbox (valid for 30 minutes).',
      });
    }

    if (url.pathname === '/api/password/reset' && req.method === 'POST') {
      if (!HOSTED_MODE) return json(res, 404, { error: 'Password reset is only available in hosted mode.' });
      const b = await readBody(req);
      const result = await tenantMgr.consumePasswordReset({ token: b.token, newPassword: b.password });
      if (!result.ok) {
        await new Promise(r => setTimeout(r, 200));
        return json(res, result.status, { error: result.error });
      }
      const token = signSessionToken(result.user.id, SESSION_SECRET, 60 * 60 * 24 * 30, result.tokenVersion);
      setHostedCookie(req, res, token);
      log(`password reset completed for ${result.user.id}`);
      return json(res, 200, { ok: true, user: result.user, token });
    }

    /* ---- Public Custom Domain Branding & Invite Inspection ---- */
    if (url.pathname === '/api/domain-brand' && req.method === 'GET') {
      if (!HOSTED_MODE) return json(res, 200, { matched: false });
      const found = tenantMgr.findTenantByCustomDomain(hostOf(req));
      if (!found) return json(res, 200, { matched: false });
      return json(res, 200, {
        matched: true,
        branding: { workspaceName: found.branding.workspaceName, accentColor: found.branding.accentColor },
      });
    }

    if (url.pathname.startsWith('/api/invite/') && req.method === 'GET') {
      if (!HOSTED_MODE) return json(res, 404, { error: 'Team invites are only available in hosted mode.' });
      const tok = url.pathname.slice('/api/invite/'.length).replace(/\/$/, '');
      const info = tenantMgr.inspectInvite(tok);
      if (!info) return json(res, 404, { error: 'This invite link is invalid or has expired.' });
      return json(res, 200, { ok: true, invite: info });
    }

    if (url.pathname === '/api/logout' && req.method === 'POST') {
      /* Clearing the cookie isn't enough: a copied cookie or a bearer token would still
         work. Signing out ends the account's sessions (only for a same-site request,
         so another site can't sign someone out). */
      if (HOSTED_MODE) {
        const sess = getHostedSession(req);
        if (sess && isCsrfSafe(req, sess.via)) tenantMgr.revokeSessions(sess.user.id);
      }
      clearAuthCookies(req, res);
      return json(res, 200, { ok: true });
    }

    if (url.pathname === '/api/me' && req.method === 'GET') {
      const auth = getAdminContext(req);
      if (!auth.ok) return json(res, auth.status, { error: auth.error, hostedMode: HOSTED_MODE });
      if (HOSTED_MODE) analytics.touchUser(auth.ctx.user.id);
      return json(res, 200, { ok: true, hostedMode: HOSTED_MODE, user: auth.ctx.user,
        ...(isPlatformAdmin(auth.ctx.user) ? { platformAdmin: true } : {}),
        ...(HOSTED_MODE ? {
          billing: billingStatus(),
          workspaceId: auth.ctx.workspaceId,
          role: auth.ctx.role,
          workspaces: tenantMgr.listWorkspacesForUser(auth.ctx.user.id),
        } : {}) });
    }

    /* ---- Site owner's admin page: users, visits, funnel, and cleanup ---- */
    if (url.pathname.startsWith('/api/platform/')) {
      const sess = HOSTED_MODE ? getHostedSession(req) : null;
      const adminUser = sess ? tenantMgr.getUserById(sess.user.id) : null;
      // Anyone else gets a plain "not found", so these routes don't reveal they exist.
      if (!sess || !isPlatformAdmin(adminUser)) return json(res, 404, { error: 'Not found' });
      res.setHeader('Cache-Control', 'no-store');

      if (url.pathname === '/api/platform/stats' && req.method === 'GET') {
        const nowMs = Date.now();
        const users = tenantMgr.listAllUsers().map(u => {
          let homes = 0, homeVisits = 0, properties = 0, feeds = 0, bookings = 0, cleaners = 0, shares = 0;
          try {
            const t = tenantMgr.getTenant(u.id);
            const doors = t.config.doors || [];
            properties = doors.length;
            cleaners = (t.config.cleaners || []).length;
            shares = (t.config.shares || []).length;
            for (const d of doors) {
              if (d.homeDates) {
                homes++;
                homeVisits += d.homeDates.filter(date => date >= today(t)).length;
                continue;
              }
              if (d.ical) feeds++;
              if (Array.isArray(d.icalExtra)) feeds += d.icalExtra.filter(Boolean).length;
              const st = t.store?.doors?.[d.id];
              if (st?.ics) {
                try { bookings += parseFeed(st.ics).length; } catch {}
              }
            }
          } catch { /* missing workspace */ }
          const emailLower = String(u.email || '').toLowerCase();
          const isAdmin = PLATFORM_ADMIN_EMAILS.has(emailLower);
          const isTest = isTestEmail(emailLower);
          const internal = isInternalAccount(emailLower);
          return {
            id: u.id, email: u.email, name: u.name, plan: u.plan, emailVerified: u.emailVerified,
            googleLinked: u.googleLinked, createdAt: u.createdAt, lastSeenAt: analytics.lastSeen(u.id),
            homes, homeVisits, properties, feeds, bookings, cleaners, shares,
            internal, isTest, isAdmin,
            markedInternal: analytics.isInternalEmail(emailLower),
          };
        }).sort((a, b) => String(b.createdAt || '').localeCompare(String(a.createdAt || '')));

        const calcTotals = (list) => {
          const since = (days) => list.filter(u => nowMs - (Date.parse(u.createdAt || '') || 0) <= days * 864e5).length;
          const active = (days) => list.filter(u => u.lastSeenAt && nowMs - Date.parse(u.lastSeenAt) <= days * 864e5).length;
          const pro = list.filter(u => u.plan === 'pro').length;
          const activated = list.filter(u => u.properties > 0).length;
          const properties = list.reduce((n, u) => n + u.properties, 0);
          return {
            users: list.length,
            pro,
            proPct: list.length ? Math.round((pro / list.length) * 100) : 0,
            activated,
            activationPct: list.length ? Math.round((activated / list.length) * 100) : 0,
            avgProps: activated ? Number((properties / activated).toFixed(1)) : 0,
            signups7: since(7),
            signups30: since(30),
            activeToday: active(1),
            active7: active(7),
            active30: active(30),
            properties,
            feeds: list.reduce((n, u) => n + u.feeds, 0),
            bookings: list.reduce((n, u) => n + u.bookings, 0),
            cleaners: list.reduce((n, u) => n + u.cleaners, 0),
            shares: list.reduce((n, u) => n + u.shares, 0),
          };
        };

        const realUsers = users.filter(u => !u.internal);
        const visits = analytics.summary(30);
        visits.recentActivity = (visits.recentActivity || []).map(a => ({
          ...a,
          internal: a.email ? isInternalAccount(a.email) : false,
        }));

        return json(res, 200, {
          ok: true,
          totals: calcTotals(users),
          realTotals: calcTotals(realUsers),
          hiddenCount: users.length - realUsers.length,
          integrations: {
            clarity: Boolean(CLARITY_PROJECT_ID),
            posthog: Boolean(POSTHOG_KEY),
          },
          visits,
          users,
        });
      }

      if (url.pathname === '/api/platform/users/internal' && req.method === 'POST') {
        const b = await readBody(req);
        const email = String(b.email || '').trim().toLowerCase();
        if (!email || !email.includes('@')) return json(res, 400, { error: 'Enter a valid email.' });
        analytics.setInternalEmail(email, Boolean(b.internal));
        return json(res, 200, { ok: true, email, internal: isInternalAccount(email) });
      }

      if (url.pathname === '/api/platform/users/delete' && req.method === 'POST') {
        const b = await readBody(req);
        const targetId = String(b.userId || '').trim();
        const target = tenantMgr.getUserById(targetId);
        if (!target) return json(res, 404, { error: 'Account not found.' });
        if (target.id === adminUser.id || PLATFORM_ADMIN_EMAILS.has(String(target.email || '').toLowerCase())) {
          return json(res, 400, { error: 'Cannot delete a site admin account from this page.' });
        }
        const r = await tenantMgr.deleteAccount(target.id, { bypassAuth: true });
        if (!r.ok) return json(res, r.status, { error: r.error });
        analytics.forgetUser(target.id);
        if (isSqlConfigured()) {
          deleteWorkspaceDataInSql(r.workspaceId, r.ownerUid)
            .catch(e => log('sql admin delete cleanup warning:', e.message));
        }
        log(`admin deleted account: ${r.workspaceId} (${r.email})`);
        return json(res, 200, { ok: true, deletedId: target.id });
      }

      return json(res, 404, { error: 'Not found' });
    }

    /* ---- Account Management Routes (HOSTED_MODE) ---- */
    if (url.pathname === '/api/account/verify/confirm' && req.method === 'POST') {
      if (!HOSTED_MODE) return json(res, 404, { error: 'Email verification is only available in hosted mode.' });
      const b = await readBody(req);
      const r = tenantMgr.consumeEmailVerification(b.token);
      if (!r.ok) return json(res, r.status, { error: r.error });
      syncUserBestEffort(r.user);
      analytics.recordActivity({ type: 'email_verified', userId: r.user.id, email: r.user.email });
      log(`email verified for ${r.user.id}`);
      return json(res, 200, { ok: true, user: r.user });
    }

    if (url.pathname.startsWith('/api/account/')) {
      if (!HOSTED_MODE) return json(res, 404, { error: 'Account management is only available in hosted mode.' });
      const auth = getAdminContext(req);
      if (!auth.ok) return json(res, auth.status, { error: auth.error, needLogin: true });
      const { ctx } = auth;
      const part = url.pathname.slice('/api/account/'.length).replace(/\/$/, '');

      if (part === 'profile' && req.method === 'POST') {
        const b = await readBody(req);
        const r = tenantMgr.updateProfile(ctx.user.id, { name: b.name });
        if (!r.ok) return json(res, r.status, { error: r.error });
        syncUserBestEffort(r.user);
        return json(res, 200, { ok: true, user: r.user });
      }
      if (part === 'password' && req.method === 'POST') {
        const b = await readBody(req);
        const r = await tenantMgr.changePassword(ctx.user.id, {
          currentPassword: b.currentPassword,
          newPassword: b.newPassword,
        });
        if (!r.ok) return json(res, r.status, { error: r.error });
        const token = signSessionToken(r.user.id, SESSION_SECRET, 60 * 60 * 24 * 30, r.tokenVersion);
        setHostedCookie(req, res, token);
        return json(res, 200, { ok: true, user: r.user, token });
      }
      if (part === 'verify/send' && req.method === 'POST') {
        if (ctx.user.emailVerified) {
          return json(res, 200, { ok: true, alreadyVerified: true, message: 'Your email address is already verified.' });
        }
        const created = tenantMgr.createEmailVerification(ctx.user.id);
        if (!created.ok) return json(res, created.status, { error: created.error });
        const base = String(process.env.PUBLIC_APP_URL || originOf(req)).replace(/\/+$/, '');
        const verifyUrl = `${base}/verify?token=${encodeURIComponent(created.token)}`;
        const mail = formatEmailVerificationEmail({ name: created.user.name, verifyUrl });
        const sent = await sendEmail({ to: created.user.email, ...mail });
        log(`email verification sent for ${created.user.id} (${sent.status})`);
        return json(res, 200, {
          ok: true,
          status: sent.status,
          message: 'Verification email sent. Check your inbox (valid for 24 hours).',
        });
      }
      if (part === 'backups' && req.method === 'GET') {
        if (!isWorkspaceOwner(ctx)) {
          return json(res, 403, { error: 'Only the workspace owner can view workspace backups.' });
        }
        let backups = null;
        if (isSqlConfigured()) {
          try {
            const sqlRows = await listBackupsInSql(ctx.workspaceId, 15);
            if (Array.isArray(sqlRows) && sqlRows.length) {
              backups = sqlRows.map(r => ({
                id: String(r.id),
                trigger: r.trigger,
                createdAt: r.createdAt instanceof Date ? r.createdAt.toISOString() : String(r.createdAt || ''),
              }));
            }
          } catch (e) {
            log('sql backup list fallback:', e.message);
          }
        }
        if (!backups) backups = tenantMgr.listLocalBackups(ctx.workspaceId, 15);
        return json(res, 200, { ok: true, backups });
      }
      if (part === 'backup' && req.method === 'POST') {
        if (!isWorkspaceOwner(ctx)) {
          return json(res, 403, { error: 'Only the workspace owner can create workspace backups.' });
        }
        const snapshot = buildWorkspaceSnapshot(ctx, { includePhotos: false });
        const localRec = tenantMgr.createLocalBackup(ctx.workspaceId, 'manual', snapshot);
        if (isSqlConfigured()) {
          createBackupInSql({ workspaceId: ctx.workspaceId, trigger: 'manual', snapshotJson: snapshot })
            .catch(e => log('sql backup write warning:', e.message));
        }
        return json(res, 200, { ok: true, backup: localRec });
      }
      if (part === 'export' && req.method === 'GET') {
        if (!isWorkspaceOwner(ctx)) {
          return json(res, 403, { error: 'Only the workspace owner can export workspace data.' });
        }
        const snapshot = buildWorkspaceSnapshot(ctx);
        res.writeHead(200, {
          'Content-Type': 'application/json; charset=utf-8',
          'Content-Disposition': 'attachment; filename="turn-board-workspace.json"',
          'Cache-Control': 'no-store',
        });
        return res.end(JSON.stringify(snapshot, null, 2));
      }
      if (part === 'delete' && req.method === 'POST') {
        const b = await readBody(req);
        const r = await tenantMgr.deleteAccount(ctx.user.id, {
          password: b.password,
          confirmText: b.confirmText,
        });
        if (!r.ok) return json(res, r.status, { error: r.error });
        analytics.forgetUser(ctx.user.id);
        if (isSqlConfigured()) {
          deleteWorkspaceDataInSql(r.workspaceId, r.ownerUid)
            .catch(e => log('sql delete cleanup warning:', e.message));
        }
        clearAuthCookies(req, res);
        log(`account deleted: ${r.workspaceId}`);
        return json(res, 200, { ok: true });
      }
      return json(res, 404, { error: 'not found' });
    }

    /* ---- Stripe Webhook (signed with STRIPE_WEBHOOK_SECRET, no user cookie) ---- */
    if (url.pathname === '/webhooks/stripe' && req.method === 'POST') {
      if (!HOSTED_MODE) return json(res, 404, { error: 'Billing webhooks are only enabled in hosted mode.' });
      const raw = await readRaw(req);
      const check = verifyStripeWebhookSignature(raw, req.headers['stripe-signature'], process.env.STRIPE_WEBHOOK_SECRET || '');
      if (!check.ok) return json(res, 400, { error: check.error });
      let event;
      try { event = JSON.parse(raw || '{}'); } catch { return json(res, 400, { error: 'Invalid JSON payload.' }); }
      const type = String(event.type || '');
      const obj = event.data?.object || {};

      if (type === 'checkout.session.completed') {
        const userId = obj.client_reference_id || obj.metadata?.userId || null;
        const paid = obj.payment_status === 'paid' || obj.payment_status === 'no_payment_required';
        if (userId && paid) {
          const updated = tenantMgr.upgradeUserToPro(userId, {
            source: 'stripe',
            stripeCustomerId: obj.customer || null,
            stripeSubscriptionId: obj.subscription || null,
            subscriptionStatus: 'active',
            eventCreated: event.created || null,
          });
          if (updated) {
            syncUserBestEffort(updated);
            analytics.recordActivity({ type: 'upgraded_pro', userId: updated.id, email: updated.email, detail: 'Stripe' });
            log(`billing: ${updated.id} upgraded to Pro via Stripe checkout`);
          }
        }
      } else if (type === 'customer.subscription.created' || type === 'customer.subscription.updated' || type === 'customer.subscription.deleted') {
        const status = type === 'customer.subscription.deleted' ? 'canceled' : String(obj.status || 'canceled');
        const updated = tenantMgr.syncStripeSubscription({
          userId: obj.metadata?.userId || null,
          stripeCustomerId: obj.customer || null,
          stripeSubscriptionId: obj.id || null,
          subscriptionStatus: status,
          active: isActiveSubscriptionStatus(status),
          eventCreated: event.created || null,
        });
        if (updated?.ignored) log(`billing: ignored ${type} for ${updated.id} (${updated.ignored})`);
        else if (updated) { syncUserBestEffort(updated); log(`billing: ${updated.id} subscription ${status} -> plan=${updated.plan}`); }
      } else if (type === 'invoice.payment_failed') {
        /* Not a downgrade: Stripe keeps retrying, and the subscription
           events above end access only once it is canceled or unpaid. */
        log(`billing: invoice payment failed for customer ${obj.customer || '?'}; Stripe will retry`);
      }
      return json(res, 200, { received: true });
    }

    /* ---- Twilio Inbound SMS Webhook (handles STOP/START opt-out compliance) ---- */
    if (url.pathname === '/webhooks/twilio/sms' && req.method === 'POST') {
      const raw = await readRaw(req);
      const ct = String(req.headers['content-type'] || '').toLowerCase();
      let params;
      if (ct.includes('application/json')) {
        let obj = {};
        try { obj = JSON.parse(raw || '{}'); } catch { return json(res, 400, { error: 'Invalid JSON payload.' }); }
        params = new URLSearchParams();
        for (const [k, v] of Object.entries(obj)) params.set(k, String(v ?? ''));
      } else {
        params = new URLSearchParams(raw);
      }

      const authToken = (process.env.TWILIO_AUTH_TOKEN || '').trim();
      // Hosted, an unsigned webhook would let anyone opt any number in or out.
      if (!authToken && HOSTED_MODE) {
        return json(res, 503, { error: 'SMS webhook is not configured (TWILIO_AUTH_TOKEN missing).' });
      }
      if (authToken) {
        const requestUrl = `${originOf(req)}${req.url}`;
        const sigCheck = verifyTwilioWebhookSignature({
          requestUrl,
          params,
          signature: req.headers['x-twilio-signature'],
          authToken,
        });
        if (!sigCheck.ok) {
          return json(res, 403, { error: sigCheck.error });
        }
      }

      const fromPhone = normalizePhone(params.get('From') || params.get('from') || '');
      if (!fromPhone) {
        return json(res, 400, { error: 'Missing or invalid From phone number.' });
      }
      const msgBody = String(params.get('Body') || params.get('body') || '').trim();
      const optOutType = String(params.get('OptOutType') || params.get('optOutType') || '').trim().toUpperCase();

      const updateMatchingCleaners = (optedOut) => {
        const applyCtx = (ctx) => {
          let dirty = false;
          for (const c of (ctx.config.cleaners || [])) {
            if (normalizePhone(c.phone) === fromPhone) {
              c.smsOptOut = optedOut;
              if (optedOut) c.smsOptOutAt = new Date().toISOString();
              else delete c.smsOptOutAt;
              dirty = true;
            }
          }
          if (dirty) ctx.saveConfig();
        };
        if (HOSTED_MODE && tenantMgr) {
          for (const uid of tenantMgr.listUserIds()) applyCtx(tenantMgr.getTenant(uid));
        } else if (singleCtx) {
          applyCtx(singleCtx);
        }
      };

      if (isSmsStopMessage(msgBody, optOutType)) {
        smsOptOutStore.markOptOut(fromPhone, optOutType || msgBody || 'STOP');
        updateMatchingCleaners(true);
        log(`twilio sms opt-out recorded for ${fromPhone}`);
      } else if (isSmsStartMessage(msgBody, optOutType)) {
        smsOptOutStore.clearOptOut(fromPhone);
        updateMatchingCleaners(false);
        log(`twilio sms opt-in restored for ${fromPhone}`);
      }

      res.writeHead(200, { 'Content-Type': 'text/xml; charset=utf-8', 'Cache-Control': 'no-store' });
      return res.end('<?xml version="1.0" encoding="UTF-8"?><Response></Response>');
    }

    /* ---- Authenticated Billing Routes (Stripe Checkout, Portal, Sync, License Redeem) ---- */
    if (url.pathname.startsWith('/api/billing/')) {
      if (!HOSTED_MODE) return json(res, 404, { error: 'Billing is only available in hosted multi-tenant mode.' });
      const auth = getAdminContext(req);
      if (!auth.ok) return json(res, auth.status, { error: auth.error, needLogin: true });
      const { ctx } = auth;
      const part = url.pathname.slice('/api/billing/'.length);

      if (part === 'status' && req.method === 'GET') {
        return json(res, 200, { ok: true, billing: billingStatus(), user: ctx.user });
      }
      if (!isWorkspaceOwner(ctx)) {
        return json(res, 403, { error: 'Only the workspace owner can manage billing. Switch to your personal workspace to upgrade your own account.' });
      }
      if (part === 'checkout' && req.method === 'POST') {
        if (!billingStatus().stripeConfigured) {
          return json(res, 503, { error: 'Stripe Checkout is not configured on this server yet. Set STRIPE_SECRET_KEY and STRIPE_PRICE_ID, or redeem a Pro license key.' });
        }
        const rawUser = tenantMgr.getRawUserById(ctx.user.id);
        let session;
        try {
          session = await createCheckoutSession({ user: rawUser, origin: originOf(req) });
        } catch (err) {
          if (rawUser?.stripeCustomerId && isMissingStripeCustomerError(err)) {
            const cleared = tenantMgr.clearStripeCustomer(ctx.user.id);
            if (cleared) syncUserBestEffort(cleared);
            log(`billing: cleared stale Stripe customer for ${ctx.user.id}, retrying Checkout`);
            session = await createCheckoutSession({ user: { ...rawUser, stripeCustomerId: null }, origin: originOf(req) });
          } else {
            throw err;
          }
        }
        analytics.recordActivity({ type: 'checkout_started', userId: ctx.user.id, email: ctx.user.email });
        return json(res, 200, { ok: true, url: session.url, sessionId: session.id });
      }
      if (part === 'portal' && req.method === 'POST') {
        if (!process.env.STRIPE_SECRET_KEY) {
          return json(res, 503, { error: 'Stripe is not configured on this server.' });
        }
        const rawUser = tenantMgr.getRawUserById(ctx.user.id);
        if (!rawUser?.stripeCustomerId) {
          return json(res, 400, { error: 'No Stripe subscription is linked to this account yet.' });
        }
        try {
          const portal = await createPortalSession({ customerId: rawUser.stripeCustomerId, origin: originOf(req) });
          return json(res, 200, { ok: true, url: portal.url });
        } catch (err) {
          if (isMissingStripeCustomerError(err)) {
            const cleared = tenantMgr.clearStripeCustomer(ctx.user.id);
            if (cleared) syncUserBestEffort(cleared);
            log(`billing: cleared stale Stripe customer for ${ctx.user.id} during portal open`);
            return json(res, 400, {
              error: 'Your saved Stripe customer record is no longer active. Your current access is unchanged — start a new subscription if you need to manage billing in Stripe.',
              cleared: true,
            });
          }
          throw err;
        }
      }
      if (part === 'sync' && req.method === 'POST') {
        const b = await readBody(req);
        if (!process.env.STRIPE_SECRET_KEY) {
          return json(res, 503, { error: 'Stripe is not configured on this server.' });
        }
        const session = await retrieveCheckoutSession(b.sessionId);
        const ownerId = session.client_reference_id || session.metadata?.userId || '';
        if (ownerId !== ctx.user.id) {
          return json(res, 403, { error: 'That checkout session does not belong to your account.' });
        }
        const paid = session.payment_status === 'paid' || session.payment_status === 'no_payment_required';
        if (!paid) {
          return json(res, 400, { error: 'Payment has not completed yet. Please refresh in a moment.' });
        }
        const updated = tenantMgr.upgradeUserToPro(ctx.user.id, {
          source: 'stripe',
          stripeCustomerId: session.customer || null,
          stripeSubscriptionId: session.subscription || null,
          subscriptionStatus: 'active',
        });
        syncUserBestEffort(updated);
        analytics.recordActivity({ type: 'upgraded_pro', userId: updated.id, email: updated.email, detail: 'Stripe' });
        log(`billing: ${updated.id} verified Checkout session -> Pro`);
        return json(res, 200, { ok: true, user: updated });
      }
      if (part === 'redeem' && req.method === 'POST') {
        const b = await readBody(req);
        const result = licenseStore.redeem({ rawKey: b.licenseKey, userId: ctx.user.id });
        if (!result.ok) {
          await new Promise(r => setTimeout(r, 200));
          return json(res, result.status, { error: result.error });
        }
        const updated = tenantMgr.upgradeUserToPro(ctx.user.id, {
          source: 'license',
          licenseLabel: result.label,
        });
        syncUserBestEffort(updated);
        if (!result.alreadyOwned) {
          analytics.recordActivity({ type: 'upgraded_pro', userId: updated.id, email: updated.email, detail: 'License' });
        }
        log(`billing: ${updated.id} unlocked Pro via license (${result.label})`);
        return json(res, 200, { ok: true, user: updated, alreadyOwned: !!result.alreadyOwned });
      }
      return json(res, 404, { error: 'not found' });
    }

    /* ---- One proof photo, loaded on demand by the board ---- */
    if (url.pathname === '/api/completion-photo' && req.method === 'GET') {
      const auth = getAdminContext(req);
      if (!auth.ok) return json(res, 401, { error: 'Sign in to view photos.' });
      const comp = (auth.ctx.store.completions || {})[String(url.searchParams.get('job') || '')];
      if (!comp || !comp.photoDataUrl) return json(res, 404, { error: 'No photo for that turnover.' });
      res.setHeader('Cache-Control', 'private, max-age=3600');
      return json(res, 200, { ok: true, photoDataUrl: comp.photoDataUrl });
    }

    /* ---- Authenticated dashboard state ---- */
    if (url.pathname === '/api/state') {
      const auth = getAdminContext(req);
      if (!auth.ok) {
        return json(res, 200, HOSTED_MODE
          ? { needLogin: true, canSetUp: false, hostedMode: true }
          : { needLogin: true, canSetUp: false });
      }
      const { ctx } = auth;
      const pausedDoors = pausedDoorIds(ctx);
      // Viewers are read-only: cleaner links and the linen webhook path both accept writes,
      // so they are left out of what a viewer is sent.
      const writer = canWriteWorkspace(ctx);
      if (HOSTED_MODE) analytics.touchUser(ctx.user.id);
      const payload = {
        ...(isPlatformAdmin(ctx.user) ? { platformAdmin: true } : {}),
        lastPoll: ctx.store.lastPoll,
        doors: (ctx.config.doors || []).map(d => {
          const st = ctx.store.doors[d.id] || {};
          return { ...d, ical: undefined, icalExtra: undefined, links: linkSummary(d, st), paused: pausedDoors.has(d.id),
            ics: hasGuestAnswers(d) && st.ics ? eventsToIcs(doorEvents(d, st)) : (st.ics || ''),
            blocks: blockInfo(d, st, ctx),
            overlaps: st.ics ? findOverlaps(doorEvents(d, st), { today: today(ctx), ok: d.overlapOk || {} }).slice(0, 20) : [],
            checklist: normalizeChecklist(d.checklist),
            events: st.ics ? parseFeed(st.ics).length : 0,
            failures: st.failures || 0, lastOk: st.lastOk || null, linen: st.linen || null };
        }),
        jobs: allJobs(ctx).filter(j => j.date >= today(ctx)),
        today: today(ctx),
        timezone: tzOf(ctx),
        timezoneChosen: !!ctx.config.timezoneChosen,
        timezoneSet: tzSettled(ctx),
        completions: withoutPhotos(ctx.store.completions),
        starts: ctx.store.starts || {},
        maintenance: ctx.store.maintenance || {},
        assignments: ctx.config.assignments || {},
        changes: (ctx.store.changes || []).slice(0, 50),
        cleaners: (ctx.config.cleaners || []).map(c => ({
          name: c.name,
          link: writer ? `/c/${c.token}` : null,
          email: c.email || '',
          phone: c.phone || '',
          channels: normalizeChannels(c.channels),
          notifyEnabled: c.notifyEnabled !== false,
          smsConsent: Boolean(c.smsConsent),
          smsOptedOut: Boolean(c.smsOptOut || smsOptOutStore.isOptedOut(c.phone)),
          smsCleanerOptedIn: cleanerSmsOptedIn(c),
          firstSeenAt: c.firstSeenAt || null,
          lastSeenAt: c.lastSeenAt || null,
        })),
        shares: (ctx.config.shares || []).map(s => ({ id: s.id, name: s.name, link: `/s/${s.token}`,
          properties: s.properties || [], note: s.note || '' })),
        notifications: {
          ...notificationSettings(ctx),
          usage: notificationUsageInfo(ctx),
          providers: providerStatus(),
          log: (ctx.store.notificationLog || []).slice(0, 40),
          // Only "<job>:email" / "<job>:sms" (what the board shows). The other keys carry
          // the cleaner's link token, which would let a viewer act as that cleaner.
          notified: Object.fromEntries(Object.entries(ctx.store.notified || {})
            .filter(([k]) => /:(email|sms)$/.test(k))),
        },
        webhook: { configured: !!(ctx.config.webhook && ctx.config.webhook.secret),
          signed: !!(ctx.config.webhook && ctx.config.webhook.hmacSecret),
          path: writer && ctx.config.webhook && ctx.config.webhook.secret ? `/hooks/linen/${ctx.config.webhook.secret}` : null },
        hookLog: (ctx.store.hookLog || []).slice(0, 12),
        canSetUp: writer,
        needLogin: false,
      };
      if (HOSTED_MODE) {
        const brand = brandingFor(ctx);
        payload.hostedMode = true;
        payload.user = ctx.user;
        payload.workspace = {
          id: ctx.workspaceId,
          role: ctx.role,
          plan: workspacePlan(ctx),
          propertyLimit: workspacePlan(ctx) === 'pro' ? null : (ctx.workspaceOwner?.propertyLimit ?? FREE_PROPERTY_LIMIT),
          branding: brand,
          publicOrigin: brand.customDomain ? `https://${brand.customDomain}` : originOf(req),
        };
        payload.workspaces = tenantMgr.listWorkspacesForUser(ctx.user.id);
        payload.team = tenantMgr.listTeam(ctx.workspaceId);
        payload.billing = billingStatus();
      }
      return json(res, 200, payload);
    }

    /* ---- Team Workspaces & Branding Routes (HOSTED_MODE) ---- */
    if (url.pathname.startsWith('/api/team')) {
      if (!HOSTED_MODE) return json(res, 404, { error: 'Team workspaces are only available in hosted multi-tenant mode.' });
      const auth = getAdminContext(req);
      if (!auth.ok) return json(res, auth.status, { error: auth.error, needLogin: true });
      const { ctx } = auth;
      const part = url.pathname.slice('/api/team'.length).replace(/^\//, '');

      if (!part && req.method === 'GET') {
        return json(res, 200, {
          ok: true,
          workspaceId: ctx.workspaceId,
          role: ctx.role,
          workspaces: tenantMgr.listWorkspacesForUser(ctx.user.id),
          ...tenantMgr.listTeam(ctx.workspaceId),
        });
      }
      const b = await readBody(req);
      if (part === 'switch' && req.method === 'POST') {
        const resSw = tenantMgr.setActiveWorkspace(ctx.user.id, b.workspaceId);
        if (!resSw.ok) return json(res, resSw.status, { error: resSw.error });
        return json(res, 200, resSw);
      }
      if (part === 'accept' && req.method === 'POST') {
        const resAcc = tenantMgr.acceptInvite({ rawToken: b.token, userId: ctx.user.id });
        if (!resAcc.ok) return json(res, resAcc.status, { error: resAcc.error });
        return json(res, 200, resAcc);
      }
      if (!isWorkspaceOwner(ctx)) {
        return json(res, 403, { error: 'Only the workspace owner can manage team members and invites.' });
      }
      if (part === 'invite' && req.method === 'POST') {
        const resInv = tenantMgr.createInvite({
          workspaceId: ctx.workspaceId,
          email: b.email,
          role: b.role || 'cohost',
          createdBy: ctx.user.id,
        });
        if (!resInv.ok) return json(res, resInv.status, { error: resInv.error });
        const brand = brandingFor(ctx);
        const base = String(process.env.PUBLIC_APP_URL || originOf(req)).replace(/\/+$/, '');
        const inviteUrl = `${base}/invite/${encodeURIComponent(resInv.token)}`;
        const mail = formatTeamInviteEmail({
          inviterName: ctx.user.name || ctx.user.email,
          workspaceName: brand.workspaceName,
          role: resInv.invite.role,
          inviteUrl,
        });
        const sent = await sendEmail({ to: resInv.invite.email, replyTo: ctx.user.email, ...mail });
        return json(res, 200, {
          ok: true,
          invite: resInv.invite,
          inviteLink: `/invite/${resInv.token}`,
          emailStatus: sent.status,
        });
      }
      if (part === 'invite/revoke' && req.method === 'POST') {
        const r = tenantMgr.revokeInvite({ workspaceId: ctx.workspaceId, inviteId: b.inviteId });
        if (!r.ok) return json(res, r.status, { error: r.error });
        return json(res, 200, { ok: true });
      }
      if (part === 'member/role' && req.method === 'POST') {
        const r = tenantMgr.updateMemberRole({ workspaceId: ctx.workspaceId, targetUserId: b.userId, role: b.role });
        if (!r.ok) return json(res, r.status, { error: r.error });
        return json(res, 200, { ok: true });
      }
      if (part === 'member/remove' && req.method === 'POST') {
        const r = tenantMgr.removeMember({ workspaceId: ctx.workspaceId, targetUserId: b.userId });
        if (!r.ok) return json(res, r.status, { error: r.error });
        return json(res, 200, { ok: true });
      }
      return json(res, 404, { error: 'not found' });
    }

    if (url.pathname === '/api/branding') {
      if (!HOSTED_MODE) return json(res, 404, { error: 'Workspace branding is only available in hosted multi-tenant mode.' });
      const auth = getAdminContext(req);
      if (!auth.ok) return json(res, auth.status, { error: auth.error, needLogin: true });
      const { ctx } = auth;
      if (req.method === 'GET') {
        return json(res, 200, { ok: true, branding: brandingFor(ctx), isPro: workspacePlan(ctx) === 'pro' });
      }
      if (req.method === 'POST') {
        if (!isWorkspaceOwner(ctx)) {
          return json(res, 403, { error: 'Only the workspace owner can update branding and custom domains.' });
        }
        const b = await readBody(req);
        const r = tenantMgr.updateBranding(ctx.workspaceId, {
          workspaceName: b.workspaceName,
          accentColor: b.accentColor,
          customDomain: b.customDomain,
        });
        if (!r.ok) return json(res, r.status, { error: r.error, ...(r.code ? { code: r.code } : {}) });
        return json(res, 200, { ok: true, branding: r.branding });
      }
      return json(res, 405, { error: 'method not allowed' });
    }

    /* ---- Owner/tenant-only actions ---- */
    if (['/api/poll', '/api/sync', '/api/linen', '/api/maintenance', '/api/turn/ready', '/api/changes/seen', '/api/hooks/log',
         '/api/notifications/test', '/api/notifications/send', '/api/notifications/log']
          .includes(url.pathname)) {
      const auth = getAdminContext(req);
      if (!auth.ok) return json(res, auth.status, { error: auth.error, needLogin: HOSTED_MODE || !!ADMIN_PW });
      const { ctx } = auth;

      if (url.pathname === '/api/notifications/log' && req.method === 'GET') {
        return json(res, 200, { providers: providerStatus(), settings: notificationSettings(ctx),
          usage: notificationUsageInfo(ctx),
          deliveries: (ctx.store.notificationLog || []).slice(0, 60) });
      }
      if (req.method === 'POST' && !canWriteWorkspace(ctx)) {
        return json(res, 403, { error: 'Viewers have read-only access in this workspace.' });
      }
      if (url.pathname === '/api/notifications/test' && req.method === 'POST') {
        const b = await readBody(req);
        const cleaner = findCleanerByName(ctx, b.cleanerName || b.name);
        if (!cleaner) return json(res, 404, { error: 'No cleaner found with that name.' });
        const upcoming = allJobs(ctx).find(j => sameName(j.who, cleaner.name) && j.date >= today(ctx));
        const tomorrow = addDays(today(ctx), 1);
        const sampleJob = upcoming || {
          id: 'test:' + Date.now().toString(36),
          doorId: 'test',
          door: (ctx.config.doors || [])[0]?.name || 'Sample Property',
          who: cleaner.name,
          date: tomorrow,
          kind: 'sameday',
          slack: 0,
          minutes: 120,
          from: '11:00',
          to: '15:00',
          linen: null,
          linenPick: null,
          linenStuck: false,
        };
        const chs = b.channel ? [b.channel] : null;
        const resNotify = await notifyForJob(sampleJob, {
          ctx,
          cleaner,
          trigger: 'test',
          channels: chs,
          isTest: true,
          origin: originOf(req),
          force: true,
        });
        if (resNotify.skipped) return json(res, 400, { error: resNotify.reason });
        return json(res, 200, { ok: resNotify.ok, results: resNotify.results });
      }
      if (url.pathname === '/api/notifications/send' && req.method === 'POST') {
        const b = await readBody(req);
        const job = allJobs(ctx).find(j => j.id === b.jobId);
        if (!job) return json(res, 404, { error: 'Turnover job not found.' });
        const resNotify = await notifyForJob(job, {
          ctx,
          trigger: 'manual',
          channels: Array.isArray(b.channels) ? b.channels : null,
          origin: originOf(req),
          force: b.force !== false,
        });
        if (resNotify.skipped) return json(res, 400, { error: resNotify.reason });
        return json(res, 200, { ok: resNotify.ok, results: resNotify.results });
      }
      if (url.pathname === '/api/poll' && req.method === 'POST') {
        return json(res, 200, { results: await pollTenant(ctx) });
      }
      if (url.pathname === '/api/sync' && req.method === 'POST') {
        const b = await readBody(req);
        return json(res, 200, await syncConnecteam({ dryRun: !!b.dryRun || DRY, ctx }));
      }
      if (url.pathname === '/api/linen' && req.method === 'POST') {
        const b = await readBody(req);
        const door = (ctx.config.doors || []).find(d => d.id === String(b.doorId ?? ''));
        if (!door || !Object.hasOwn(ctx.store.doors || {}, door.id)) return json(res, 404, { error: 'unknown door' });
        const status = normaliseStatus(b.status) || 'unknown';
        return json(res, 200, { ok: true, linen: setLinen(ctx, door, { ...b, status, by: b.by || 'you', via: 'ui' }) });
      }
      if (url.pathname === '/api/maintenance' && req.method === 'POST') {
        const b = await readBody(req);
        const jobId = String(b.jobId || '').trim().slice(0, 120);
        if (!jobId) return json(res, 400, { error: 'Missing turnover job ID.' });
        ctx.store.maintenance ||= {};
        if (b.active === false) {
          delete ctx.store.maintenance[jobId];
          ctx.saveStore();
          return json(res, 200, { ok: true, maintenance: null });
        }
        const note = String(b.note || '').trim().slice(0, 240) || 'Maintenance needed';
        const entry = {
          jobId,
          doorId: String(b.doorId || '').trim().slice(0, 80),
          note,
          by: ctx.user?.name || ctx.user?.email || 'Host',
          at: new Date().toISOString(),
        };
        ctx.store.maintenance[jobId] = entry;
        const keys = Object.keys(ctx.store.maintenance);
        if (keys.length > 300) for (const k of keys.slice(0, keys.length - 300)) delete ctx.store.maintenance[k];
        ctx.saveStore();
        return json(res, 200, { ok: true, maintenance: entry });
      }
      if (url.pathname === '/api/turn/ready' && req.method === 'POST') {
        const b = await readBody(req);
        const jobId = String(b.jobId || '').trim().slice(0, 120);
        const door = (ctx.config.doors || []).find(d => d.id === String(b.doorId ?? ''));
        if (!jobId || !door) return json(res, 400, { error: 'Missing turnover job or property.' });
        ctx.store.completions ||= {};
        if (b.ready === false) {
          delete ctx.store.completions[jobId];
          ctx.saveStore();
          if (HOSTED_MODE && isSqlConfigured()) deleteCompletionBestEffort(ctx, jobId);
          return json(res, 200, { ok: true, completion: null });
        }
        const completion = {
          jobId,
          doorId: door.id,
          doorName: door.name,
          date: String(b.date || today(ctx)).slice(0, 10),
          cleanerName: ctx.user?.name || 'Host',
          checklist: normalizeChecklist(door.checklist).map(label => ({ label, done: true })),
          note: String(b.note || '').trim().slice(0, 240),
          photoDataUrl: '',
          completedAt: new Date().toISOString(),
        };
        ctx.store.completions[jobId] = completion;
        if (ctx.store.maintenance && ctx.store.maintenance[jobId]) delete ctx.store.maintenance[jobId];
        ctx.saveStore();
        recordCompletionBestEffort(ctx, completion);
        return json(res, 200, { ok: true, completion: withoutPhoto(completion) });
      }
      if (url.pathname === '/api/changes/seen' && req.method === 'POST') {
        ctx.store.changes = []; ctx.saveStore(); return json(res, 200, { ok: true });
      }
      if (url.pathname === '/api/hooks/log') {
        return json(res, 200, { deliveries: ctx.store.hookLog || [] });
      }
    }

    /* ---- Setup (tenant-scoped) ---- */
    if (url.pathname.startsWith('/api/setup')) {
      const auth = getAdminContext(req);
      if (!auth.ok) return json(res, auth.status, { error: auth.error, needLogin: HOSTED_MODE || !!ADMIN_PW });
      const { ctx } = auth;
      const part = url.pathname.slice('/api/setup'.length).replace(/^\//, '');

      if (!part && req.method === 'GET') {
        const ct = ctx.config.connecteam || {};
        const writer = canWriteWorkspace(ctx);
        return json(res, 200, {
          timezone: ctx.config.timezone || 'America/New_York',
          pollMinutes: ctx.config.pollMinutes || 30,
          properties: (ctx.config.doors || []).map(d => {
            const st = ctx.store.doors[d.id] || {};
            // Calendar links are private (anyone with one can read the bookings): writers only.
            return { ...d, ...(writer ? {} : { ical: undefined, icalExtra: undefined }),
              links: linkSummary(d, st), events: st.ics ? parseFeed(st.ics).length : 0,
              failures: st.failures || 0, lastOk: st.lastOk || null };
          }),
          cleaners: (ctx.config.cleaners || []).map(c => ({ name: c.name,
            token: writer ? c.token : null, link: writer ? `/c/${c.token}` : null,
            email: c.email || '', phone: c.phone || '', channels: normalizeChannels(c.channels),
            smsConsent: Boolean(c.smsConsent),
            smsCleanerOptedIn: cleanerSmsOptedIn(c),
            smsOptedOut: Boolean(c.smsOptOut || smsOptOutStore.isOptedOut(c.phone)),
            notifyEnabled: c.notifyEnabled !== false,
            firstSeenAt: c.firstSeenAt || null, lastSeenAt: c.lastSeenAt || null })),
          webhook: { on: !!(ctx.config.webhook && ctx.config.webhook.secret),
            path: writer && ctx.config.webhook?.secret ? `/hooks/linen/${ctx.config.webhook.secret}` : null,
            signed: !!ctx.config.webhook?.hmacSecret },
          connecteam: { schedulerId: ct.schedulerId || null, hasKey: !!ct.apiKey,
            userIdByDoor: ct.userIdByDoor || {} },
        });
      }
      if (req.method === 'POST' && !canWriteWorkspace(ctx)) {
        return json(res, 403, { error: 'Viewers have read-only access in this workspace.' });
      }
      if (part === 'check' && req.method === 'POST') {
        const b = await readBody(req);
        const checked = await inspectCalendar(b.ical || '', fetch, ctx);
        if (!checked.ok && checked.blocked) {
          return json(res, 400, checked);
        }
        return json(res, 200, checked);
      }
      if (part === 'property' && req.method === 'POST') {
        const b = await readBody(req);
        ctx.config.doors ||= [];
        let door = b.id ? ctx.config.doors.find(d => d.id === String(b.id)) : null;
        /* An edit changes only the fields it sends: the rest keep their saved values. */
        const given = k => b[k] !== undefined && b[k] !== null;
        let name = given('name') ? nameField(b.name) : (door ? door.name : '');
        if (name === null) return json(res, 400, { error: 'The property name must be text.' });
        if (name.length > MAX_NAME) return json(res, 400, { error: `Keep the property name under ${MAX_NAME} characters.` });
        let minutes = door?.minutes ?? 120;
        if (given('minutes') && b.minutes !== '') {
          const m = Number(b.minutes);
          if (!Number.isFinite(m) || m < 15 || m > 1440)
            return json(res, 400, { error: 'Cleaning time must be between 15 minutes and 24 hours.' });
          minutes = Math.round(m);
        }
        const timeField = (k, dflt) => {
          if (!given(k) || b[k] === '') return { v: door?.[k] || dflt };
          return isHhMm(b[k]) ? { v: b[k] } : { error: `Use a 24-hour time like ${dflt} for ${k === 'checkout' ? 'checkout' : 'check-in'}.` };
        };
        const co = timeField('checkout', '11:00'), ci = timeField('checkin', '15:00');
        if (co.error || ci.error) return json(res, 400, { error: co.error || ci.error });
        if (given('cleaner') && typeof b.cleaner !== 'string') return json(res, 400, { error: 'The cleaner must be a name.' });
        if (given('who') && typeof b.who !== 'string') return json(res, 400, { error: 'The cleaner must be a name.' });
        if (given('ical') && typeof b.ical !== 'string') return json(res, 400, { error: 'The calendar link must be text.' });
        // A new property may come with only its link: it's named from the calendar below.
        if (!name && (door || !String(b.ical || '').trim())) return json(res, 400, { error: 'Give the property a name.' });

        // Enforce Free-tier 1-property limit in hosted multi-tenant mode when adding a new property.
        if (HOSTED_MODE && !door && ctx.workspaceOwner) {
          const plan = workspacePlan(ctx);
          const limit = plan === 'pro' ? Infinity : (ctx.workspaceOwner.propertyLimit ?? FREE_PROPERTY_LIMIT);
          if (ctx.config.doors.length >= limit) {
            return json(res, 403, {
              error: `Free plan includes ${limit} propert${limit === 1 ? 'y' : 'ies'}. Upgrade to Pro for unlimited properties.`,
              code: 'PROPERTY_LIMIT',
              limit,
              plan,
            });
          }
        }

        /* Editing a property may leave the calendar link empty to keep the saved one. */
        const icalUrl = door && !String(b.ical || '').trim() ? door.ical : b.ical;
        let homeDates;
        if (door?.homeDates || b.homeDates !== undefined) {
          if (icalUrl || (door && !door.homeDates) || b.icalExtraAdd?.length)
            return json(res, 400, { error: 'Use a separate property for a rental calendar.' });
          const dates = b.homeDates === undefined ? door.homeDates : b.homeDates;
          if (!Array.isArray(dates) || !dates.length || dates.length > 366 ||
              dates.some(d => typeof d !== 'string' || !/^20\d\d-\d\d-\d\d$/.test(d) ||
                !Number.isFinite(Date.parse(d)) || new Date(d).toISOString().slice(0,10) !== d))
            return json(res, 400, { error: 'Choose between 1 and 366 valid cleaning dates.' });
          const [hour, minute] = co.v.split(':').map(Number);
          if (hour * 60 + minute + minutes > 20 * 60)
            return json(res, 400, { error: 'Choose an earlier start or shorter duration so cleaning finishes by 8 PM.' });
          homeDates = [...new Set(dates)].sort();
        }
        const check = homeDates ? { ok: true, upcoming: homeDates.filter(d => d >= today(ctx)).length }
          : await inspectCalendar(icalUrl || '', fetch, ctx);
        if (!check.ok) return json(res, 400, { error: check.error });
        if (!name) name = nameFromLink(ctx, icalUrl, check.calName);
        /* Other sites' links: keep the saved ones not removed, then add new ones. */
        const drop = new Set((Array.isArray(b.icalExtraRemove) ? b.icalExtraRemove : []).map(Number));
        const extra = (door ? extraLinks(door) : []).filter((_, i) => !drop.has(i));
        for (const raw of (Array.isArray(b.icalExtraAdd) ? b.icalExtraAdd : [])) {
          const u = String(raw || '').trim();
          if (!u) continue;
          if (u === String(icalUrl || '').trim() || extra.includes(u)) continue;
          if (extra.length >= MAX_EXTRA_LINKS)
            return json(res, 400, { error: `A property can have up to ${MAX_EXTRA_LINKS + 1} calendar links.` });
          const c2 = await inspectCalendar(u, fetch, ctx);
          if (!c2.ok) return json(res, 400, { error: `The ${sourceOf(u)} link didn't work: ${c2.error}` });
          extra.push(u);
        }
        const isNewDoor = !door;
        const prevCleaner = door ? (door.cleaner || door.who || '') : '';
        const cleanerSent = b.cleaner !== undefined || b.who !== undefined;
        const pick = resolveCleaner(ctx, cleanerSent ? (b.cleaner || b.who || '') : prevCleaner);
        const fields = { name, homeDates, ical: icalUrl, icalExtra: extra.length ? extra : undefined, client: cleanClient(b.client !== undefined ? b.client : door?.client), who: pick.name, cleaner: pick.name,
          minutes, checkout: co.v,
          checkin: ci.v, externalId: (b.externalId !== undefined ? b.externalId : door?.externalId) || undefined,
          address: cleanText(b.address !== undefined ? b.address : door?.address, 200).replace(/,?\s*\n\s*/g, ', '),
          access: cleanText(b.access !== undefined ? b.access : door?.access, 600),
          checklist: b.checklist !== undefined ? normalizeChecklist(b.checklist) : (door?.checklist ? normalizeChecklist(door.checklist) : [...DEFAULT_CHECKLIST]) };
        if (door) Object.assign(door, fields);
        else { door = { id: freeId(ctx, slug(name)), ...fields }; ctx.config.doors.push(door); }
        ctx.saveConfig();
        if (HOSTED_MODE && isNewDoor) {
          analytics.recordActivity({ type: 'property_added', userId: ctx.workspaceId, email: ctx.workspaceOwner?.email || ctx.user?.email || '', detail: icalUrl ? sourceOf(icalUrl) : '' });
        }
        await inPollLane(ctx, () => pollDoor(door, fetch, ctx));
        ctx.saveStore();
        const newlyAssigned = pick.cleaner && (isNewDoor || !sameName(prevCleaner, pick.name));
        const intro = newlyAssigned ? await sendScheduleIntro(ctx, pick.cleaner, { origin: originOf(req) }) : null;
        return json(res, 200, { ok: true, property: { ...door, ical: undefined, icalExtra: undefined, links: linkSummary(door, ctx.store.doors[door.id]) },
          calendar: check, merged: mergedSummary(ctx.store.doors[door.id]),
          cleaner: { name: pick.name, matched: !!pick.cleaner, how: pick.how, options: pick.options, note: cleanerNote(pick) },
          intro, introNote: newlyAssigned ? introNote(intro, pick.name) : '' });
      }
      if (part === 'property/client' && req.method === 'POST') {
        const b = await readBody(req);
        const door = (ctx.config.doors || []).find(d => d.id === b.id);
        if (!door) return json(res, 404, { error: 'No such property.' });
        door.client = cleanClient(b.client);
        ctx.saveConfig();
        return json(res, 200, { ok: true, property: { id: door.id, client: door.client } });
      }
      /* The host's answer about one blocked date range: "guest" (someone booked
         on another site, so it needs a clean), "owner" (theirs, leave it), or
         null to ask again. */
      if (part === 'property/block' && req.method === 'POST') {
        const b = await readBody(req);
        const door = (ctx.config.doors || []).find(d => d.id === b.id);
        if (!door) return json(res, 404, { error: 'No such property.' });
        const key = String(b.key || '');
        if (!isStayKey(key)) return json(res, 400, { error: 'Which dates?' });
        const kind = b.kind === 'guest' || b.kind === 'owner' ? b.kind : null;
        const st = ctx.store.doors[door.id] || {};
        const jobsBefore = jobsFor(door, st, ctx);
        const before = new Set(jobsBefore.map(j => j.id));
        const answers = { ...(door.blockKinds || {}) };
        if (kind) answers[key] = kind; else delete answers[key];
        // Forget answers about stays that ended over a month ago.
        const old = addDays(today(ctx), -31);
        for (const k of Object.keys(answers)) if (k.split('_')[1] < old) delete answers[k];
        door.blockKinds = Object.keys(answers).length ? answers : undefined;
        ctx.saveConfig();
        // A new guest stay is a new clean, and taking one back cancels it: tell the
        // cleaner and any connected app, as for a booking that came or went.
        const jobsNow = jobsFor(door, st, ctx);
        const nowIds = new Set(jobsNow.map(j => j.id));
        const added = jobsNow.filter(j => !before.has(j.id) && j.date >= today(ctx));
        const removed = jobsBefore.filter(j => !nowIds.has(j.id) && j.date >= today(ctx));
        const at = new Date().toISOString();
        const changes = [
          ...added.map(j => ({ type: 'added', doorId: door.id, door: door.name, uid: j.uid, checkout: j.date, at })),
          ...removed.map(j => ({ type: 'removed', doorId: door.id, door: door.name, uid: j.uid, at })),
        ];
        if (changes.length && hookSettings(ctx.config).on) await sendChangeHooks(ctx, door, changes, jobsBefore, { fetchImpl: fetch });
        const notified = [];
        if (added.length && notificationSettings(ctx).enabled) {
          for (const job of added) {
            const nr = await notifyForJob(job, { ctx, trigger: 'auto', fetchImpl: fetch });
            if ((nr.results || []).some(delivered)) notified.push(job.date);
          }
        }
        return json(res, 200, { ok: true, blocks: blockInfo(door, st, ctx), added: added.map(j => j.date), notified });
      }
      /* The host checked a possible double booking and it's fine (one guest the
         sites copied, or already sorted out): {id, key}. Stops the warning for
         those exact dates; a new or changed booking is warned about again. */
      if (part === 'property/overlap' && req.method === 'POST') {
        const b = await readBody(req);
        const door = (ctx.config.doors || []).find(d => d.id === b.id);
        if (!door) return json(res, 404, { error: 'No such property.' });
        const key = String(b.key || '');
        if (!isStayKey(key, 4)) return json(res, 400, { error: 'Which stays?' });
        const okMap = { ...(door.overlapOk || {}) };
        okMap[key] = true;
        // Forget answers about stays that ended over a month ago.
        const old = addDays(today(ctx), -31);
        for (const k of Object.keys(okMap)) if (k.split('_')[3] < old && k.split('_')[1] < old) delete okMap[k];
        door.overlapOk = okMap;
        ctx.saveConfig();
        const st = ctx.store.doors[door.id] || {};
        return json(res, 200, { ok: true, overlaps: st.ics ? findOverlaps(doorEvents(door, st), { today: today(ctx), ok: okMap }).slice(0, 20) : [] });
      }
      /* How many guests one stay has, typed in by the host: {id, key: "firstNight_checkout",
         count: 1-50, or null/0 to clear}. Shown to the cleaner as who to set up for. */
      if (part === 'property/guests' && req.method === 'POST') {
        const b = await readBody(req);
        const door = (ctx.config.doors || []).find(d => d.id === b.id);
        if (!door) return json(res, 404, { error: 'No such property.' });
        const key = String(b.key || '');
        if (!isStayKey(key)) return json(res, 400, { error: 'Which stay?' });
        const raw = b.count === null || b.count === undefined || b.count === '' ? 0 : Number(b.count);
        if (!Number.isInteger(raw) || raw < 0 || raw > MAX_GUESTS)
          return json(res, 400, { error: `Enter a whole number of guests, up to ${MAX_GUESTS}.` });
        const counts = { ...(door.guestCounts || {}) };
        if (raw) counts[key] = raw; else delete counts[key];
        // Forget counts for stays that ended over a month ago.
        const old = addDays(today(ctx), -31);
        for (const k of Object.keys(counts)) if (k.split('_')[1] < old) delete counts[k];
        door.guestCounts = Object.keys(counts).length ? counts : undefined;
        ctx.saveConfig();
        return json(res, 200, { ok: true, key, count: raw || null, guestCounts: door.guestCounts || {} });
      }
      /* One clean's cleaner, picked on the schedule: {jobId, who}. who is a saved
         cleaner's name, or "" for no cleaner. Picking the property's usual
         cleaner again clears the one-off pick. */
      if (part === 'turnover/assign' && req.method === 'POST') {
        const b = await readBody(req);
        const jobId = String(b.jobId || '').slice(0, 160);
        const job = allJobs(ctx).find(j => j.id === jobId);
        if (!job || job.date < today(ctx)) return json(res, 404, { error: 'That clean is no longer on the schedule.' });
        const door = (ctx.config.doors || []).find(d => d.id === job.doorId);
        const name = String(b.who || '').trim();
        const match = name ? (ctx.config.cleaners || []).find(c => sameName(c.name, name)) : null;
        if (name && !match) return json(res, 400, { error: 'Pick one of your saved cleaners.' });
        const who = match ? match.name : '';
        const usual = door ? (door.cleaner || door.who || '') : '';
        const picked = { ...(ctx.config.assignments || {}) };
        if (who === usual || (who && sameName(who, usual))) delete picked[jobId]; else picked[jobId] = who;
        // Forget picks for cleans that are over or have left the calendars.
        // Paused properties keep theirs, so they come back intact.
        const from = today(ctx);
        const live = new Set((ctx.config.doors || []).flatMap(d => jobsFor(d, null, ctx)).filter(j => j.date >= from).map(j => j.id));
        for (const id of Object.keys(picked)) if (!live.has(id)) delete picked[id];
        ctx.config.assignments = Object.keys(picked).length ? picked : undefined;
        ctx.saveConfig();
        return json(res, 200, { ok: true, jobId, who, assignments: ctx.config.assignments || {} });
      }
      if (part === 'property/delete' && req.method === 'POST') {
        const b = await readBody(req);
        ctx.config.doors ||= [];
        const i = ctx.config.doors.findIndex(d => d.id === b.id);
        if (i < 0) return json(res, 404, { error: 'No such property.' });
        const [gone] = ctx.config.doors.splice(i, 1);
        delete ctx.store.doors[gone.id];
        ctx.saveConfig(); ctx.saveStore();
        return json(res, 200, { ok: true });
      }
      if (part === 'cleaner' && req.method === 'POST') {
        const b = await readBody(req);
        const name = nameField(b.name ?? '');
        if (name === null) return json(res, 400, { error: "The cleaner's name must be text." });
        if (!name) return json(res, 400, { error: 'Give the cleaner a name.' });
        if (name.length > MAX_NAME) return json(res, 400, { error: `Keep the cleaner's name under ${MAX_NAME} characters.` });
        for (const k of ['email', 'phone']) if (b[k] != null && typeof b[k] !== 'string') return json(res, 400, { error: `The ${k} must be text.` });
        const email = String(b.email || '').trim();
        if (email && !isValidEmail(email)) return json(res, 400, { error: 'That does not look like a valid email address.' });
        const phoneRaw = String(b.phone || '').trim();
        const phone = phoneRaw ? normalizePhone(phoneRaw) : '';
        if (phoneRaw && !phone) return json(res, 400, { error: 'Use international phone format with country code, e.g. +15551234567.' });
        let channels = normalizeChannels(b.channels);
        if (!channels.length && b.channels === undefined) {
          if (email) channels.push('email');
          if (phone && b.smsConsent === true) channels.push('sms');
        }
        const wantsSms = channels.includes('sms');
        if (wantsSms && !phone) {
          return json(res, 400, { error: 'Enter a mobile phone number in international format (e.g. +15551234567) to enable SMS alerts.' });
        }
        if (wantsSms && b.smsConsent !== true) {
          return json(res, 400, { error: 'Confirm that this cleaner has consented to receive SMS turnover alerts before enabling SMS.' });
        }
        ctx.config.cleaners ||= [];
        if (ctx.config.cleaners.some(c => sameName(c.name, name)))
          return json(res, 400, { error: 'There is already a cleaner with that name.' });
        const c = {
          name,
          token: newSecret(),
          email,
          phone,
          channels,
          notifyEnabled: b.notifyEnabled !== false,
          smsConsent: b.smsConsent === true,
          smsConsentAt: b.smsConsent === true ? new Date().toISOString() : null,
          smsOptOut: phone ? smsOptOutStore.isOptedOut(phone) : false,
        };
        ctx.config.cleaners.push(c);
        // Properties already assigned to this name, or to the start of it
        // ("Rosa" before "Rosa M." was saved), now point at this cleaner.
        const linked = [];
        for (const d of (ctx.config.doors || [])) {
          const typed = d.cleaner || d.who;
          if (!typed) continue;
          const r = resolveCleaner(ctx, typed);
          if (r.cleaner === c) { d.cleaner = d.who = c.name; linked.push(d.name); }
        }
        ctx.saveConfig();
        if (HOSTED_MODE) {
          analytics.recordActivity({ type: 'cleaner_added', userId: ctx.workspaceId, email: ctx.workspaceOwner?.email || ctx.user?.email || '' });
        }
        const intro = linked.length ? await sendScheduleIntro(ctx, c, { origin: originOf(req) }) : null;
        return json(res, 200, { ok: true, cleaner: { ...c, smsOptedOut: Boolean(c.smsOptOut), link: `/c/${c.token}` },
          linked, intro, introNote: introNote(intro, c.name) });
      }
      if (part === 'cleaner/update' && req.method === 'POST') {
        const b = await readBody(req);
        const target = String(b.originalName || b.name || '').trim();
        const c = (ctx.config.cleaners || []).find(x => x.name.toLowerCase() === target.toLowerCase());
        if (!c) return json(res, 404, { error: 'No such cleaner.' });
        const reachable = () => normalizeChannels(c.channels).filter(ch => ch === 'email' ? !!c.email : !!c.phone);
        const reachBefore = reachable();
        let nextEmail = c.email || '';
        if (b.email !== undefined) {
          nextEmail = String(b.email || '').trim();
          if (nextEmail && !isValidEmail(nextEmail)) return json(res, 400, { error: 'That does not look like a valid email address.' });
        }
        let nextPhone = c.phone || '';
        if (b.phone !== undefined) {
          const phoneRaw = String(b.phone || '').trim();
          nextPhone = phoneRaw ? normalizePhone(phoneRaw) : '';
          if (phoneRaw && !nextPhone) return json(res, 400, { error: 'Use international phone format with country code, e.g. +15551234567.' });
        }
        const nextChannels = b.channels !== undefined ? normalizeChannels(b.channels) : normalizeChannels(c.channels);
        const phoneChanged = nextPhone !== (c.phone || '');
        const wantsSms = nextChannels.includes('sms');
        if (wantsSms && !nextPhone) {
          return json(res, 400, { error: 'Enter a mobile phone number in international format (e.g. +15551234567) to enable SMS alerts.' });
        }
        if (wantsSms && (b.smsConsent === false || ((!c.smsConsent || phoneChanged) && b.smsConsent !== true))) {
          return json(res, 400, { error: 'Confirm that this cleaner has consented to receive SMS turnover alerts before enabling SMS.' });
        }
        c.email = nextEmail;
        c.phone = nextPhone;
        c.channels = nextChannels;
        if (b.notifyEnabled !== undefined) c.notifyEnabled = !!b.notifyEnabled;
        if (b.smsConsent === true) {
          c.smsConsent = true;
          if (!c.smsConsentAt || phoneChanged) c.smsConsentAt = new Date().toISOString();
        } else if (b.smsConsent === false) {
          c.smsConsent = false;
          c.smsConsentAt = null;
        }
        c.smsOptOut = c.phone ? smsOptOutStore.isOptedOut(c.phone) : false;
        ctx.saveConfig();
        // Just became reachable on a channel (e.g. an email was added): send
        // the cleanings already booked that haven't gone out that way yet.
        const gained = reachable().some(ch => !reachBefore.includes(ch));
        const intro = gained ? await sendScheduleIntro(ctx, c, { origin: originOf(req) }) : null;
        return json(res, 200, { ok: true, cleaner: { ...c, smsOptedOut: Boolean(c.smsOptOut), link: `/c/${c.token}` },
          intro, introNote: introNote(intro, c.name) });
      }
      if (part === 'cleaner/newlink' && req.method === 'POST') {
        const b = await readBody(req);
        const c = (ctx.config.cleaners || []).find(x => x.name === b.name);
        if (!c) return json(res, 404, { error: 'No such cleaner.' });
        c.token = newSecret(); ctx.saveConfig();
        return json(res, 200, { ok: true, cleaner: { ...c, link: `/c/${c.token}` } });
      }
      if (part === 'cleaner/delete' && req.method === 'POST') {
        const b = await readBody(req);
        ctx.config.cleaners = (ctx.config.cleaners || []).filter(c => c.name !== b.name);
        for (const d of (ctx.config.doors || [])) { if (d.cleaner === b.name) d.cleaner = ''; if (sameName(d.who, b.name)) d.who = ''; }
        // Cleans picked for this cleaner go back to the property's usual cleaner.
        const picks = ctx.config.assignments || {};
        for (const k of Object.keys(picks)) if (sameName(picks[k], b.name)) delete picks[k];
        ctx.saveConfig();
        return json(res, 200, { ok: true });
      }
      if (part === 'notifications' && req.method === 'POST') {
        const b = await readBody(req);
        ctx.config.notifications ||= {};
        if (b.enabled !== undefined) ctx.config.notifications.enabled = !!b.enabled;
        if (b.sameDayOnly !== undefined) ctx.config.notifications.sameDayOnly = !!b.sameDayOnly;
        if (b.includeLinenNotes !== undefined) ctx.config.notifications.includeLinenNotes = !!b.includeLinenNotes;
        if (b.hostDone !== undefined) ctx.config.notifications.hostDone = !!b.hostDone;
        if (b.hostLate !== undefined) ctx.config.notifications.hostLate = !!b.hostLate;
        if (b.replyTo !== undefined) {
          const rt = String(b.replyTo || '').trim();
          if (rt && !isValidEmail(rt)) {
            return json(res, 400, { error: 'Enter a valid Reply-To email address.' });
          }
          ctx.config.notifications.replyTo = rt;
        }
        ctx.saveConfig();
        return json(res, 200, { ok: true, notifications: { ...notificationSettings(ctx), usage: notificationUsageInfo(ctx), providers: providerStatus() } });
      }
      if (part === 'webhook' && req.method === 'POST') {
        const b = await readBody(req);
        ctx.config.webhook ||= {};
        if (b.on === false) { ctx.config.webhook = {} }
        else {
          if (!ctx.config.webhook.secret || b.regenerate) ctx.config.webhook.secret = newSecret();
          if (b.signed === true && !ctx.config.webhook.hmacSecret) ctx.config.webhook.hmacSecret = newSecret();
          if (b.signed === false) delete ctx.config.webhook.hmacSecret;
        }
        ctx.saveConfig();
        return json(res, 200, { ok: true, webhook: { on: !!ctx.config.webhook.secret,
          path: ctx.config.webhook.secret ? `/hooks/linen/${ctx.config.webhook.secret}` : null,
          signed: !!ctx.config.webhook.hmacSecret, hmacSecret: ctx.config.webhook.hmacSecret || null } });
      }
      if (part === 'connecteam' && req.method === 'POST') {
        const b = await readBody(req);
        ctx.config.connecteam ||= {};
        if (b.schedulerId !== undefined) ctx.config.connecteam.schedulerId = +b.schedulerId || 0;
        if (b.apiKey) ctx.config.connecteam.apiKey = String(b.apiKey);
        if (b.clearKey) delete ctx.config.connecteam.apiKey;
        if (b.userIdByDoor && typeof b.userIdByDoor === 'object') {
          const doorIds = new Set((ctx.config.doors || []).map(d => d.id));
          const clean = {};
          for (const [k, v] of Object.entries(b.userIdByDoor)) {
            if (!doorIds.has(k)) continue;
            const ids = (Array.isArray(v) ? v : String(v).split(/[\s,]+/))
              .map(x => Number(String(x).trim())).filter(n => Number.isInteger(n) && n > 0).slice(0, 20);
            if (ids.length) clean[k] = ids;
          }
          ctx.config.connecteam.userIdByDoor = clean;
        }
        if (b.autoSync !== undefined) ctx.config.connecteam.autoSync = !!b.autoSync;
        ctx.config.connecteam.timezone ||= ctx.config.timezone;
        ctx.saveConfig();
        return json(res, 200, { ok: true, integrations: integrationsState(ctx) });
      }
      if (part === 'integrations' && req.method === 'GET') {
        return json(res, 200, integrationsState(ctx));
      }
      if (part === 'zapier' && req.method === 'POST') {
        const b = await readBody(req);
        ctx.config.zapier ||= {};
        if (b.remove) { ctx.config.zapier = {}; delete ctx.store.zapierLog; ctx.saveStore(); }
        else {
          if (b.url !== undefined && String(b.url).trim()) {
            const v = await validateHookUrl(b.url);
            if (!v.ok) return json(res, 400, { error: v.error });
            ctx.config.zapier.url = v.url;
          }
          if (!ctx.config.zapier.url) return json(res, 400, { error: 'Paste the webhook link from Zapier first.' });
          if (b.on !== undefined) ctx.config.zapier.on = !!b.on;
          if (Array.isArray(b.events)) {
            const ev = b.events.filter(e => HOOK_EVENTS.includes(e));
            ctx.config.zapier.events = ev.length ? ev : HOOK_EVENTS.slice();
          }
          if (!ctx.config.zapier.secret || b.regenerate) ctx.config.zapier.secret = newSecret();
        }
        ctx.saveConfig();
        return json(res, 200, { ok: true, integrations: integrationsState(ctx, { revealSecret: !b.remove }) });
      }
      if (part === 'zapier/test' && req.method === 'POST') {
        const z = ctx.config.zapier || {};
        if (!z.url) return json(res, 400, { error: 'Save a webhook link first.' });
        const sample = allJobs(ctx).find(j => j.date >= today(ctx)) || null;
        const payload = hookPayload('test', { job: sample || {
          door: 'Sample property', doorId: 'sample', who: 'Sample cleaner', date: today(ctx), from: '11:00', to: '15:00', kind: 'standard',
        }, workspace: brandingFor(ctx).workspaceName, origin: originOf(req) });
        const r = await deliverHook(z, payload);
        logZapier(ctx.store, { event: 'test', property: payload.property, date: payload.date, ok: r.ok, status: r.status, error: r.error || null });
        ctx.saveStore();
        if (!r.ok) return json(res, 400, { error: `The test didn't go through: ${r.error}`, integrations: integrationsState(ctx) });
        return json(res, 200, { ok: true, integrations: integrationsState(ctx) });
      }
      if (part === 'general' && req.method === 'POST') {
        const b = await readBody(req);
        if (b.timezone !== undefined) {
          const tz = String(b.timezone || '').trim();
          if (!validTimezone(tz)) return json(res, 400, { error: 'That time zone was not recognised.' });
          // A guess from the browser never replaces a time zone the host picked.
          if (b.auto === true && tzSettled(ctx)) {
            return json(res, 200, { ok: true, timezone: tzOf(ctx), pollMinutes: ctx.config.pollMinutes, kept: true });
          }
          ctx.config.timezone = tz;
          if (b.auto !== true) ctx.config.timezoneChosen = true;
          else ctx.config.timezoneAuto = true;
        }
        if (b.pollMinutes) ctx.config.pollMinutes = Math.min(1440, Math.max(5, Math.round(+b.pollMinutes) || 30));
        ctx.saveConfig();
        return json(res, 200, { ok: true, timezone: ctx.config.timezone, pollMinutes: ctx.config.pollMinutes });
      }
      return json(res, 404, { error: 'not found' });
    }

    /* ---- Public share links ---- */
    if (url.pathname.startsWith('/s/')) {
      let tok = url.pathname.slice(3).replace(/\/$/, '');
      const wantsIcs = tok.endsWith('.ics');
      if (wantsIcs) tok = tok.slice(0, -4);
      const found = resolveShareToken(tok);
      if (!found) {
        if (wantsIcs) { res.writeHead(404, { 'Content-Type': 'text/plain; charset=utf-8' }); return res.end('That link is not recognised.') }
        return sendLinkNotFound(res, 'share');
      }
      if (wantsIcs) {
        res.writeHead(200, { 'Content-Type': 'text/calendar; charset=utf-8',
          'Content-Disposition': `inline; filename="${(found.share.name || 'cleaning').replace(/[^a-z0-9]+/gi, '-')}.ics"`,
          'Cache-Control': 'no-cache' });
        return res.end(shareIcs(found.ctx, found.share));
      }
      const file = join(HERE, '..', 'shared.html');
      if (!existsSync(file)) { res.writeHead(500); return res.end('shared.html missing') }
      res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8', 'Cache-Control': 'no-store' });
      return res.end('<!doctype html><html lang="en"><head><meta charset="utf-8">'
        + '<meta name="viewport" content="width=device-width,initial-scale=1,viewport-fit=cover">'
        + '<style>:root{color-scheme:light}body{margin:0;font:14px system-ui}img{max-width:100%}'
        + '[hidden]{display:none!important}</style>' + withScriptNonce(readFileSync(file, 'utf8'), nonce) + '</body></html>');
    }
    if (url.pathname.startsWith('/api/s/')) {
      const found = resolveShareToken(url.pathname.slice(7));
      if (!found) return json(res, 404, { error: 'That link is not recognised.' });
      const b = brandingFor(found.ctx);
      return json(res, 200, { name: found.share.name || 'Cleaning schedule', today: today(found.ctx),
        note: found.share.note || '',
        branding: { workspaceName: b.workspaceName, accentColor: b.accentColor },
        jobs: jobsForShare(found.ctx, found.share) });
    }
    if (url.pathname.startsWith('/api/shares')) {
      const auth = getAdminContext(req);
      if (!auth.ok) return json(res, auth.status, { error: auth.error, needLogin: HOSTED_MODE || !!ADMIN_PW });
      const { ctx } = auth;
      const part = url.pathname.slice('/api/shares'.length).replace(/^\//, '');
      ctx.config.shares ||= [];
      if (!part && req.method === 'GET') {
        const b = brandingFor(ctx);
        return json(res, 200, {
          origin: b.customDomain ? `https://${b.customDomain}` : originOf(req),
          shares: ctx.config.shares.map(s => ({ ...s, link: `/s/${s.token}` })),
        });
      }
      if (!canWriteWorkspace(ctx)) {
        return json(res, 403, { error: 'Viewers have read-only access in this workspace.' });
      }
      const b = await readBody(req);
      if (part === 'new' && req.method === 'POST') {
        const sh = { id: 'sh' + Date.now().toString(36), name: String(b.name || '').trim() || 'Shared schedule',
          token: newSecret(), properties: Array.isArray(b.properties) ? b.properties : [], note: '' };
        ctx.config.shares.push(sh); ctx.saveConfig();
        if (HOSTED_MODE) {
          analytics.recordActivity({ type: 'share_link_created', userId: ctx.workspaceId, email: ctx.workspaceOwner?.email || ctx.user?.email || '' });
        }
        return json(res, 200, { ok: true, share: { ...sh, link: `/s/${sh.token}` } });
      }
      if (part === 'update' && req.method === 'POST') {
        const sh = ctx.config.shares.find(x => x.id === b.id);
        if (!sh) return json(res, 404, { error: 'No such link.' });
        if (b.name !== undefined) sh.name = String(b.name).trim() || sh.name;
        if (b.properties !== undefined) sh.properties = Array.isArray(b.properties) ? b.properties : [];
        if (b.note !== undefined) sh.note = String(b.note).slice(0, 280);
        if (b.regenerate) sh.token = newSecret();
        ctx.saveConfig();
        return json(res, 200, { ok: true, share: { ...sh, link: `/s/${sh.token}` } });
      }
      if (part === 'delete' && req.method === 'POST') {
        ctx.config.shares = ctx.config.shares.filter(x => x.id !== b.id); ctx.saveConfig();
        return json(res, 200, { ok: true });
      }
      return json(res, 404, { error: 'not found' });
    }

    /* ---- Cleaner phone view (capability URL) ---- */
    if (url.pathname.startsWith('/c/')) {
      let ctok = url.pathname.slice(3).replace(/\/$/, '');
      const wantsIcs = ctok.endsWith('.ics');
      if (wantsIcs) ctok = ctok.slice(0, -4);
      const found = resolveCleanerToken(ctok);
      if (!found) {
        if (wantsIcs) { res.writeHead(404, { 'Content-Type': 'text/plain; charset=utf-8' }); return res.end('That link is not recognised.') }
        return sendLinkNotFound(res, 'cleaner');
      }
      if (wantsIcs) {
        res.writeHead(200, { 'Content-Type': 'text/calendar; charset=utf-8',
          'Content-Disposition': 'inline; filename="my-cleanings.ics"', 'Cache-Control': 'no-cache' });
        return res.end(cleanerIcs(found.ctx, found.cleaner, `${originOf(req)}/c/${ctok}`));
      }
      const file = join(HERE, '..', 'cleaner.html');
      if (!existsSync(file)) { res.writeHead(500); return res.end('cleaner.html missing') }
      res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8', 'Cache-Control': 'no-store' });
      return res.end('<!doctype html><html lang="en"><head><meta charset="utf-8">'
        + '<meta name="viewport" content="width=device-width,initial-scale=1,viewport-fit=cover">'
        + '<style>:root{color-scheme:light}body{margin:0;font:14px system-ui}img{max-width:100%}'
        + '[hidden]{display:none!important}</style>' + withScriptNonce(readFileSync(file, 'utf8'), nonce) + '</body></html>');
    }
    if (url.pathname.startsWith('/api/c/')) {
      const [, , , tok, action] = url.pathname.split('/');
      const found = resolveCleanerToken(tok);
      if (!found) return json(res, 404, { error: 'unknown link' });
      const { ctx, cleaner: c } = found;
      if (!action && req.method === 'GET') {
        const b = brandingFor(ctx);
        const completions = ctx.store.completions || {};
        const doorMap = new Map((ctx.config.doors || []).map(d => [d.id, d]));
        /* The host's Cleaners page shows whether this link was ever opened. */
        const nowIso = new Date().toISOString();
        if (!c.firstSeenAt) { c.firstSeenAt = nowIso; c.lastSeenAt = nowIso; ctx.saveConfig(); }
        else if (Date.now() - Date.parse(c.lastSeenAt || 0) > 60 * 60 * 1000) { c.lastSeenAt = nowIso; ctx.saveConfig(); }
        const jobs = jobsForCleaner(ctx, c.name, 13).map(j => ({
          ...j,
          address: doorMap.get(j.doorId)?.address || '',
          access: doorMap.get(j.doorId)?.access || '',
          checklist: normalizeChecklist(doorMap.get(j.doorId)?.checklist),
          // Kept whole: the cleaner page edits completions in place and must
          // resubmit the existing photo. This list covers today plus the next 13 days.
          completion: completions[j.id] || null,
          startedAt: (ctx.store.starts || {})[j.id]?.startedAt || null,
        }));
        const phone = normalizePhone(c.phone || '');
        const sms = {
          required: HOSTED_MODE,
          hostEnabled: hostSmsEnabledFor(c),
          hasPhone: Boolean(phone),
          phoneLast4: phone ? phone.slice(-4) : '',
          optedIn: Boolean(phone) && cleanerSmsOptedIn(c) && Boolean(c.smsSelfOptIn || !HOSTED_MODE),
          stoppedByReply: Boolean(phone && (c.smsOptOut || smsOptOutStore.isOptedOut(phone))),
          fromNumber: process.env.TWILIO_FROM_NUMBER || '',
          consentText: SMS_CONSENT_TEXT,
          programUrl: '/sms',
        };
        return json(res, 200, { cleaner: { name: c.name }, today: today(ctx), sms, calendarPath: `/c/${c.token}.ics`,
          branding: { workspaceName: b.workspaceName, accentColor: b.accentColor },
          jobs,
          doors: (ctx.config.doors || []).filter(d => (sameName(d.cleaner || d.who, c.name) || jobs.some(j => j.doorId === d.id)) && !pausedDoorIds(ctx).has(d.id))
            .map(d => ({
              id: d.id,
              name: d.name,
              address: d.address || '',
              checklist: normalizeChecklist(d.checklist),
              linen: (ctx.store.doors[d.id] || {}).linen || null,
            })) });
      }
      if (action === 'sms' && req.method === 'POST') {
        const b = await readBody(req);
        const phone = normalizePhone(c.phone || '');
        if (b.optIn === true) {
          if (!phone) return json(res, 400, { error: 'Your host has not added a mobile number for you yet.' });
          /* Alerts are only sent on channels the host turned on for this
             cleaner, so an opt-in (and its confirmation text) would promise
             texts that never come. */
          if (!hostSmsEnabledFor(c)) return json(res, 409, { error: "Your host hasn't turned on text alerts for you yet.", hostEnabled: false });
          if (b.agree !== true) return json(res, 400, { error: 'Tick the box to agree to receive text alerts first.' });
          const alreadyOptedIn = Boolean(c.smsSelfOptIn) && normalizePhone(c.smsSelfOptInPhone || '') === phone;
          c.smsSelfOptIn = true;
          c.smsSelfOptInPhone = phone;
          c.smsSelfOptInAt = new Date().toISOString();
          c.smsSelfOptInText = SMS_CONSENT_TEXT;
          c.smsSelfOptInIp = String(req.headers['x-forwarded-for'] || req.socket.remoteAddress || '').split(',')[0].trim().slice(0, 64);
          ctx.saveConfig();
          log(`sms: ${c.name} opted in to text alerts (…${phone.slice(-4)})`);
          const stopped = c.smsOptOut || smsOptOutStore.isOptedOut(phone);
          /* One confirmation per number per day, never on a repeat opt-in, and
             only within the workspace's SMS quota (counted like any alert).
             The timestamp is saved, so toggling off/on cannot re-send it. */
          const usage = notificationUsageInfo(ctx);
          const withinQuota = usage.smsLimit === null || (usage.smsLimit > 0 && usage.smsUsed < usage.smsLimit);
          const lastAt = c.smsConfirmPhone === phone ? Date.parse(c.smsConfirmSentAt || '') : NaN;
          const cooledDown = !Number.isFinite(lastAt) || Date.now() - lastAt > 24 * 60 * 60 * 1000;
          let confirmation = null;
          if (!alreadyOptedIn && !stopped && withinQuota && cooledDown && providerStatus().smsConfigured) {
            c.smsConfirmSentAt = new Date().toISOString();
            c.smsConfirmPhone = phone;
            ctx.saveConfig();
            const brandName = brandingFor(ctx).workspaceName || 'Turn Board';
            const text = `Turn Board: You're signed up for turnover alerts from ${String(brandName).slice(0, 40)}. `
              + 'Msg frequency varies. Msg & data rates may apply. Reply HELP for help, STOP to opt out.';
            confirmation = await sendSms({ to: phone, body: text }, { dryRun: DRY, isPhoneOptedOut: (p) => smsOptOutStore.isOptedOut(p) })
              .catch(e => ({ ok: false, error: e.message }));
            if (confirmation?.ok && confirmation.status !== 'preview') { incrementUsage(ctx, 'sms'); ctx.saveStore(); }
          }
          return json(res, 200, { ok: true, optedIn: true, stoppedByReply: Boolean(stopped), confirmation });
        }
        if (b.optIn === false) {
          c.smsSelfOptIn = false;
          c.smsSelfOptOutAt = new Date().toISOString();
          ctx.saveConfig();
          log(`sms: ${c.name} turned off text alerts from their link`);
          return json(res, 200, { ok: true, optedIn: false });
        }
        return json(res, 400, { error: 'Send optIn: true or false.' });
      }
      if (action === 'linen' && req.method === 'POST') {
        const b = await readBody(req);
        const door = resolveDoor(ctx, b.doorId);
        if (!door) return json(res, 404, { error: 'unknown door' });
        if (!worksDoor(ctx, door, c)) return json(res, 403, { error: 'not your door' });
        const status = normaliseStatus(b.status);
        if (!status) return json(res, 400, { error: 'bad status', accepted: LINEN_STATUSES });
        return json(res, 200, { ok: true, linen: setLinen(ctx, door, { ...b, status, by: c.name, via: 'phone' }) });
      }
      /* The cleaner says they've begun a clean, so the host can see it's under way.
         Only for today's cleanings or earlier ones; started: false takes it back. */
      if (action === 'start' && req.method === 'POST') {
        const b = await readBody(req);
        const door = resolveDoor(ctx, b.doorId);
        if (!door) return json(res, 404, { error: 'unknown door' });
        if (!worksDoor(ctx, door, c)) return json(res, 403, { error: 'not your door' });
        const jobId = String(b.jobId || '').trim().slice(0, 120);
        if (!jobId) return json(res, 400, { error: 'Missing turnover job ID.' });
        ctx.store.starts ||= {};
        const existing = Object.hasOwn(ctx.store.starts, jobId) ? ctx.store.starts[jobId] : null;
        if (b.started === false) {
          if (!existing) return json(res, 200, { ok: true, start: null });
          if (existing.doorId !== door.id) return json(res, 403, { error: 'not your cleaning' });
          delete ctx.store.starts[jobId];
          ctx.saveStore();
          return json(res, 200, { ok: true, start: null });
        }
        const job = jobsFor(door, null, ctx).find(j => j.id === jobId && j.doorId === door.id);
        if (!job) return json(res, 403, { error: 'not your cleaning' });
        if (job.date > today(ctx)) return json(res, 400, { error: 'You can start this clean on the day.' });
        if (existing) return json(res, 200, { ok: true, start: existing });
        const start = { jobId, doorId: door.id, date: job.date, cleanerName: c.name, startedAt: new Date().toISOString() };
        ctx.store.starts[jobId] = start;
        // Old starts are no use once the day has passed; keep the newest 300.
        const keys = Object.keys(ctx.store.starts);
        if (keys.length > 300) for (const k of keys.slice(0, keys.length - 300)) delete ctx.store.starts[k];
        ctx.saveStore();
        log(`start: ${door.name} (${job.date}) started by ${c.name}`);
        return json(res, 200, { ok: true, start });
      }
      if (action === 'complete' && req.method === 'POST') {
        const b = await readBody(req);
        const door = resolveDoor(ctx, b.doorId);
        if (!door) return json(res, 404, { error: 'unknown door' });
        if (!worksDoor(ctx, door, c)) return json(res, 403, { error: 'not your door' });
        const jobId = String(b.jobId || '').trim().slice(0, 120);
        if (!jobId) return json(res, 400, { error: 'Missing turnover job ID.' });
        ctx.store.completions ||= {};
        // The job must be one of this property's cleanings, and an undo may only touch
        // a completion recorded for this property.
        const existing = Object.hasOwn(ctx.store.completions, jobId) ? ctx.store.completions[jobId] : null;
        const isJob = jobsFor(door, null, ctx).some(j => j.id === jobId && j.doorId === door.id);
        if (b.completed === false) {
          if (!existing) return json(res, 200, { ok: true, completion: null });
          if (existing.doorId !== door.id) return json(res, 403, { error: 'not your cleaning' });
        } else if (!isJob) return json(res, 403, { error: 'not your cleaning' });
        if (b.completed === false) {
          delete ctx.store.completions[jobId];
          ctx.saveStore();
          if (HOSTED_MODE && isSqlConfigured()) {
            deleteCompletionBestEffort(ctx, jobId);
          }
          return json(res, 200, { ok: true, completion: null });
        }
        const rawChecklist = Array.isArray(b.checklist) ? b.checklist : [];
        const cleanChecklist = rawChecklist.slice(0, 25).map(item => ({
          label: String(typeof item === 'string' ? item : item?.label || '').trim().slice(0, 120),
          done: typeof item === 'string' ? true : Boolean(item?.done),
        })).filter(i => i.label);
        const note = String(b.note || '').trim().slice(0, 500);
        const rawPhoto = String(b.photoDataUrl || '').trim();
        if (rawPhoto) {
          if (rawPhoto.length > 350000 || !/^data:image\/(jpeg|png|webp);base64,[A-Za-z0-9+/=]+$/.test(rawPhoto)) {
            return json(res, 400, { error: 'Photo must be a JPEG, PNG, or WebP image under 350KB.' });
          }
        }
        const completion = {
          jobId,
          doorId: door.id,
          doorName: door.name,
          date: String(b.date || today(ctx)).slice(0, 10),
          cleanerName: c.name,
          checklist: cleanChecklist,
          note,
          photoDataUrl: rawPhoto,
          completedAt: new Date().toISOString(),
        };
        const firstTime = !ctx.store.completions[jobId];
        ctx.store.completions[jobId] = completion;
        ctx.saveStore();
        recordCompletionBestEffort(ctx, completion);
        log(`completion: ${door.name} (${completion.date}) marked done by ${c.name}`);
        const hostNote = firstTime ? await notifyHostDone(ctx, completion, { origin: originOf(req) }).catch(e => ({ ok: false, error: e.message })) : null;
        return json(res, 200, { ok: true, completion, hostNotified: !!(hostNote && hostNote.ok && hostNote.status === 'sent') });
      }
      return json(res, 404, { error: 'not found' });
    }

    /* ---- Inbound linen webhook ---- */
    if (url.pathname.startsWith('/hooks/linen') && req.method === 'POST') {
      const raw = await readRaw(req);
      const given = url.pathname.slice('/hooks/linen'.length).replace(/^\//, '')
        || req.headers['x-hook-secret'] || '';
      let ctx = null;
      if (HOSTED_MODE) {
        ctx = tenantMgr.findTenantByWebhookSecret(given);
        if (!ctx) return json(res, 401, { error: 'bad or missing secret' });
      } else {
        ctx = singleCtx;
        const want = ctx.config.webhook?.secret || '';
        const okSecret = want && given.length === want.length
          && timingSafeEqual(Buffer.from(given), Buffer.from(want));
        if (!okSecret) { logHook(ctx, { ok: false, reason: 'bad secret', bytes: raw.length }); return json(res, 401, { error: 'bad or missing secret' }) }
      }
      const wh = ctx.config.webhook || {};
      if (wh.hmacSecret) {
        const sent = String(req.headers['x-hook-signature'] || '').replace(/^sha256=/, '');
        const calc = createHmac('sha256', wh.hmacSecret).update(raw).digest('hex');
        if (sent.length !== calc.length || !timingSafeEqual(Buffer.from(sent), Buffer.from(calc))) {
          logHook(ctx, { ok: false, reason: 'bad signature', bytes: raw.length });
          return json(res, 401, { error: 'bad signature' });
        }
      }
      let b; try { b = JSON.parse(raw || '{}') } catch { logHook(ctx, { ok: false, reason: 'bad json', bytes: raw.length }); return json(res, 400, { error: 'body is not JSON' }) }
      const ref = b.doorId ?? b.door ?? b.property ?? b.propertyId ?? b.listing ?? b.unit;
      const door = resolveDoor(ctx, ref);
      if (!door) { logHook(ctx, { ok: false, reason: 'unknown door', ref: String(ref ?? ''), bytes: raw.length });
        return json(res, 404, { error: 'unknown door', got: ref ?? null,
          known: (ctx.config.doors || []).map(d => ({ id: d.id, name: d.name, externalId: d.externalId || null })) }) }
      const status = normaliseStatus(b.status ?? b.state ?? b.linenStatus);
      if (!status) { logHook(ctx, { ok: false, reason: 'bad status', door: door.name, got: String(b.status ?? b.state ?? ''), bytes: raw.length });
        return json(res, 400, { error: 'bad status', got: b.status ?? b.state ?? null,
          accepted: LINEN_STATUSES, aliases: Object.keys(LINEN_ALIASES) }) }
      const linen = setLinen(ctx, door, { status,
        where: b.where ?? b.location ?? b.laundromat ?? '',
        note:  b.note ?? b.notes ?? b.comment ?? '',
        by:    b.by ?? b.user ?? b.cleaner ?? 'webhook', via: 'webhook' });
      logHook(ctx, { ok: true, door: door.name, status, by: linen.by, bytes: raw.length });
      log(`webhook: ${door.name} linen -> ${status} (by ${linen.by})`);
      return json(res, 200, { ok: true, door: { id: door.id, name: door.name }, linen });
    }

    /* ---- Public SMS program page (/sms) — proof of opt-in flow for carriers ---- */
    if ((url.pathname === '/sms' || url.pathname === '/sms/') && req.method === 'GET') {
      res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8', 'Cache-Control': 'public, max-age=300' });
      return res.end(renderSmsProgramHtml({
        fromNumber: process.env.TWILIO_FROM_NUMBER || '',
        supportEmail: process.env.SUPPORT_EMAIL || '',
        nonce,
      }));
    }

    /* ---- Public Legal Pages (/privacy, /terms) ---- */
    if ((url.pathname === '/privacy' || url.pathname === '/privacy/') && req.method === 'GET') {
      res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8', 'Cache-Control': 'public, max-age=300' });
      return res.end(renderPrivacyHtml({ nonce }));
    }
    if ((url.pathname === '/terms' || url.pathname === '/terms/') && req.method === 'GET') {
      res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8', 'Cache-Control': 'public, max-age=300' });
      return res.end(renderTermsHtml({ nonce }));
    }

    /* ---- sitemap.xml & robots.txt ---- */
    if (url.pathname === '/sitemap.xml' && req.method === 'GET') {
      const origin = originOf(req);
      const xml = `<?xml version="1.0" encoding="UTF-8"?>\n<urlset xmlns="http://www.sitemaps.org/schemas/sitemap/0.9">\n  <url><loc>${origin}/</loc><changefreq>weekly</changefreq><priority>1.0</priority></url>\n  <url><loc>${origin}/how-it-works</loc><changefreq>monthly</changefreq><priority>0.8</priority></url>\n  <url><loc>${origin}/pricing</loc><changefreq>monthly</changefreq><priority>0.8</priority></url>\n  <url><loc>${origin}/faq</loc><changefreq>monthly</changefreq><priority>0.6</priority></url>\n  <url><loc>${origin}/privacy</loc><changefreq>monthly</changefreq><priority>0.3</priority></url>\n  <url><loc>${origin}/terms</loc><changefreq>monthly</changefreq><priority>0.3</priority></url>\n</urlset>`;
      res.writeHead(200, { 'Content-Type': 'application/xml; charset=utf-8', 'Cache-Control': 'public, max-age=86400' });
      return res.end(xml);
    }
    if (url.pathname === '/robots.txt' && req.method === 'GET') {
      const origin = originOf(req);
      res.writeHead(200, { 'Content-Type': 'text/plain; charset=utf-8', 'Cache-Control': 'public, max-age=86400' });
      return res.end(`User-agent: *\nAllow: /\nDisallow: /api/\nSitemap: ${origin}/sitemap.xml\n`);
    }

    /* ---- UI files (strict explicit allowlist — never serve server/, data, or dotfiles) ---- */
    if (req.method === 'GET' && !url.pathname.startsWith('/api/')) {
      // The public sample board is gone; old links land on the home page.
      if (url.pathname === '/demo' || url.pathname === '/demo/') { res.writeHead(301, { Location: '/' }); return res.end(); }
      const isSpaRoute = url.pathname === '/'
        || SITE_PAGE_PATHS.has(url.pathname.replace(/\/+$/, ''))
        || url.pathname === '/login' || url.pathname === '/signup' || url.pathname === '/reset'
        || url.pathname === '/verify' || url.pathname.startsWith('/invite/');
      const rel = isSpaRoute ? 'index.html' : url.pathname.replace(/^\/+/, '');
      if (PUBLIC_STATIC_FILES.has(rel)) {
        const file = join(HERE, '..', rel);
        if (existsSync(file) && statSync(file).isFile()) {
          const ext = file.slice(file.lastIndexOf('.'));
          const type = { '.html': 'text/html; charset=utf-8', '.js': 'text/javascript; charset=utf-8', '.ico': 'image/x-icon', '.json': 'application/json', '.svg': 'image/svg+xml', '.png': 'image/png', '.jpg': 'image/jpeg', '.mp4': 'video/mp4' }[ext] || 'application/octet-stream';
          let body = readFileSync(file);
          if (rel === 'sw.js') {
            body = Buffer.from(body.toString('utf8').replace('__BUILD__', BUILD_STAMP));
            res.writeHead(200, { 'Content-Type': type, 'Cache-Control': 'no-cache' });
            return res.end(body);
          }
          if (rel === 'index.html') {
            const src = body.toString('utf8');
            const analyticsTag = isAdminOrInternalRequest(req) ? '' : analyticsHeadSnippet(nonce);
            const html = '<!doctype html><html lang="en"><head><meta charset="utf-8">'
              + '<meta name="viewport" content="width=device-width,initial-scale=1,viewport-fit=cover">'
              + '<style>:root{color-scheme:light}body{margin:0;font:14px system-ui}'
              + 'img{max-width:100%}[hidden]{display:none!important}</style>'
              + analyticsTag
              + src.replace('<script>', `<script nonce="${nonce}">`) + '</body></html>';
            res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8' });
            return res.end(html);
          }
          const cache = IMMUTABLE_EXTS.has(ext) ? 'public, max-age=31536000, immutable'
            : (rel === 'manifest.json' ? 'public, max-age=86400' : 'public, max-age=3600');
          if (ext === '.mp4') {
            // Safari only plays video when the server answers byte-range requests.
            const size = body.length;
            const m = /^bytes=(\d*)-(\d*)$/.exec(req.headers.range || '');
            if (m && (m[1] || m[2])) {
              let start = m[1] ? +m[1] : Math.max(0, size - +m[2]);
              const end = m[1] && m[2] ? Math.min(+m[2], size - 1) : size - 1;
              if (!m[1] && !+m[2]) start = size;
              if (start > end || start >= size) {
                res.writeHead(416, { 'Content-Range': `bytes */${size}`, 'Accept-Ranges': 'bytes' });
                return res.end();
              }
              res.writeHead(206, { 'Content-Type': type, 'Cache-Control': cache, 'Accept-Ranges': 'bytes',
                'Content-Range': `bytes ${start}-${end}/${size}`, 'Content-Length': end - start + 1 });
              return res.end(body.subarray(start, end + 1));
            }
            res.writeHead(200, { 'Content-Type': type, 'Cache-Control': cache, 'Accept-Ranges': 'bytes', 'Content-Length': size });
            return res.end(body);
          }
          res.writeHead(200, { 'Content-Type': type, 'Cache-Control': cache });
          return res.end(body);
        }
      }
    }
    /* ---- Branded 404 page ---- */
    if (req.headers.accept?.includes('text/html')) {
      const html404 = `<!doctype html><html lang="en"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"><title>Page not found — Turn Board</title>
<link rel="preconnect" href="https://fonts.googleapis.com"><link rel="preconnect" href="https://fonts.gstatic.com" crossorigin>
<link rel="stylesheet" href="https://fonts.googleapis.com/css2?family=Inter:wght@400;600;700&subset=latin&display=swap">
<style>*{margin:0;box-sizing:border-box}body{font-family:'Inter',system-ui,sans-serif;background:#f5f5f3;color:#1a1a1a;min-height:100vh;display:flex;align-items:center;justify-content:center;padding:24px}
.wrap{text-align:center;max-width:480px}.code{font-size:96px;font-weight:800;color:#2563eb;line-height:1;margin-bottom:16px;letter-spacing:-.04em}
h1{font-size:22px;font-weight:700;margin-bottom:12px}p{font-size:15px;color:#666;line-height:1.65;margin-bottom:28px}
a.btn{display:inline-block;padding:12px 28px;background:#2563eb;color:#fff;border-radius:999px;text-decoration:none;font-weight:600;font-size:15px;transition:background .15s}
a.btn:hover{background:#1b6fc0}.sub{font-size:13px;color:#6b6b6b;margin-top:20px}</style></head>
<body><div class="wrap"><div class="code">404</div><h1>This page doesn't exist</h1><p>The link you followed may be broken, or the page may have been removed. Let's get you back on track.</p>
<a href="/" class="btn">Back to Turn Board</a><p class="sub">Turn Board · Short-term rental turnover scheduling</p></div></body></html>`;
      res.writeHead(404, { 'Content-Type': 'text/html; charset=utf-8' });
      return res.end(html404);
    }
    json(res, 404, { error: 'not found' });
  } catch (e) {
    if (e instanceof HttpError) return json(res, e.status, { error: e.message });
    // Internal errors are logged, not shown: their text can describe the server's insides.
    log('request error:', req.method, String(req.url || '').split('?')[0], e?.stack || e);
    json(res, 500, { error: 'Something went wrong on our side. Please try again.' });
  }
});

/* ---------- boot ---------- */
const every = Math.min(1440, Math.max(5, Math.round(+((!HOSTED_MODE && singleCtx?.config?.pollMinutes) || 30)) || 30)) * 60000;
if (has('--once')) {
  await pollAll();
  if (!HOSTED_MODE && singleCtx.config.connecteam && (singleCtx.config.connecteam.apiKey || DRY)) {
    console.log(JSON.stringify(await syncConnecteam(), null, 2));
  }
  process.exit(0);
} else {
  server.requestTimeout = 30_000;
  server.headersTimeout = 15_000;
  server.listen(PORT, '0.0.0.0', () => {
    if (HOSTED_MODE) {
      log(`turn-board (HOSTED multi-tenant) on port ${PORT} — ${tenantMgr.listUserIds().length} account(s), free tier limit: ${FREE_PROPERTY_LIMIT} property`);
      log(`tenant data in ${tenantMgr.tenantsRoot}`);
      if (!process.env.SESSION_SECRET) {
        log('WARNING: SESSION_SECRET is not set — sessions will reset on restart. Set a persistent SESSION_SECRET in production.');
      }
    } else {
      const n = (singleCtx.config.doors || []).length;
      log(`turn-board on port ${PORT} — ${n} propert${n === 1 ? 'y' : 'ies'}, checking every ${singleCtx.config.pollMinutes || 30}m${DRY ? ' (dry run)' : ''}`);
      log(`data in ${DATA_DIR}`);
      if (OPEN_SETUP) log('WARNING: --open-setup — anyone who can reach this can change its settings');
      else if (ADMIN_PW) log('settings need the password in ADMIN_PASSWORD');
      else log('settings open on this computer only — set ADMIN_PASSWORD or HOSTED_MODE=true before hosting');
    }
  });
  await pollAll(fetch, { scheduled: true });
  setInterval(() => pollAll(fetch, { scheduled: true }).catch(e => log('poll error', e.message)), every);
  if (HOSTED_MODE) {
    // Periodic automated workspace snapshots every 6 hours (never runs on startup).
    setInterval(() => {
      for (const userId of tenantMgr.listUserIds()) {
        try {
          const ctx = tenantMgr.getTenant(userId);
          if (!(ctx.config.doors || []).length) continue;
          const snapshot = buildWorkspaceSnapshot(ctx, { includePhotos: false });
          tenantMgr.createLocalBackup(userId, 'auto', snapshot);
          if (isSqlConfigured()) {
            createBackupInSql({ workspaceId: userId, trigger: 'auto', snapshotJson: snapshot })
              .catch(e => log('auto backup sql warning:', e.message));
          }
        } catch (e) {
          log('auto backup warning:', e.message);
        }
      }
    }, 6 * 60 * 60 * 1000);
  }
  if (!HOSTED_MODE) {
    // Read the switch on every tick, so turning automatic sending on or off on the
    // Integrations page takes effect without a restart.
    setInterval(() => {
      const ct = singleCtx.config.connecteam || {};
      if (!ct.autoSync || !(ct.apiKey || DRY)) return;
      syncConnecteam().catch(e => log('sync error', e.message));
    }, every);
  }
}

export { pollAll, pollDoor, allJobs, syncConnecteam, notifyForJob, checkLateCleans };
