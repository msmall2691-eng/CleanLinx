/* Simple, private visit & product analytics for the site owner.
   - No cookies, and no IP address or user agent is ever written to disk.
   - A visitor is counted once a day using a hash of IP + browser + a random
     salt that only lives in memory and changes every day, so visitors can't
     be followed from one day to the next.
   - Daily totals, funnel event counts, owner-marked internal emails, and the
     most recent 200 account milestones are saved in DATA_DIR/analytics.json
     (daily totals kept for 90 days). */
import { createHash, randomBytes } from 'node:crypto';
import { existsSync, readFileSync, writeFileSync, renameSync } from 'node:fs';
import { join } from 'node:path';

const KEEP_DAYS = 90;
const KEEP_ACTIVITY = 200;
const BOT_RE = /bot|crawl|spider|slurp|preview|facebookexternalhit|embedly|curl|wget|python-requests|httpclient|headless|lighthouse|pingdom|uptime|monitor|^node$|undici|axios|okhttp|go-http-client|java\//i;

export function createAnalytics({ dataDir, timezone = 'America/New_York', now = () => new Date() }) {
  const file = join(dataDir, 'analytics.json');
  let doc = { days: {}, lastSeen: {}, internalEmails: [], activity: [] };
  try {
    if (existsSync(file)) {
      const parsed = JSON.parse(readFileSync(file, 'utf8'));
      doc = {
        days: {},
        lastSeen: {},
        internalEmails: [],
        activity: [],
        ...parsed,
      };
      if (!Array.isArray(doc.internalEmails)) doc.internalEmails = [];
      if (!Array.isArray(doc.activity)) doc.activity = [];
    }
  } catch { /* start fresh */ }

  const dayFmt = new Intl.DateTimeFormat('en-CA', { timeZone: timezone, year: 'numeric', month: '2-digit', day: '2-digit' });
  const today = () => dayFmt.format(now());
  let saltDay = '', salt = '', seen = new Map(), seenEvents = new Map();
  const MAX_VIEWS_PER_VISITOR = 300; // a day; stops one script from inflating the totals
  const MAX_EVENTS_PER_VISITOR = 120;
  let timer = null;

  function save() {
    timer = null;
    const days = Object.keys(doc.days).sort();
    for (const d of days.slice(0, Math.max(0, days.length - KEEP_DAYS))) delete doc.days[d];
    if (doc.activity.length > KEEP_ACTIVITY) doc.activity = doc.activity.slice(0, KEEP_ACTIVITY);
    try {
      const tmp = file + '.tmp';
      writeFileSync(tmp, JSON.stringify(doc));
      renameSync(tmp, file);
    } catch { /* counts are best-effort */ }
  }
  const saveSoon = () => { if (!timer) { timer = setTimeout(save, 5000); timer.unref?.(); } };

  function dayDoc(d) {
    const day = (doc.days[d] ??= { views: 0, visitors: 0, pages: {}, refs: {}, events: {}, devices: {}, countries: {}, browsers: {}, os: {}, campaigns: {}, hours: {} });
    if (!day.events || typeof day.events !== 'object') day.events = {};
    if (!day.devices || typeof day.devices !== 'object') day.devices = {};
    if (!day.countries || typeof day.countries !== 'object') day.countries = {};
    if (!day.browsers || typeof day.browsers !== 'object') day.browsers = {};
    if (!day.os || typeof day.os !== 'object') day.os = {};
    if (!day.campaigns || typeof day.campaigns !== 'object') day.campaigns = {};
    if (!day.hours || typeof day.hours !== 'object') day.hours = {};
    return day;
  }

  const hourFmt = new Intl.DateTimeFormat('en-GB', { timeZone: timezone, hour: '2-digit', hour12: false });
  const currentHour = () => {
    const h = hourFmt.format(now()).slice(0, 2);
    return h === '24' ? '00' : h;
  };

  function deviceClass(ua) {
    if (/ipad|tablet|playbook|silk|(android(?!.*mobi))/i.test(ua)) return 'Tablet';
    if (/mobile|iphone|ipod|android|blackberry|iemobile|opera mini/i.test(ua)) return 'Mobile';
    return 'Desktop';
  }

  function browserClass(ua) {
    if (/edg\//i.test(ua)) return 'Edge';
    if (/opr\/|opera/i.test(ua)) return 'Opera';
    if (/firefox|fxios/i.test(ua)) return 'Firefox';
    if (/crios|chrome/i.test(ua)) return 'Chrome';
    if (/safari/i.test(ua)) return 'Safari';
    return 'Other';
  }

  function osClass(ua) {
    if (/iphone|ipad|ipod/i.test(ua)) return 'iOS';
    if (/android/i.test(ua)) return 'Android';
    if (/mac os x|macintosh/i.test(ua)) return 'macOS';
    if (/windows/i.test(ua)) return 'Windows';
    if (/linux/i.test(ua)) return 'Linux';
    return 'Other';
  }

  function countryCode(req) {
    const raw = String(
      req.headers['cf-ipcountry']
      || req.headers['x-vercel-ip-country']
      || req.headers['x-country-code']
      || req.headers['fly-client-country']
      || ''
    ).trim().toUpperCase();
    return /^[A-Z]{2}$/.test(raw) && raw !== 'XX' && raw !== 'T1' ? raw : '';
  }

  function visitorHash(req, d) {
    const ua = String(req.headers['user-agent'] || '');
    if (!ua || BOT_RE.test(ua)) return null;
    if (req.headers['purpose'] === 'prefetch' || req.headers['sec-purpose']?.includes('prefetch')) return null;
    if (d !== saltDay) { saltDay = d; salt = randomBytes(16).toString('hex'); seen = new Map(); seenEvents = new Map(); }
    const ip = String(req.headers['x-forwarded-for'] || req.socket?.remoteAddress || '').split(',')[0].trim();
    return createHash('sha256').update(salt + '|' + ip + '|' + ua).digest('hex').slice(0, 24);
  }

  /** Count one page view. `page` is a label such as "/pricing" or "cleaner page";
      `referrer` is the page the visitor came from, as the browser reported it. */
  function recordVisit(req, page, referrer = '', utm = '') {
    const d = today();
    const id = visitorHash(req, d);
    if (!id) return;
    const n = seen.get(id) || 0;
    if (n >= MAX_VIEWS_PER_VISITOR) return;
    seen.set(id, n + 1);
    const day = dayDoc(d);
    day.views++;
    const hr = currentHour();
    day.hours[hr] = (day.hours[hr] || 0) + 1;
    if (!n) {
      day.visitors++;
      const ua = String(req.headers['user-agent'] || '');
      const dev = deviceClass(ua);
      day.devices[dev] = (day.devices[dev] || 0) + 1;
      const br = browserClass(ua);
      day.browsers[br] = (day.browsers[br] || 0) + 1;
      const os = osClass(ua);
      day.os[os] = (day.os[os] || 0) + 1;
      const cc = countryCode(req);
      if (cc) day.countries[cc] = (day.countries[cc] || 0) + 1;
    }
    const cleanUtm = String(utm || '').replace(/[^a-zA-Z0-9._:/-]/g, '').slice(0, 60);
    if (cleanUtm) day.campaigns[cleanUtm] = (day.campaigns[cleanUtm] || 0) + 1;
    const label = String(page).slice(0, 40);
    day.pages[label] = (day.pages[label] || 0) + 1;
    let ref = '';
    try {
      const r = new URL(String(referrer || ''));
      const host = String(req.headers.host || '').split(':')[0];
      if (r.hostname && r.hostname !== host) ref = r.hostname.replace(/^www\./, '').slice(0, 60);
    } catch { /* no referrer */ }
    if (ref) day.refs[ref] = (day.refs[ref] || 0) + 1;
    saveSoon();
  }

  /** Count one anonymous funnel event (e.g. "signup_opened", "tour_played"). */
  function recordEvent(req, name) {
    const label = String(name || '').trim().slice(0, 40);
    if (!label) return;
    const d = today();
    const id = visitorHash(req, d);
    if (!id) return;
    const n = seenEvents.get(id) || 0;
    if (n >= MAX_EVENTS_PER_VISITOR) return;
    seenEvents.set(id, n + 1);
    const day = dayDoc(d);
    day.events[label] = (day.events[label] || 0) + 1;
    saveSoon();
  }

  /** Record a notable account milestone (e.g. signup, property added, upgraded). */
  function recordActivity({ type, userId = null, email = '', detail = '' } = {}) {
    const t = String(type || '').trim().slice(0, 40);
    if (!t) return;
    const d = today();
    const day = dayDoc(d);
    day.events[t] = (day.events[t] || 0) + 1;
    doc.activity.unshift({
      at: now().toISOString(),
      type: t,
      ...(userId ? { userId: String(userId).slice(0, 40) } : {}),
      ...(email ? { email: String(email).trim().toLowerCase().slice(0, 120) } : {}),
      ...(detail ? { detail: String(detail).trim().slice(0, 80) } : {}),
    });
    if (doc.activity.length > KEEP_ACTIVITY) doc.activity.length = KEEP_ACTIVITY;
    saveSoon();
  }

  /** Remember when a signed-in user last used the app (at most once every 10 minutes per user). */
  function touchUser(userId) {
    if (!userId) return;
    const t = now().getTime();
    const prev = Date.parse(doc.lastSeen[userId] || '') || 0;
    if (t - prev < 10 * 60 * 1000) return;
    doc.lastSeen[userId] = new Date(t).toISOString();
    saveSoon();
  }
  const lastSeen = (userId) => doc.lastSeen[userId] || null;
  const forgetUser = (userId) => {
    let changed = false;
    if (doc.lastSeen[userId]) { delete doc.lastSeen[userId]; changed = true; }
    const before = doc.activity.length;
    doc.activity = doc.activity.filter(a => a.userId !== userId);
    if (doc.activity.length !== before) changed = true;
    if (changed) saveSoon();
  };

  /** Manage owner-tagged internal/test emails so the Admin page can hide them from real-user metrics. */
  function getInternalEmails() {
    return [...doc.internalEmails];
  }
  function isInternalEmail(email) {
    const clean = String(email || '').trim().toLowerCase();
    return Boolean(clean && doc.internalEmails.includes(clean));
  }
  function setInternalEmail(email, isInternal) {
    const clean = String(email || '').trim().toLowerCase();
    if (!clean) return false;
    const set = new Set(doc.internalEmails);
    if (isInternal) set.add(clean); else set.delete(clean);
    doc.internalEmails = [...set].sort();
    save();
    return true;
  }

  /** Daily totals for the last `n` days (oldest first) plus top pages, referrers, devices, browsers, OS, campaigns, countries, hourly today, funnel events, and recent activity. */
  function summary(n = 30) {
    const out = [], pages = {}, refs = {}, events = {}, devices = {}, countries = {}, browsers = {}, os = {}, campaigns = {};
    // Step through calendar dates (in UTC, which has no clock changes) so each day appears once.
    const td = today();
    const [y, m, dd] = td.split('-').map(Number);
    for (let i = n - 1; i >= 0; i--) {
      const d = new Date(Date.UTC(y, m - 1, dd - i)).toISOString().slice(0, 10);
      const day = doc.days[d];
      out.push({ date: d, views: day?.views || 0, visitors: day?.visitors || 0 });
      if (day) {
        for (const [k, v] of Object.entries(day.pages || {})) pages[k] = (pages[k] || 0) + v;
        for (const [k, v] of Object.entries(day.refs || {})) refs[k] = (refs[k] || 0) + v;
        for (const [k, v] of Object.entries(day.events || {})) events[k] = (events[k] || 0) + v;
        for (const [k, v] of Object.entries(day.devices || {})) devices[k] = (devices[k] || 0) + v;
        for (const [k, v] of Object.entries(day.countries || {})) countries[k] = (countries[k] || 0) + v;
        for (const [k, v] of Object.entries(day.browsers || {})) browsers[k] = (browsers[k] || 0) + v;
        for (const [k, v] of Object.entries(day.os || {})) os[k] = (os[k] || 0) + v;
        for (const [k, v] of Object.entries(day.campaigns || {})) campaigns[k] = (campaigns[k] || 0) + v;
      }
    }
    const todayHoursMap = doc.days[td]?.hours || {};
    const todayHours = Array.from({ length: 24 }, (_, i) => {
      const hh = String(i).padStart(2, '0');
      return { hour: hh, views: todayHoursMap[hh] || 0 };
    });
    const top = (o) => Object.entries(o).sort((a, b) => b[1] - a[1]).slice(0, 8).map(([name, count]) => ({ name, count }));
    return {
      days: out,
      todayHours,
      topPages: top(pages),
      topReferrers: top(refs),
      topDevices: top(devices),
      topBrowsers: top(browsers),
      topOS: top(os),
      topCampaigns: top(campaigns),
      topCountries: top(countries),
      events,
      recentActivity: doc.activity.slice(0, 60),
    };
  }

  return {
    recordVisit,
    recordEvent,
    recordActivity,
    touchUser,
    lastSeen,
    forgetUser,
    getInternalEmails,
    isInternalEmail,
    setInternalEmail,
    summary,
    flush: save,
  };
}
