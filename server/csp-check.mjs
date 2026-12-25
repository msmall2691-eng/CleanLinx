// Checks the Content-Security-Policy lets Google sign-in load and run.
import assert from 'node:assert/strict';
import { buildCsp } from './csp.js';

const csp = buildCsp('abc', 'https://example-project.firebaseapp.com');
const dir = (name) => (csp.split('; ').find((d) => d.startsWith(name + ' ')) || '').split(' ');

assert.ok(dir('script-src').includes('https://www.gstatic.com'), 'Firebase SDK must be allowed to load');
assert.ok(dir('script-src').includes("'nonce-abc'"));
assert.ok(dir('frame-src').includes('https://example-project.firebaseapp.com'), 'Firebase auth iframe/popup must be allowed');
assert.ok(dir('frame-src').includes('https://accounts.google.com'));
assert.ok(dir('connect-src').includes('https://www.googleapis.com'));
assert.ok(dir('connect-src').includes('https://identitytoolkit.googleapis.com'));
assert.ok(dir('img-src').includes('https://lh3.googleusercontent.com'), 'Google profile photos');
assert.ok(dir('script-src').includes('https://js.stripe.com'), 'Stripe still allowed');
assert.ok(!buildCsp('abc', '').includes('undefined'), 'no auth domain configured stays valid');
assert.ok(!csp.includes('clarity.ms') && !csp.includes('posthog.com'), 'third-party analytics omitted unless configured');
const cspClarity = buildCsp('abc', '', { clarity: true });
assert.ok(cspClarity.includes('https://www.clarity.ms') && cspClarity.includes('https://*.clarity.ms'), 'Clarity allowed when configured');
const cspPh = buildCsp('abc', '', { posthogHost: 'https://us.i.posthog.com', posthogOrigins: ['https://us.i.posthog.com', 'https://us-assets.i.posthog.com'] });
assert.ok(cspPh.includes('https://us.i.posthog.com') && cspPh.includes('https://us-assets.i.posthog.com'), 'PostHog allowed when configured');
console.log('csp-check: ok');

import { withScriptNonce } from './csp.js';
import { readFileSync } from 'node:fs';
const page = withScriptNonce('<div></div><script>go()</script><script nonce="x">a()</script>', 'n1');
assert.equal(page, '<div></div><script nonce="n1">go()</script><script nonce="x">a()</script>');
const src = readFileSync(new URL('./server.js', import.meta.url), 'utf8');
for (const f of ['shared.html', 'cleaner.html']) {
  const i = src.indexOf(`join(HERE, '..', '${f}')`);
  const block = src.slice(i, i + 700);
  assert.match(block, /withScriptNonce\(readFileSync\(file, 'utf8'\), nonce\)/, `${f} scripts must carry the CSP nonce`);
}
console.log('csp-check: share and cleaner pages ok');

// The service worker runs under this same CSP, so it must not re-fetch other sites'
// files (gstatic, Google Fonts, Unsplash, Stripe): connect-src would block them.
const sw = readFileSync(new URL('../sw.js', import.meta.url), 'utf8');
const fetchHandler = sw.slice(sw.indexOf("addEventListener('fetch'"));
assert.match(fetchHandler, /if \(url\.origin !== self\.location\.origin\) return;/, 'service worker must skip cross-origin requests');
assert.ok(fetchHandler.indexOf('url.origin !== self.location.origin') < fetchHandler.indexOf('e.respondWith'), 'origin check comes before any respondWith');
console.log('csp-check: service worker leaves other sites alone');
