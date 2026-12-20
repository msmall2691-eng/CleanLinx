/* Production SSRF protection for user-supplied iCal URLs and polling fetches.
   - Allows only http: and https: protocols (no credentials embedded in URL).
   - Blocks localhost, *.localhost, *.local, *.internal, cloud metadata hosts.
   - Resolves hostnames via DNS and blocks private, loopback, link-local,
     multicast, reserved, IPv6 loopback/ULA/link-local, and IPv4-mapped IPs.
   - Manually follows redirects (max 5 hops) and re-validates every Location target.
   - Connects only to the addresses it checked (no second DNS lookup to rebind),
     and stops reading a calendar past MAX_ICAL_BYTES.
*/
import { promises as dnsPromises } from 'node:dns';
import { isIP } from 'node:net';
import { request as httpRequest } from 'node:http';
import { request as httpsRequest } from 'node:https';

/* A calendar export is tens of kilobytes; anything far past this is not a calendar,
   and every hosted account shares the server's memory. */
export const MAX_ICAL_BYTES = Math.max(64 * 1024,
  Number(process.env.ICAL_MAX_BYTES) || 5 * 1024 * 1024);

export class TooLargeError extends Error {
  constructor(limit) { super(`the calendar is larger than ${Math.round(limit / 1024 / 1024)} MB`); this.tooLarge = true; }
}

/* Read a fetch Response body as text, stopping as soon as it passes maxBytes. */
export async function readLimitedText(r, maxBytes = MAX_ICAL_BYTES) {
  const len = Number(r?.headers?.get?.('content-length'));
  if (Number.isFinite(len) && len > maxBytes) throw new TooLargeError(maxBytes);
  if (r?.body && typeof r.body.getReader === 'function') {
    const reader = r.body.getReader();
    const chunks = []; let total = 0;
    for (;;) {
      const { done, value } = await reader.read();
      if (done) break;
      total += value.byteLength;
      if (total > maxBytes) { try { await reader.cancel(); } catch {} throw new TooLargeError(maxBytes); }
      chunks.push(Buffer.from(value));
    }
    return Buffer.concat(chunks).toString('utf8');
  }
  const text = await r.text();
  if (Buffer.byteLength(text, 'utf8') > maxBytes) throw new TooLargeError(maxBytes);
  return text;
}

/* An HTTP(S) request that can only connect to the addresses already checked.
   fetch() would look the hostname up again, and a hostname that answers DNS
   differently the second time (DNS rebinding) could then reach a private address.
   The TLS certificate is still checked against the hostname. */
export function pinnedRequest(url, { addresses, method = 'GET', headers = {}, body = null,
  timeoutMs = 15000, maxBytes = MAX_ICAL_BYTES } = {}) {
  const u = new URL(url);
  const list = (addresses || []).map(a => ({ address: String(a.address), family: a.family || isIP(String(a.address)) }));
  if (!list.length) return Promise.reject(new Error('no checked address to connect to'));
  const lookup = (_host, opts, cb) => {
    if (typeof opts === 'function') { cb = opts; opts = {}; }
    if (opts && opts.all) cb(null, list);
    else cb(null, list[0].address, list[0].family);
  };
  const doRequest = u.protocol === 'https:' ? httpsRequest : httpRequest;
  return new Promise((resolve, reject) => {
    const rq = doRequest(u, { method, headers, lookup, timeout: timeoutMs }, res => {
      const chunks = []; let total = 0, tooBig = false;
      const len = Number(res.headers['content-length']);
      if (Number.isFinite(len) && len > maxBytes) { res.destroy(); return reject(new TooLargeError(maxBytes)); }
      res.on('data', c => {
        if (tooBig) return;
        total += c.length;
        if (total > maxBytes) { tooBig = true; res.destroy(); return reject(new TooLargeError(maxBytes)); }
        chunks.push(c);
      });
      res.on('end', () => {
        if (tooBig) return;
        const text = Buffer.concat(chunks).toString('utf8');
        const status = res.statusCode || 0;
        resolve({
          ok: status >= 200 && status < 300,
          status,
          headers: { get: name => { const v = res.headers[String(name).toLowerCase()]; return Array.isArray(v) ? v.join(', ') : (v ?? null); } },
          text: async () => text,
        });
      });
      res.on('error', reject);
    });
    // `timeout` only notices a silent socket; a site that sends a byte now and then
    // could hold the request open for hours. This is the deadline for the whole request.
    const tooSlow = () => { const e = new Error('The calendar site took too long to answer.'); e.name = 'TimeoutError'; rq.destroy(e); reject(e); };
    const deadline = setTimeout(tooSlow, timeoutMs);
    rq.on('close', () => clearTimeout(deadline));
    rq.on('timeout', tooSlow);
    rq.on('error', reject);
    if (body != null) rq.write(body);
    rq.end();
  });
}

const BLOCKED_HOSTNAMES = new Set([
  'localhost',
  'localhost.localdomain',
  'ip6-localhost',
  'ip6-loopback',
  'metadata',
  'metadata.google.internal',
  'metadata.goog',
  '169.254.169.254',
]);

const LOOPBACK_HOSTNAMES = new Set([
  'localhost',
  'localhost.localdomain',
  'ip6-localhost',
  'ip6-loopback',
  '127.0.0.1',
  '::1',
]);

function ipv4ToInt(ip) {
  const parts = ip.split('.');
  if (parts.length !== 4) return null;
  let n = 0;
  for (const p of parts) {
    if (!/^\d{1,3}$/.test(p)) return null;
    const oct = Number(p);
    if (oct < 0 || oct > 255) return null;
    n = (n * 256) + oct;
  }
  return n >>> 0;
}

export function isBlockedIpv4(ip, { allowLoopback = false } = {}) {
  const n = ipv4ToInt(ip);
  if (n === null) return true;
  const b0 = n >>> 24;
  const b1 = (n >>> 16) & 0xff;

  if (b0 === 0) return true;                         // 0.0.0.0/8 (this network / unspecified)
  if (b0 === 10) return true;                        // 10.0.0.0/8 (RFC 1918 private)
  if (b0 === 100 && b1 >= 64 && b1 <= 127) return true; // 100.64.0.0/10 (CGNAT)
  if (b0 === 127) return !allowLoopback;             // 127.0.0.0/8 (loopback)
  if (b0 === 169 && b1 === 254) return true;         // 169.254.0.0/16 (link-local & cloud metadata)
  if (b0 === 172 && b1 >= 16 && b1 <= 31) return true; // 172.16.0.0/12 (RFC 1918 private)
  if (b0 === 192 && b1 === 0 && ((n >>> 8) & 0xff) === 0) return true; // 192.0.0.0/24
  if (b0 === 192 && b1 === 168) return true;         // 192.168.0.0/16 (RFC 1918 private)
  if (b0 === 192 && b1 === 0 && ((n >>> 8) & 0xff) === 2) return true;   // 192.0.2.0/24 (TEST-NET-1)
  if (b0 === 198 && (b1 === 18 || b1 === 19)) return true;               // 198.18.0.0/15 (benchmarking)
  if (b0 === 198 && b1 === 51 && ((n >>> 8) & 0xff) === 100) return true; // 198.51.100.0/24 (TEST-NET-2)
  if (b0 === 203 && b1 === 0 && ((n >>> 8) & 0xff) === 113) return true;  // 203.0.113.0/24 (TEST-NET-3)
  if (b0 >= 224) return true;                        // 224.0.0.0/4 multicast + 240.0.0.0/4 reserved
  return false;
}

function parseIpv6Groups(rawIp) {
  let ip = String(rawIp || '').trim().toLowerCase();
  const zoneIdx = ip.indexOf('%');
  if (zoneIdx !== -1) ip = ip.slice(0, zoneIdx);
  if (ip.startsWith('[') && ip.endsWith(']')) ip = ip.slice(1, -1);
  if (!isIP(ip) || isIP(ip) !== 6) return null;

  // Handle dotted IPv4 tail (e.g. ::ffff:127.0.0.1 or ::127.0.0.1)
  const lastColon = ip.lastIndexOf(':');
  const tail = lastColon !== -1 ? ip.slice(lastColon + 1) : '';
  let ipv4TailGroups = null;
  if (tail.includes('.')) {
    const v4 = ipv4ToInt(tail);
    if (v4 === null) return null;
    ipv4TailGroups = [(v4 >>> 16) & 0xffff, v4 & 0xffff];
    ip = ip.slice(0, lastColon + 1) + '0:0';
  }

  const dbl = ip.split('::');
  if (dbl.length > 2) return null;
  const left = dbl[0] ? dbl[0].split(':') : [];
  const right = dbl.length === 2 && dbl[1] ? dbl[1].split(':') : [];
  const missing = 8 - (left.length + right.length);
  if (dbl.length === 1 && missing !== 0) return null;
  if (dbl.length === 2 && missing < 0) return null;

  const full = [
    ...left,
    ...Array(Math.max(0, missing)).fill('0'),
    ...right,
  ];
  if (full.length !== 8) return null;
  const groups = full.map(g => parseInt(g || '0', 16));
  if (groups.some(x => !Number.isFinite(x) || x < 0 || x > 0xffff)) return null;
  if (ipv4TailGroups) {
    groups[6] = ipv4TailGroups[0];
    groups[7] = ipv4TailGroups[1];
  }
  return groups;
}

export function isBlockedIp(rawIp, { allowLoopback = false } = {}) {
  let ip = String(rawIp || '').trim();
  const zoneIdx = ip.indexOf('%');
  if (zoneIdx !== -1) ip = ip.slice(0, zoneIdx);
  if (ip.startsWith('[') && ip.endsWith(']')) ip = ip.slice(1, -1);

  const kind = isIP(ip);
  if (kind === 4) return isBlockedIpv4(ip, { allowLoopback });
  if (kind !== 6) return true;

  const g = parseIpv6Groups(ip);
  if (!g) return true;

  const isAllZeroPrefix5 = g[0] === 0 && g[1] === 0 && g[2] === 0 && g[3] === 0 && g[4] === 0;
  // :: (unspecified)
  if (isAllZeroPrefix5 && g[5] === 0 && g[6] === 0 && g[7] === 0) return true;
  // ::1 (IPv6 loopback)
  if (isAllZeroPrefix5 && g[5] === 0 && g[6] === 0 && g[7] === 1) return !allowLoopback;

  // ::ffff:0:0/96 (IPv4-mapped IPv6) and ::/96 (IPv4-compatible IPv6)
  if (isAllZeroPrefix5 && (g[5] === 0xffff || g[5] === 0)) {
    const embeddedV4 = `${g[6] >>> 8}.${g[6] & 0xff}.${g[7] >>> 8}.${g[7] & 0xff}`;
    return isBlockedIpv4(embeddedV4, { allowLoopback });
  }

  // NAT64 (64:ff9b::/96 and 64:ff9b:1::/48)
  if (g[0] === 0x0064 && g[1] === 0xff9b && (g[2] === 0 || g[2] === 1)) return true;

  // 100::/64 discard prefix
  if (g[0] === 0x0100 && g[1] === 0 && g[2] === 0 && g[3] === 0) return true;

  // fc00::/7 Unique Local IPv6 addresses (fc00:: - fdff::)
  if ((g[0] & 0xfe00) === 0xfc00) return true;

  // 6to4 (2002::/16) wraps an IPv4 address in groups 1-2: judge that address
  if (g[0] === 0x2002) {
    const v4 = `${g[1] >>> 8}.${g[1] & 0xff}.${g[2] >>> 8}.${g[2] & 0xff}`;
    if (isBlockedIpv4(v4, { allowLoopback })) return true;
  }

  // Teredo (2001:0::/32) tunnels to an obfuscated IPv4 address; never a calendar host
  if (g[0] === 0x2001 && g[1] === 0) return true;

  // 2001:db8::/32 documentation prefix
  if (g[0] === 0x2001 && g[1] === 0x0db8) return true;

  // fec0::/10 deprecated site-local addresses
  if ((g[0] & 0xffc0) === 0xfec0) return true;

  // fe80::/10 Link-local IPv6 addresses
  if ((g[0] & 0xffc0) === 0xfe80) return true;

  // ff00::/8 Multicast IPv6
  if ((g[0] & 0xff00) === 0xff00) return true;

  return false;
}

export function isBlockedHostname(rawHost, { allowLoopback = false } = {}) {
  let host = String(rawHost || '').trim().toLowerCase().replace(/\.+$/, '');
  if (!host) return true;
  if (host.startsWith('[') && host.endsWith(']')) host = host.slice(1, -1);
  if (isIP(host)) return isBlockedIp(host, { allowLoopback });
  if (allowLoopback && LOOPBACK_HOSTNAMES.has(host)) return false;
  if (BLOCKED_HOSTNAMES.has(host)) return true;
  if (host.endsWith('.localhost') || host.endsWith('.local') || host.endsWith('.internal')) return true;
  return false;
}

export async function validateSafeIcalUrl(
  rawUrl,
  {
    lookupFn = dnsPromises.lookup,
    allowLoopback = /^(1|true|yes)$/i.test(String(process.env.TB_TEST_ALLOW_LOOPBACK_ICAL || '').trim()),
  } = {},
) {
  let u;
  try {
    u = new URL(String(rawUrl || '').trim());
  } catch {
    return { ok: false, status: 400, error: "that doesn't look like a web address" };
  }
  if (!/^https?:$/.test(u.protocol)) {
    return { ok: false, status: 400, blocked: true, error: 'needs to start with http:// or https://' };
  }
  if (u.username || u.password) {
    return { ok: false, status: 400, blocked: true, error: 'Calendar links cannot include embedded usernames or passwords.' };
  }

  let host = u.hostname.toLowerCase().replace(/\.+$/, '');
  if (host.startsWith('[') && host.endsWith(']')) host = host.slice(1, -1);
  const zoneIdx = host.indexOf('%');
  if (zoneIdx !== -1) host = host.slice(0, zoneIdx);

  if (isBlockedHostname(host, { allowLoopback })) {
    return {
      ok: false,
      status: 400,
      blocked: true,
      error: 'Calendar link blocked: local, private, and cloud metadata addresses are not allowed.',
    };
  }

  if (isIP(host)) {
    if (isBlockedIp(host, { allowLoopback })) {
      return {
        ok: false,
        status: 400,
        blocked: true,
        error: 'Calendar link blocked: private or restricted IP addresses are not allowed.',
      };
    }
    return { ok: true, url: u.toString(), hostname: host, addresses: [{ address: host, family: isIP(host) }] };
  }

  let records;
  try {
    records = await lookupFn(host, { all: true, verbatim: true });
  } catch (err) {
    return { ok: false, status: 400, error: `Could not resolve calendar host (${err?.code || err?.message || 'DNS error'}).` };
  }

  const list = Array.isArray(records) ? records : (records ? [records] : []);
  if (!list.length) {
    return { ok: false, status: 400, error: 'Calendar host did not resolve to any IP address.' };
  }

  for (const rec of list) {
    const addr = String(rec?.address || '');
    if (!addr || isBlockedIp(addr, { allowLoopback })) {
      return {
        ok: false,
        status: 400,
        blocked: true,
        error: 'Calendar link blocked: host resolves to a private or restricted network address.',
      };
    }
  }

  return { ok: true, url: u.toString(), hostname: host, addresses: list };
}

export async function safeFetchIcal(
  rawUrl,
  {
    fetchImpl = fetch,
    lookupFn = dnsPromises.lookup,
    allowLoopback = /^(1|true|yes)$/i.test(String(process.env.TB_TEST_ALLOW_LOOPBACK_ICAL || '').trim()),
    headers = { 'User-Agent': 'turn-board/0.1 (calendar sync)' },
    timeoutMs = 15000,
    maxRedirects = 5,
    maxBytes = MAX_ICAL_BYTES,
  } = {},
) {
  let currentUrl = String(rawUrl || '').trim();
  for (let hop = 0; hop <= maxRedirects; hop++) {
    const check = await validateSafeIcalUrl(currentUrl, { lookupFn, allowLoopback });
    if (!check.ok) {
      const err = new Error(check.error);
      err.blocked = Boolean(check.blocked);
      err.statusCode = check.status || 400;
      throw err;
    }

    let r;
    if (fetchImpl === fetch) {
      // The real network: connect only to the addresses just checked.
      r = await pinnedRequest(check.url, { addresses: check.addresses, headers, timeoutMs, maxBytes });
    } else {
      // An injected fetch (tests): keep the size cap on whatever it returns.
      const raw = await fetchImpl(check.url, { headers, redirect: 'manual', signal: AbortSignal.timeout(timeoutMs) });
      r = raw && raw.status >= 300 && raw.status < 400 ? raw : {
        ok: raw.ok, status: raw.status, headers: raw.headers,
        text: () => readLimitedText(raw, maxBytes),
      };
    }

    if (r && r.status >= 300 && r.status < 400) {
      const loc = r.headers?.get?.('location');
      if (!loc) throw new Error(`Redirect (${r.status}) missing Location header`);
      currentUrl = new URL(loc, check.url).toString();
      continue;
    }
    return r;
  }
  throw new Error('Too many redirects while fetching calendar feed');
}
