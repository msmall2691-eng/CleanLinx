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
console.log('csp-check: ok');
