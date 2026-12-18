#!/usr/bin/env node
/* End-to-end test for Phase 4 features:
   - Firebase public config & Google sign-in token verification rejection
   - Enhanced live iCal preflight check (sameDayCount + preview)
   - Cleaner custom checklists, completion confirmation, proof photo validation, RBAC, and undo
   - Account management: display name, email verification (hashed single-use token, no leak),
     password change (invalidates old session), workspace backups & JSON export (owner-only),
     and account deletion (password check + directory cleanup).
*/
import { createServer } from 'node:http';
import { spawn } from 'node:child_process';
import { mkdtempSync, rmSync, existsSync, readFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, dirname } from 'node:path';
import { fileURLToPath } from 'node:url';
import { sampleFeed } from './sample-feed.js';

const HERE = dirname(fileURLToPath(import.meta.url));
const tmp = mkdtempSync(join(tmpdir(), 'turnboard-p4-'));
let pass = 0, fail = 0;
function ok(cond, label, extra = '') {
  if (cond) { console.log('  ok ', label); pass++; }
  else { console.error('FAIL ', label, extra); fail++; }
}

const sentEmails = [];
const mockResend = createServer((req, res) => {
  let body = '';
  req.on('data', c => body += c);
  req.on('end', () => {
    try { sentEmails.push(JSON.parse(body)); } catch {}
    res.writeHead(200, { 'Content-Type': 'application/json' });
    res.end(JSON.stringify({ id: 'em_' + sentEmails.length }));
  });
});

const icalServer = createServer((req, res) => {
  const u = new URL(req.url, 'http://x');
  const unit = u.searchParams.get('unit') || 'harbour';
  res.writeHead(200, { 'Content-Type': 'text/calendar; charset=utf-8' });
  res.end(sampleFeed(unit) || sampleFeed('harbour'));
});

await new Promise(r => mockResend.listen(0, '127.0.0.1', r));
await new Promise(r => icalServer.listen(0, '127.0.0.1', r));
const resendPort = mockResend.address().port;
const icalPort = icalServer.address().port;

const PORT = 18820 + Math.floor(Math.random() * 500);
const BASE = `http://127.0.0.1:${PORT}`;
const proc = spawn(process.execPath, [join(HERE, 'server.js'), '--port', String(PORT), '--hosted'], {
  env: {
    ...process.env,
    DATA_DIR: tmp,
    HOSTED_MODE: '1',
    SESSION_SECRET: 'test-phase4-secret-key-0123456789',
    RESEND_API_KEY: 're_test_key',
    RESEND_API_URL: `http://127.0.0.1:${resendPort}/emails`,
    NOTIFY_EMAIL_FROM: 'alerts@turnboard.test',
    TB_TEST_ALLOW_LOOPBACK_ICAL: '1',
    SQL_HOST: '',
  },
  stdio: ['ignore', 'pipe', 'pipe'],
});

let logs = '';
proc.stdout.on('data', d => logs += d.toString());
proc.stderr.on('data', d => logs += d.toString());

async function waitReady() {
  for (let i = 0; i < 60; i++) {
    try {
      const r = await fetch(`${BASE}/healthz`);
      if (r.ok) return;
    } catch {}
    await new Promise(r => setTimeout(r, 100));
  }
  throw new Error('Server did not start:\n' + logs);
}

async function reqJson(path, { method = 'GET', body, token } = {}) {
  const headers = {};
  if (body !== undefined) headers['Content-Type'] = 'application/json';
  if (token) headers['Authorization'] = `Bearer ${token}`;
  const r = await fetch(BASE + path, {
    method,
    headers,
    body: body !== undefined ? JSON.stringify(body) : undefined,
  });
  const text = await r.text();
  let data = null;
  try { data = JSON.parse(text); } catch { data = text; }
  return { status: r.status, data, headers: r.headers };
}

// Minimal valid 1x1 PNG data URL
const TINY_PNG = 'data:image/png;base64,iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNk+A8AAQUBAScY42YAAAAASUVORK5CYII=';

try {
  await waitReady();
  console.log('Phase 4 E2E:');

  // 1. Firebase config & Google auth rejection
  const fc = await reqJson('/api/firebase-config');
  ok(fc.status === 200 && fc.data.enabled === true && !!fc.data.config?.projectId,
    'GET /api/firebase-config exposes public Firebase config');
  const badGoogle = await reqJson('/api/auth/google', { method: 'POST', body: { idToken: 'not-a-valid-jwt' } });
  ok(badGoogle.status === 401, 'POST /api/auth/google rejects invalid ID token with 401', badGoogle.status);

  // 2. Sign up Alice (owner)
  const su = await reqJson('/api/signup', {
    method: 'POST',
    body: { name: 'Alice Host', email: 'alice@example.com', password: 'password1234' },
  });
  ok(su.status === 201 && !!su.data.token && su.data.user.emailVerified === false,
    'Alice signs up (emailVerified starts false)');
  let aliceToken = su.data.token;
  const aliceId = su.data.user.id;

  // 3. Live iCal preflight check
  const chk = await reqJson('/api/setup/check', {
    method: 'POST',
    token: aliceToken,
    body: { ical: `http://127.0.0.1:${icalPort}/feed.ics?unit=harbour` },
  });
  ok(chk.status === 200 && chk.data.ok === true && chk.data.guests > 0 && typeof chk.data.sameDayCount === 'number' && Array.isArray(chk.data.preview),
    'POST /api/setup/check returns guests, blocks, sameDayCount, and preview', JSON.stringify(chk.data));

  // 4. Add cleaner Rosa & Ade, plus Harbour property with custom checklist
  const clRosa = await reqJson('/api/setup/cleaner', {
    method: 'POST', token: aliceToken,
    body: { name: 'Rosa M.', email: 'rosa@example.com', channels: ['email'] },
  });
  const clAde = await reqJson('/api/setup/cleaner', {
    method: 'POST', token: aliceToken,
    body: { name: 'Ade K.', email: 'ade@example.com', channels: ['email'] },
  });
  const rosaTok = clRosa.data.cleaner.token;
  const adeTok = clAde.data.cleaner.token;

  const customTasks = ['Make queen bed', 'Wipe espresso bar', 'Confirm smart lock battery'];
  const addProp = await reqJson('/api/setup/property', {
    method: 'POST', token: aliceToken,
    body: {
      name: 'Harbour Studio',
      who: 'Rosa M.',
      cleaner: 'Rosa M.',
      minutes: 120,
      checkout: '11:00',
      checkin: '15:00',
      ical: `http://127.0.0.1:${icalPort}/feed.ics?unit=harbour`,
      checklist: customTasks.join('\n'),
    },
  });
  ok(addProp.status === 200 && addProp.data.property.checklist.length === 3,
    'Property saves custom cleaning checklist');

  // 5. Cleaner fetches view and sees custom checklist
  const cView = await reqJson(`/api/c/${rosaTok}`);
  ok(cView.status === 200 && cView.data.jobs.length > 0 && cView.data.jobs[0].checklist[0] === 'Make queen bed',
    'GET /api/c/:token returns custom checklist on cleaner jobs');
  const firstJob = cView.data.jobs[0];

  // 6. Proof photo validation & cross-cleaner RBAC
  const badPhoto = await reqJson(`/api/c/${rosaTok}/complete`, {
    method: 'POST',
    body: {
      jobId: firstJob.id,
      doorId: firstJob.doorId,
      date: firstJob.date,
      checklist: customTasks.map(label => ({ label, done: true })),
      photoDataUrl: 'data:text/html;base64,PHNjcmlwdD5hbGVydCgxKTwvc2NyaXB0Pg==',
    },
  });
  ok(badPhoto.status === 400, 'Rejects non-image data URL in proof photo (400)');

  const wrongCleaner = await reqJson(`/api/c/${adeTok}/complete`, {
    method: 'POST',
    body: { jobId: firstJob.id, doorId: firstJob.doorId, date: firstJob.date, checklist: [] },
  });
  ok(wrongCleaner.status === 403, 'Other cleaner cannot complete unassigned property (403)');

  // 7. Valid completion with checklist, note, and proof photo
  const compOk = await reqJson(`/api/c/${rosaTok}/complete`, {
    method: 'POST',
    body: {
      jobId: firstJob.id,
      doorId: firstJob.doorId,
      date: firstJob.date,
      checklist: customTasks.map(label => ({ label, done: true })),
      note: 'All spotless, left spare key on counter.',
      photoDataUrl: TINY_PNG,
    },
  });
  ok(compOk.status === 200 && compOk.data.completion?.checklist?.length === 3 && compOk.data.completion?.photoDataUrl === TINY_PNG,
    'Cleaner marks turn complete with checklist, note, and proof photo');

  const hostState = await reqJson('/api/state', { token: aliceToken });
  ok(hostState.status === 200 && hostState.data.completions?.[firstJob.id]?.note === 'All spotless, left spare key on counter.',
    'Host /api/state reflects cleaner completion confirmation');

  // Photos stay out of list payloads and backups; they load one at a time.
  const stateComp = hostState.data.completions?.[firstJob.id];
  ok(stateComp && stateComp.hasPhoto === true && stateComp.photoDataUrl === undefined,
    '/api/state sends hasPhoto flag instead of the base64 photo');
  const photoRes = await reqJson(`/api/completion-photo?job=${encodeURIComponent(firstJob.id)}`, { token: aliceToken });
  ok(photoRes.status === 200 && photoRes.data.photoDataUrl === TINY_PNG,
    'GET /api/completion-photo returns the proof photo to the signed-in host');
  const photoAnon = await reqJson(`/api/completion-photo?job=${encodeURIComponent(firstJob.id)}`);
  ok(photoAnon.status === 401, 'GET /api/completion-photo requires sign-in');
  const photoMissing = await reqJson('/api/completion-photo?job=nope', { token: aliceToken });
  ok(photoMissing.status === 404, 'GET /api/completion-photo returns 404 for unknown job');
  const cleanerView = await reqJson(`/api/c/${rosaTok}`);
  const cleanerJob = (cleanerView.data.jobs || []).find(j => j.id === firstJob.id);
  ok(cleanerJob?.completion?.photoDataUrl === TINY_PNG,
    'Cleaner API keeps the photo so editing a completion does not erase it');
  const editOnly = await reqJson(`/api/c/${rosaTok}/complete`, {
    method: 'POST',
    body: { jobId: firstJob.id, doorId: firstJob.doorId, date: firstJob.date,
      checklist: customTasks.map(label => ({ label, done: true })),
      note: 'Edited note', photoDataUrl: cleanerJob?.completion?.photoDataUrl || '' },
  });
  const afterEdit = await reqJson(`/api/completion-photo?job=${encodeURIComponent(firstJob.id)}`, { token: aliceToken });
  ok(editOnly.status === 200 && afterEdit.data?.photoDataUrl === TINY_PNG,
    'Cleaner editing a note (as cleaner.html does) keeps the proof photo');
  const exportRes = await reqJson('/api/account/export', { token: aliceToken });
  ok(exportRes.status === 200 && exportRes.data.store?.completions?.[firstJob.id]?.photoDataUrl === TINY_PNG,
    'Account export still includes full proof photos');
  const backupRes = await reqJson('/api/account/backup', { method: 'POST', token: aliceToken, body: {} });
  const bDir = join(tmp, 'tenants', aliceId, 'backups');
  const bFile = backupRes.data?.backup?.id ? join(bDir, backupRes.data.backup.id + '.json') : '';
  const bJson = bFile && existsSync(bFile) ? JSON.parse(readFileSync(bFile, 'utf8')) : null;
  const bComp = bJson?.store?.completions?.[firstJob.id];
  ok(backupRes.status === 200 && bComp?.hasPhoto === true && bComp.photoDataUrl === undefined,
    'Workspace backups record hasPhoto without storing the photo');

  // 8. Undo completion
  const undoOk = await reqJson(`/api/c/${rosaTok}/complete`, {
    method: 'POST',
    body: { jobId: firstJob.id, doorId: firstJob.doorId, completed: false },
  });
  const hostAfterUndo = await reqJson('/api/state', { token: aliceToken });
  ok(undoOk.status === 200 && !hostAfterUndo.data.completions?.[firstJob.id],
    'Cleaner can undo completion and host state clears');

  // 9. Account profile update
  const prof = await reqJson('/api/account/profile', {
    method: 'POST', token: aliceToken, body: { name: 'Alice Updated' },
  });
  ok(prof.status === 200 && prof.data.user.name === 'Alice Updated',
    'POST /api/account/profile updates display name');

  // 10. Email verification send + confirm (no token leaked in HTTP response, single-use)
  // Earlier steps may have emailed a cleaner their schedule; only look at what this sends.
  const emailsBefore = sentEmails.length;
  const vSend = await reqJson('/api/account/verify/send', { method: 'POST', token: aliceToken, body: {} });
  ok(vSend.status === 200 && !vSend.data.token && sentEmails.length === emailsBefore + 1,
    'POST /api/account/verify/send sends email without leaking token in HTTP response');
  const verifyHtml = sentEmails[emailsBefore]?.html || sentEmails[emailsBefore]?.text || '';
  const mTok = /\/verify\?token=([A-Za-z0-9_%-]+)/.exec(verifyHtml);
  ok(!!mTok, 'Captured verification link token from outbound email');
  const rawVerifyToken = decodeURIComponent(mTok[1]);

  const vConfirm = await reqJson('/api/account/verify/confirm', {
    method: 'POST', body: { token: rawVerifyToken },
  });
  ok(vConfirm.status === 200 && vConfirm.data.user.emailVerified === true,
    'POST /api/account/verify/confirm verifies email');

  const vReuse = await reqJson('/api/account/verify/confirm', {
    method: 'POST', body: { token: rawVerifyToken },
  });
  ok(vReuse.status === 400, 'Email verification token cannot be reused');

  // 11. Change password + old session invalidation
  const badPw = await reqJson('/api/account/password', {
    method: 'POST', token: aliceToken,
    body: { currentPassword: 'wrongpassword', newPassword: 'newpassword123' },
  });
  ok(badPw.status === 401, 'Change password rejects incorrect current password');

  const oldToken = aliceToken;
  const chPw = await reqJson('/api/account/password', {
    method: 'POST', token: aliceToken,
    body: { currentPassword: 'password1234', newPassword: 'newpassword123' },
  });
  ok(chPw.status === 200 && !!chPw.data.token, 'Change password returns refreshed session token');
  aliceToken = chPw.data.token;

  const oldMe = await reqJson('/api/me', { token: oldToken });
  ok(oldMe.status === 401, 'Old session token invalidated after password change');

  // 12. Workspace backups & JSON export + Viewer RBAC
  const mkBk = await reqJson('/api/account/backup', { method: 'POST', token: aliceToken, body: {} });
  const lsBk = await reqJson('/api/account/backups', { token: aliceToken });
  const exp = await reqJson('/api/account/export', { token: aliceToken });
  ok(mkBk.status === 200 && lsBk.status === 200 && lsBk.data.backups.length >= 1,
    'Workspace owner can create and list backup snapshots');
  ok(exp.status === 200 && exp.data.config?.doors?.length === 1 && exp.headers.get('content-disposition')?.includes('turn-board-workspace.json'),
    'Workspace owner can export sanitized workspace JSON');

  // Invite Viewer and verify 403 on backups/export
  const inv = await reqJson('/api/team/invite', {
    method: 'POST', token: aliceToken,
    body: { email: 'viewer@example.com', role: 'viewer' },
  });
  const invTok = inv.data.inviteLink.replace(/^\/invite\//, '');
  const vSu = await reqJson('/api/signup', {
    method: 'POST',
    body: { name: 'Vic Viewer', email: 'viewer@example.com', password: 'password1234', inviteToken: invTok },
  });
  const vBk = await reqJson('/api/account/backups', { token: vSu.data.token });
  const vExp = await reqJson('/api/account/export', { token: vSu.data.token });
  ok(vBk.status === 403 && vExp.status === 403, 'Viewer cannot access owner workspace backups or export (403)');

  // 13. Account deletion (wrong password blocked, right password cleans disk + blocks login)
  const delBad = await reqJson('/api/account/delete', {
    method: 'POST', token: aliceToken, body: { password: 'wrongpassword' },
  });
  ok(delBad.status === 401, 'Delete account rejects wrong password');

  const delOk = await reqJson('/api/account/delete', {
    method: 'POST', token: aliceToken, body: { password: 'newpassword123' },
  });
  ok(delOk.status === 200 && !existsSync(join(tmp, 'tenants', aliceId)),
    'Delete account removes user and isolated tenant directory');

  const loginAfterDel = await reqJson('/api/login', {
    method: 'POST', body: { email: 'alice@example.com', password: 'newpassword123' },
  });
  ok(loginAfterDel.status === 401, 'Deleted account cannot sign back in');

  // 14. /verify SPA route returns HTML
  const verifyPage = await fetch(`${BASE}/verify?token=abc`);
  ok(verifyPage.status === 200 && (await verifyPage.text()).includes('Turn Board'),
    'GET /verify serves SPA index.html');
} finally {
  proc.kill();
  mockResend.close();
  icalServer.close();
  try { rmSync(tmp, { recursive: true, force: true }); } catch {}
}

console.log(`\nPhase 4 E2E: ${pass} passed, ${fail} failed`);
if (fail) process.exit(1);
