/* Simple, private visit counts for the site owner.
   - No cookies, and no IP address or user agent is ever written to disk.
   - A visitor is counted once a day using a hash of IP + browser + a random
     salt that only lives in memory and changes every day, so visitors can't
     be followed from one day to the next.
   - Only daily totals are saved (DATA_DIR/analytics.json), kept for 90 days. */
import { createHash, randomBytes } from 'node:crypto';
import { existsSync, readFileSync, writeFileSync, renameSync } from 'node:fs';
import { join } from 'node:path';

const KEEP_DAYS = 90;
const BOT_RE = /bot|crawl|spider|slurp|preview|facebookexternalhit|embedly|curl|wget|python-requests|httpclient|headless|lighthouse|pingdom|uptime|monitor|^node$|undici|axios|okhttp|go-http-client|java\//i;

export function createAnalytics({ dataDir, timezone = 'America/New_York', now = () => new Date() }) {
  const file = join(dataDir, 'analytics.json');
  let doc = { days: {}, lastSeen: {} };
  try { if (existsSync(file)) doc = { days: {}, lastSeen: {}, ...JSON.parse(readFileSync(file, 'utf8')) }; } catch { /* start fresh */ }

  const dayFmt = new Intl.DateTimeFormat('en-CA', { timeZone: timezone, year: 'numeric', month: '2-digit', day: '2-digit' });
  const today = () => dayFmt.format(now());
  let saltDay = '', salt = '', seen = new Map();
  const MAX_VIEWS_PER_VISITOR = 300; // a day; stops one script from inflating the totals
  let timer = null;

  function save() {
    timer = null;
    const days = Object.keys(doc.days).sort();
    for (const d of days.slice(0, Math.max(0, days.length - KEEP_DAYS))) delete doc.days[d];
    try {
      const tmp = file + '.tmp';
      writeFileSync(tmp, JSON.stringify(doc));
      renameSync(tmp, file);
    } catch { /* counts are best-effort */ }
  }
  const saveSoon = () => { if (!timer) { timer = setTimeout(save, 5000); timer.unref?.(); } };

  function dayDoc(d) {
    return (doc.days[d] ??= { views: 0, visitors: 0, pages: {}, refs: {} });
  }

  /** Count one page view. `page` is a label such as "/pricing" or "cleaner page";
      `referrer` is the page the visitor came from, as the browser reported it. */
  function recordVisit(req, page, referrer = '') {
    const ua = String(req.headers['user-agent'] || '');
    if (!ua || BOT_RE.test(ua)) return;
    if (req.headers['purpose'] === 'prefetch' || req.headers['sec-purpose']?.includes('prefetch')) return;
    const d = today();
    if (d !== saltDay) { saltDay = d; salt = randomBytes(16).toString('hex'); seen = new Map(); }
    const ip = String(req.headers['x-forwarded-for'] || req.socket?.remoteAddress || '').split(',')[0].trim();
    const id = createHash('sha256').update(salt + '|' + ip + '|' + ua).digest('hex').slice(0, 24);
    const n = seen.get(id) || 0;
    if (n >= MAX_VIEWS_PER_VISITOR) return;
    seen.set(id, n + 1);
    const day = dayDoc(d);
    day.views++;
    if (!n) day.visitors++;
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
  const forgetUser = (userId) => { if (doc.lastSeen[userId]) { delete doc.lastSeen[userId]; saveSoon(); } };

  /** Daily totals for the last `n` days (oldest first) plus top pages and referrers over that span. */
  function summary(n = 30) {
    const out = [], pages = {}, refs = {};
    // Step through calendar dates (in UTC, which has no clock changes) so each day appears once.
    const [y, m, dd] = today().split('-').map(Number);
    for (let i = n - 1; i >= 0; i--) {
      const d = new Date(Date.UTC(y, m - 1, dd - i)).toISOString().slice(0, 10);
      const day = doc.days[d];
      out.push({ date: d, views: day?.views || 0, visitors: day?.visitors || 0 });
      if (day) {
        for (const [k, v] of Object.entries(day.pages)) pages[k] = (pages[k] || 0) + v;
        for (const [k, v] of Object.entries(day.refs)) refs[k] = (refs[k] || 0) + v;
      }
    }
    const top = (o) => Object.entries(o).sort((a, b) => b[1] - a[1]).slice(0, 8).map(([name, count]) => ({ name, count }));
    return { days: out, topPages: top(pages), topReferrers: top(refs) };
  }

  return { recordVisit, touchUser, lastSeen, forgetUser, summary, flush: save };
}
