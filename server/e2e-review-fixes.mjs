/* Checks for the fixes from the December 2026 review:
   - Google sign-in links an existing account by email only when Firebase verified it
   - Two signups for the same email at the same moment make one account, not two
   - NOTIFY_EMAIL_FROM in "Name <address>" form counts as configured and is sent correctly
   - SQL error logs never carry the query parameters (config, tokens, hashes)
   - The workspace switcher reads the fields the server actually sends */
import { mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createTenantManager } from './tenants.js';
import { parseFromAddress, providerStatus, sendEmail } from './notify.js';
import { sqlErrorSummary } from './pg-store.js';

let failed = 0;
function ok(cond, name, info = '') {
  console.log(`  ${cond ? 'ok  ' : 'FAIL'} ${name}${!cond && info ? ' ' + info : ''}`);
  if (!cond) failed++;
}

const TMP = mkdtempSync(join(tmpdir(), 'tb-review-'));
try {
  const mgr = createTenantManager({ dataDir: TMP });

  console.log('\n--- Google sign-in linking ---');
  const alice = await mgr.createUser({ email: 'alice@example.com', password: 'correct horse battery' });
  ok(alice.ok, 'password account created');
  const evil = mgr.findOrCreateGoogleUser({ firebaseUid: 'fb_evil', email: 'Alice@example.com', emailVerified: false });
  ok(!evil.ok && evil.status === 409, 'unverified email does not take over the existing account', JSON.stringify(evil));
  const good = mgr.findOrCreateGoogleUser({ firebaseUid: 'fb_alice', email: 'alice@example.com', emailVerified: true });
  ok(good.ok && good.user.id === alice.user.id, 'verified email links to the existing account');
  const again = mgr.findOrCreateGoogleUser({ firebaseUid: 'fb_alice', email: 'alice@example.com', emailVerified: false });
  ok(again.ok && again.user.id === alice.user.id, 'an already-linked Google account still signs in');
  const fresh = mgr.findOrCreateGoogleUser({ firebaseUid: 'fb_new', email: 'new@example.com', emailVerified: false });
  ok(fresh.ok && fresh.created, 'a brand-new email still gets an account');

  console.log('\n--- Signup race ---');
  const both = await Promise.all([
    mgr.createUser({ email: 'dup@example.com', password: 'password one 111' }),
    mgr.createUser({ email: 'DUP@example.com', password: 'password two 222' }),
  ]);
  const users = JSON.parse(readFileSync(join(TMP, 'users.json'), 'utf8')).users || [];
  ok(both.filter(r => r.ok).length === 1 && both.some(r => r.status === 409), 'one signup wins, the other gets 409',
    JSON.stringify(both.map(r => r.status || 'ok')));
  ok(users.filter(u => u.email === 'dup@example.com').length === 1, 'only one stored account for that email');

  console.log('\n--- Email From address ---');
  ok(parseFromAddress('Turn Board <alerts@example.com>').address === 'alerts@example.com', 'name form parsed');
  ok(parseFromAddress('"Turn Board" <alerts@example.com>').name === 'Turn Board', 'quoted name parsed');
  ok(parseFromAddress('alerts@example.com').address === 'alerts@example.com', 'bare address still works');
  ok(parseFromAddress('Turn Board <not an email>').address === '', 'bad address refused');
  const env = { SENDGRID_API_KEY: 'SG.test', NOTIFY_EMAIL_FROM: 'Turn Board <alerts@example.com>' };
  ok(providerStatus(env).emailConfigured === true, 'named From counts as configured');
  let sent;
  const r = await sendEmail({ to: 'host@example.com', subject: 's', text: 't', html: '<p>t</p>' }, {
    env, fetchImpl: async (_u, o) => { sent = JSON.parse(o.body); return new Response('', { status: 202 }); },
  });
  ok(r.status === 'sent' && sent.from.email === 'alerts@example.com' && sent.from.name === 'Turn Board',
    'SendGrid gets the address and name separately', JSON.stringify(sent?.from));

  console.log('\n--- SQL error logs ---');
  const pgErr = Object.assign(new Error('connect ECONNREFUSED 127.0.0.1:5432'), { code: 'ECONNREFUSED' });
  const drizzleErr = new Error('Failed query: insert into "workspaces" ... \nparams: {"zapier":{"secret":"whsec_SUPERSECRET"}}', { cause: pgErr });
  const line = sqlErrorSummary(drizzleErr);
  ok(!line.includes('SUPERSECRET') && !line.includes('params') && line.includes('ECONNREFUSED'), 'secrets left out, cause kept', line);
  ok(!sqlErrorSummary(new Error('Failed query: select 1\nparams: abc')).includes('abc'), 'bare drizzle error is reduced');

  console.log('\n--- Workspace switcher fields ---');
  const ws = mgr.listWorkspacesForUser(alice.user.id);
  const html = readFileSync(new URL('../index.html', import.meta.url), 'utf8');
  const tpl = (html.match(/workspacesList\.map\(w=>`<option[^\n]*/) || [''])[0];
  const used = [...new Set([...tpl.matchAll(/\bw\.([a-zA-Z]+)/g)].map(m => m[1]))];
  ok(ws.length > 0 && used.length > 0 && used.every(k => k in ws[0]), 'every field the switcher reads is sent by the server',
    `reads ${used.join(',')}; server sends ${Object.keys(ws[0] || {}).join(',')}`);
} finally {
  rmSync(TMP, { recursive: true, force: true });
}

if (failed) { console.log(`\n${failed} CHECK(S) FAILED`); process.exit(1); }
console.log('\nALL REVIEW-FIX CHECKS PASSED');
