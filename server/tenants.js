/* Multi-tenant user store, isolated per-tenant data directories, password resets,
   team workspaces & RBAC invites, and Pro workspace branding / custom domains.

   Layout inside DATA_DIR:
     users.json                    -> registered accounts (bcrypt password hashes + billing)
     resets.json                   -> SHA-256 hashed single-use password reset tokens (30m TTL)
     invites.json                  -> SHA-256 hashed workspace team invite tokens (7d TTL)
     tenants/{workspaceId}/
       config.json                 -> properties, shares, cleaners, notifications, members, branding
       store.json                  -> polled iCal snapshots, changes, notification logs & usage
*/
import { createHmac, createHash, timingSafeEqual, randomBytes } from 'node:crypto';
import { mkdirSync, readFileSync, writeFileSync, renameSync, existsSync, rmSync, readdirSync } from 'node:fs';
import { join, resolve, sep } from 'node:path';
import bcrypt from 'bcryptjs';
import { isValidEmail } from './notify.js';
import { isActiveSubscriptionStatus as isActiveStatus } from './billing.js';

const BCRYPT_ROUNDS = 12;
// Valid dummy bcrypt hash used to keep login timing uniform when an email is unknown.
const DUMMY_HASH = '$2a$12$C6UzMDM.H6dfI/f/IKxGhu6pY.kF6pV6r9c/5yX1xJ9z8x6y7z8x6';
const USER_ID_RE = /^u_[a-f0-9]{16}$/;
const HEX_COLOR_RE = /^#[0-9a-fA-F]{6}$/;
const DOMAIN_RE = /^(?=.{4,253}$)(?:[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?\.)+[a-z]{2,63}$/;
const RESET_TTL_MS = 30 * 60 * 1000;
const VERIFY_TTL_MS = 24 * 60 * 60 * 1000;
const INVITE_TTL_MS = 7 * 24 * 60 * 60 * 1000;
const TEAM_ROLES = ['cohost', 'viewer'];
export const FREE_PROPERTY_LIMIT = 1;

function loadJson(p, fallback) {
  try { return JSON.parse(readFileSync(p, 'utf8')); } catch { return fallback; }
}
function saveJson(p, obj) {
  const tmp = p + '.tmp';
  writeFileSync(tmp, JSON.stringify(obj, null, 2));
  renameSync(tmp, p);
}
function sha256(s) {
  return createHash('sha256').update(String(s || ''), 'utf8').digest('hex');
}
function eqSecret(a, b) {
  if (!a || !b) return false;
  const ab = Buffer.from(String(a)), bb = Buffer.from(String(b));
  return ab.length === bb.length && timingSafeEqual(ab, bb);
}

export function isValidHexColor(raw) {
  return HEX_COLOR_RE.test(String(raw || '').trim());
}

export function normalizeCustomDomain(raw) {
  const s = String(raw || '').trim().toLowerCase()
    .replace(/^https?:\/\//, '')
    .replace(/\/.*$/, '')
    .replace(/:\d+$/, '')
    .replace(/\.$/, '');
  if (!s) return '';
  if (s === 'localhost' || s.endsWith('.localhost') || /^\d+\.\d+\.\d+\.\d+$/.test(s)) return null;
  if (!DOMAIN_RE.test(s)) return null;
  return s;
}

export function sanitizeUser(u) {
  if (!u) return null;
  const plan = u.plan === 'pro' ? 'pro' : 'free';
  return {
    id: u.id,
    email: u.email,
    name: u.name || '',
    emailVerified: Boolean(u.emailVerified),
    hasPassword: Boolean(u.passwordHash),
    googleLinked: Boolean(u.firebaseUid),
    plan,
    propertyLimit: plan === 'pro' ? null : (Number.isInteger(u.propertyLimit) ? u.propertyLimit : FREE_PROPERTY_LIMIT),
    billingSource: u.billingSource || null,
    subscriptionStatus: u.subscriptionStatus || null,
    hasStripeCustomer: Boolean(u.stripeCustomerId),
    licenseLabel: u.licenseLabel || null,
    upgradedAt: u.upgradedAt || null,
    createdAt: u.createdAt,
  };
}

export function signSessionToken(userId, secret, maxAgeSec = 60 * 60 * 24 * 30, tokenVersion = 0) {
  if (!USER_ID_RE.test(userId)) throw new Error('Invalid user id');
  const exp = Math.floor(Date.now() / 1000) + maxAgeSec;
  const ver = Math.max(0, Number(tokenVersion) || 0);
  const payload = `${userId}.${exp}.v${ver}`;
  const sig = createHmac('sha256', secret).update(payload).digest('hex');
  return `${payload}.${sig}`;
}

export function verifySessionTokenDetailed(token, secret) {
  if (!token || typeof token !== 'string') return null;
  const parts = token.split('.');
  let userId, expStr, ver = 0, gotSig, payload;
  if (parts.length === 4) {
    [userId, expStr, , gotSig] = parts;
    const vm = /^v(\d+)$/.exec(parts[2]);
    if (!vm) return null;
    ver = Number(vm[1]);
    payload = `${userId}.${expStr}.${parts[2]}`;
  } else if (parts.length === 3) {
    // Backward compatibility with v0 tokens
    [userId, expStr, gotSig] = parts;
    payload = `${userId}.${expStr}`;
  } else {
    return null;
  }
  if (!USER_ID_RE.test(userId) || !/^\d+$/.test(expStr) || !/^[a-f0-9]{64}$/.test(gotSig)) return null;
  const exp = Number(expStr);
  if (!Number.isFinite(exp) || exp < Math.floor(Date.now() / 1000)) return null;
  const expected = createHmac('sha256', secret).update(payload).digest('hex');
  if (gotSig.length !== expected.length) return null;
  if (!timingSafeEqual(Buffer.from(gotSig), Buffer.from(expected))) return null;
  return { userId, tokenVersion: ver };
}

export function verifySessionToken(token, secret) {
  const parsed = verifySessionTokenDetailed(token, secret);
  return parsed ? parsed.userId : null;
}

export function createTenantManager({ dataDir, defaultTimezone = 'America/New_York', onWorkspaceSave = null, onUserSave = null }) {
  const rootDir = resolve(dataDir);
  const tenantsRoot = resolve(join(rootDir, 'tenants'));
  const usersPath = join(rootDir, 'users.json');
  const resetsPath = join(rootDir, 'resets.json');
  const invitesPath = join(rootDir, 'invites.json');
  const verificationsPath = join(rootDir, 'verifications.json');

  mkdirSync(rootDir, { recursive: true });
  mkdirSync(tenantsRoot, { recursive: true });

  let usersDoc = loadJson(usersPath, null);
  if (!usersDoc || !Array.isArray(usersDoc.users)) {
    usersDoc = { users: [] };
    saveJson(usersPath, usersDoc);
  }

  let resetsDoc = loadJson(resetsPath, null);
  if (!resetsDoc || !Array.isArray(resetsDoc.resets)) {
    resetsDoc = { resets: [] };
  }

  let invitesDoc = loadJson(invitesPath, null);
  if (!invitesDoc || !Array.isArray(invitesDoc.invites)) {
    invitesDoc = { invites: [] };
  }

  let verificationsDoc = loadJson(verificationsPath, null);
  if (!verificationsDoc || !Array.isArray(verificationsDoc.tokens)) {
    verificationsDoc = { tokens: [] };
  }

  const cache = new Map();

  function saveUsers(changedUser = null) {
    saveJson(usersPath, usersDoc);
    if (onUserSave && changedUser) onUserSave(changedUser);
  }
  function saveResets() { saveJson(resetsPath, resetsDoc); }
  function saveInvites() { saveJson(invitesPath, invitesDoc); }
  function saveVerifications() { saveJson(verificationsPath, verificationsDoc); }

  function tenantDir(workspaceId) {
    if (!USER_ID_RE.test(String(workspaceId || ''))) {
      throw new Error('Invalid tenant identifier');
    }
    const dir = resolve(tenantsRoot, workspaceId);
    if (!dir.startsWith(tenantsRoot + sep)) {
      throw new Error('Tenant path escapes boundary');
    }
    return dir;
  }

  function getTenant(workspaceId) {
    const dir = tenantDir(workspaceId);
    if (cache.has(workspaceId)) return cache.get(workspaceId);

    mkdirSync(dir, { recursive: true });
    const configPath = join(dir, 'config.json');
    const storePath = join(dir, 'store.json');

    let config = loadJson(configPath, null);
    if (!config) {
      config = {
        timezone: defaultTimezone,
        pollMinutes: 30,
        doors: [],
        shares: [],
        cleaners: [],
        notifications: {},
        members: [],
        branding: { workspaceName: '', accentColor: '', customDomain: '' },
      };
      saveJson(configPath, config);
    }
    const store = loadJson(storePath, { doors: {}, changes: [], lastPoll: null, completions: {} });
    if (!store.completions || typeof store.completions !== 'object') store.completions = {};

    const ctx = {
      userId: workspaceId,
      workspaceId,
      dir,
      configPath,
      storePath,
      config,
      store,
      saveConfig: () => {
        saveJson(configPath, ctx.config);
        if (onWorkspaceSave) onWorkspaceSave(ctx);
      },
      saveStore: () => {
        saveJson(storePath, ctx.store);
        if (onWorkspaceSave) onWorkspaceSave(ctx);
      },
    };
    cache.set(workspaceId, ctx);
    return ctx;
  }

  /* ---------- Users & Auth ---------- */
  async function createUser({ email, password, name = '' }) {
    const cleanEmail = String(email || '').trim().toLowerCase();
    if (!isValidEmail(cleanEmail)) {
      return { ok: false, status: 400, error: 'Enter a valid email address.' };
    }
    const rawPw = String(password || '');
    if (rawPw.length < 8) {
      return { ok: false, status: 400, error: 'Password must be at least 8 characters.' };
    }
    if (Buffer.byteLength(rawPw, 'utf8') > 72) {
      return { ok: false, status: 400, error: 'Password must be 72 bytes or fewer.' };
    }
    if (usersDoc.users.some(u => u.email === cleanEmail)) {
      return { ok: false, status: 409, error: 'An account with that email already exists.' };
    }

    const cleanName = String(name || '').trim().slice(0, 80) || cleanEmail.split('@')[0];
    let id = 'u_' + randomBytes(8).toString('hex');
    while (usersDoc.users.some(u => u.id === id)) {
      id = 'u_' + randomBytes(8).toString('hex');
    }

    const passwordHash = await bcrypt.hash(rawPw, BCRYPT_ROUNDS);
    // Check again: another signup for the same email can finish while bcrypt runs.
    if (usersDoc.users.some(u => u.email === cleanEmail)) {
      return { ok: false, status: 409, error: 'An account with that email already exists.' };
    }
    while (usersDoc.users.some(u => u.id === id)) id = 'u_' + randomBytes(8).toString('hex');
    const record = {
      id,
      email: cleanEmail,
      name: cleanName,
      passwordHash,
      tokenVersion: 0,
      plan: 'free',
      propertyLimit: FREE_PROPERTY_LIMIT,
      activeWorkspaceId: id,
      createdAt: new Date().toISOString(),
    };
    usersDoc.users.push(record);
    saveUsers(record);

    // Provision the user's isolated workspace directory immediately.
    const ctx = getTenant(id);
    if (onWorkspaceSave) onWorkspaceSave(ctx);
    return { ok: true, user: sanitizeUser(record), tokenVersion: record.tokenVersion };
  }

  async function verifyUser({ email, password }) {
    const cleanEmail = String(email || '').trim().toLowerCase();
    const rawPw = String(password || '');
    const record = usersDoc.users.find(u => u.email === cleanEmail) || null;
    if (!record || !rawPw || !record.passwordHash) {
      await bcrypt.compare(rawPw || 'x', DUMMY_HASH);
      return null;
    }
    const match = await bcrypt.compare(rawPw, record.passwordHash);
    return match ? sanitizeUser(record) : null;
  }

  function findOrCreateGoogleUser({ firebaseUid, email, name = '', emailVerified = true }) {
    const cleanUid = String(firebaseUid || '').trim();
    const cleanEmail = String(email || '').trim().toLowerCase();
    if (!cleanUid || !isValidEmail(cleanEmail)) {
      return { ok: false, status: 400, error: 'Google account did not return a valid email address.' };
    }
    let record = usersDoc.users.find(u => u.firebaseUid === cleanUid) || null;
    if (!record) {
      const byEmail = usersDoc.users.find(u => u.email === cleanEmail) || null;
      // Only link an existing account by email when Firebase has verified that email;
      // otherwise anyone who can register the address elsewhere could sign in as its owner.
      if (byEmail && !emailVerified) {
        return { ok: false, status: 409, error: 'An account with that email already exists. Sign in with your password, or verify this email with Google first.' };
      }
      record = byEmail;
    }
    if (record) {
      record.firebaseUid = cleanUid;
      if (emailVerified) record.emailVerified = true;
      if (!record.name && name) record.name = String(name).trim().slice(0, 80);
      saveUsers(record);
      const ctx = getTenant(record.id);
      if (onWorkspaceSave) onWorkspaceSave(ctx);
      return { ok: true, user: sanitizeUser(record), tokenVersion: record.tokenVersion || 0, created: false };
    }
    let id = 'u_' + randomBytes(8).toString('hex');
    while (usersDoc.users.some(u => u.id === id)) {
      id = 'u_' + randomBytes(8).toString('hex');
    }
    record = {
      id,
      email: cleanEmail,
      name: String(name || '').trim().slice(0, 80) || cleanEmail.split('@')[0],
      passwordHash: '',
      firebaseUid: cleanUid,
      emailVerified: Boolean(emailVerified),
      tokenVersion: 0,
      plan: 'free',
      propertyLimit: FREE_PROPERTY_LIMIT,
      activeWorkspaceId: id,
      createdAt: new Date().toISOString(),
    };
    usersDoc.users.push(record);
    saveUsers(record);
    const ctx = getTenant(id);
    if (onWorkspaceSave) onWorkspaceSave(ctx);
    return { ok: true, user: sanitizeUser(record), tokenVersion: 0, created: true };
  }

  function updateProfile(userId, { name }) {
    const user = getRawUserById(userId);
    if (!user) return { ok: false, status: 404, error: 'Account not found.' };
    const clean = String(name || '').trim().slice(0, 80);
    if (!clean) return { ok: false, status: 400, error: 'Enter a display name.' };
    user.name = clean;
    saveUsers(user);
    return { ok: true, user: sanitizeUser(user) };
  }

  async function changePassword(userId, { currentPassword, newPassword }) {
    const user = getRawUserById(userId);
    if (!user) return { ok: false, status: 404, error: 'Account not found.' };
    const rawNew = String(newPassword || '');
    if (rawNew.length < 8) return { ok: false, status: 400, error: 'New password must be at least 8 characters.' };
    if (Buffer.byteLength(rawNew, 'utf8') > 72) return { ok: false, status: 400, error: 'Password must be 72 bytes or fewer.' };
    if (user.passwordHash) {
      const okCur = await bcrypt.compare(String(currentPassword || ''), user.passwordHash);
      if (!okCur) return { ok: false, status: 401, error: 'Current password is incorrect.' };
    }
    user.passwordHash = await bcrypt.hash(rawNew, BCRYPT_ROUNDS);
    user.tokenVersion = (Number(user.tokenVersion) || 0) + 1;
    saveUsers(user);
    return { ok: true, user: sanitizeUser(user), tokenVersion: user.tokenVersion };
  }

  function createEmailVerification(userId) {
    const user = getRawUserById(userId);
    if (!user) return { ok: false, status: 404, error: 'Account not found.' };
    const now = Date.now();
    verificationsDoc.tokens = verificationsDoc.tokens.filter(t => !t.used && t.expiresAt > now && t.userId !== user.id);
    const rawToken = randomBytes(32).toString('base64url');
    verificationsDoc.tokens.push({
      userId: user.id,
      tokenHash: sha256(rawToken),
      expiresAt: now + VERIFY_TTL_MS,
      used: false,
      createdAt: new Date(now).toISOString(),
    });
    saveVerifications();
    return { ok: true, user: sanitizeUser(user), token: rawToken };
  }

  function consumeEmailVerification(rawToken) {
    const tok = String(rawToken || '').trim();
    if (!tok) return { ok: false, status: 400, error: 'Missing verification token.' };
    const now = Date.now();
    const targetHash = sha256(tok);
    const entry = verificationsDoc.tokens.find(t => !t.used && t.expiresAt > now && eqSecret(t.tokenHash, targetHash));
    if (!entry) return { ok: false, status: 400, error: 'This verification link is invalid or has expired.' };
    const user = getRawUserById(entry.userId);
    if (!user) return { ok: false, status: 404, error: 'Account not found.' };
    entry.used = true;
    saveVerifications();
    user.emailVerified = true;
    saveUsers(user);
    return { ok: true, user: sanitizeUser(user) };
  }

  function createLocalBackup(workspaceId, trigger = 'manual', snapshot = null) {
    const ctx = getTenant(workspaceId);
    const bDir = join(ctx.dir, 'backups');
    mkdirSync(bDir, { recursive: true });
    const at = new Date().toISOString();
    const id = at.replace(/[:.]/g, '-') + '-' + String(trigger || 'manual').replace(/[^a-z0-9]/gi, '');
    const payload = snapshot || {
      exportedAt: at,
      workspaceId,
      config: ctx.config,
      store: {
        lastPoll: ctx.store.lastPoll || null,
        completions: ctx.store.completions || {},
        doors: ctx.store.doors || {},
      },
    };
    saveJson(join(bDir, id + '.json'), payload);
    const files = readdirSync(bDir).filter(f => f.endsWith('.json')).sort().reverse();
    for (const stale of files.slice(15)) {
      try { rmSync(join(bDir, stale), { force: true }); } catch {}
    }
    return { id, trigger, createdAt: at };
  }

  function listLocalBackups(workspaceId, limit = 15) {
    const ctx = getTenant(workspaceId);
    const bDir = join(ctx.dir, 'backups');
    if (!existsSync(bDir)) return [];
    const files = readdirSync(bDir).filter(f => f.endsWith('.json')).sort().reverse().slice(0, limit);
    return files.map(f => {
      const id = f.replace(/\.json$/, '');
      const parts = id.split('-');
      const trigger = parts[parts.length - 1] || 'manual';
      const data = loadJson(join(bDir, f), {});
      return { id, trigger, createdAt: data.exportedAt || null };
    });
  }

  async function deleteAccount(userId, { password = '', confirmText = '', bypassAuth = false } = {}) {
    const user = getRawUserById(userId);
    if (!user) return { ok: false, status: 404, error: 'Account not found.' };
    if (!bypassAuth) {
      if (user.passwordHash) {
        const okPw = await bcrypt.compare(String(password || ''), user.passwordHash);
        if (!okPw) return { ok: false, status: 401, error: 'Enter your current password to delete your account.' };
      } else if (String(confirmText || '').trim().toUpperCase() !== 'DELETE') {
        return { ok: false, status: 400, error: 'Type DELETE to confirm account deletion.' };
      }
    }

    // Remove this user from any shared workspaces they joined.
    for (const other of usersDoc.users) {
      if (other.id === user.id) continue;
      const t = getTenant(other.id);
      if (Array.isArray(t.config.members)) {
        const before = t.config.members.length;
        t.config.members = t.config.members.filter(m => m.userId !== user.id);
        if (t.config.members.length !== before) t.saveConfig();
      }
      if (other.activeWorkspaceId === user.id) {
        other.activeWorkspaceId = other.id;
      }
    }

    // Prune invites, resets, and email verifications for this user/workspace.
    invitesDoc.invites = invitesDoc.invites.filter(i => i.workspaceId !== user.id && i.email !== user.email);
    saveInvites();
    resetsDoc.resets = resetsDoc.resets.filter(r => r.userId !== user.id);
    saveResets();
    verificationsDoc.tokens = verificationsDoc.tokens.filter(t => t.userId !== user.id);
    saveVerifications();

    const dir = tenantDir(user.id);
    cache.delete(user.id);
    try { rmSync(dir, { recursive: true, force: true }); } catch {}

    const ownerUid = user.firebaseUid || user.id;
    usersDoc.users = usersDoc.users.filter(u => u.id !== user.id);
    saveUsers();
    return { ok: true, workspaceId: user.id, ownerUid, email: user.email };
  }

  function getRawUserById(userId) {
    if (!USER_ID_RE.test(String(userId || ''))) return null;
    return usersDoc.users.find(u => u.id === userId) || null;
  }

  function getUserById(userId) {
    return sanitizeUser(getRawUserById(userId));
  }

  /* Signing out ends every session this account has: tokens carry the version they
     were signed with, and a token with an older version is refused. */
  function revokeSessions(userId) {
    const user = getRawUserById(userId);
    if (!user) return { ok: false };
    user.tokenVersion = (Number(user.tokenVersion) || 0) + 1;
    saveUsers(user);
    return { ok: true, tokenVersion: user.tokenVersion };
  }

  function getTokenVersion(userId) {
    const r = getRawUserById(userId);
    return r ? (Number(r.tokenVersion) || 0) : 0;
  }

  function findRawUserByEmail(email) {
    const clean = String(email || '').trim().toLowerCase();
    if (!clean) return null;
    return usersDoc.users.find(u => u.email === clean) || null;
  }

  function findRawUserByStripeCustomerId(customerId) {
    if (!customerId) return null;
    return usersDoc.users.find(u => u.stripeCustomerId && u.stripeCustomerId === String(customerId)) || null;
  }

  /* ---------- Password Reset (single-use, 30-min TTL, hashed on disk) ---------- */
  function createPasswordReset(email) {
    const now = Date.now();
    // Prune expired or used records
    resetsDoc.resets = resetsDoc.resets.filter(r => !r.used && r.expiresAt > now);
    const user = findRawUserByEmail(email);
    if (!user) {
      saveResets();
      return null;
    }
    const rawToken = randomBytes(32).toString('base64url');
    resetsDoc.resets.push({
      userId: user.id,
      tokenHash: sha256(rawToken),
      expiresAt: now + RESET_TTL_MS,
      used: false,
      createdAt: new Date(now).toISOString(),
    });
    saveResets();
    return { user: sanitizeUser(user), token: rawToken };
  }

  async function consumePasswordReset({ token, newPassword }) {
    const rawPw = String(newPassword || '');
    if (rawPw.length < 8) {
      return { ok: false, status: 400, error: 'Password must be at least 8 characters.' };
    }
    if (Buffer.byteLength(rawPw, 'utf8') > 72) {
      return { ok: false, status: 400, error: 'Password must be 72 bytes or fewer.' };
    }
    const cleanTok = String(token || '').trim();
    if (cleanTok.length < 20) {
      return { ok: false, status: 400, error: 'This reset link is invalid or has expired.' };
    }
    const digest = sha256(cleanTok);
    const now = Date.now();
    const rec = resetsDoc.resets.find(r => !r.used && r.expiresAt > now && eqSecret(r.tokenHash, digest));
    if (!rec) {
      return { ok: false, status: 400, error: 'This reset link is invalid or has expired.' };
    }
    const user = getRawUserById(rec.userId);
    if (!user) {
      return { ok: false, status: 400, error: 'Account not found.' };
    }
    user.passwordHash = await bcrypt.hash(rawPw, BCRYPT_ROUNDS);
    user.tokenVersion = (Number(user.tokenVersion) || 0) + 1;
    // Mark this token and any other open tokens for the same user as used
    for (const r of resetsDoc.resets) {
      if (r.userId === user.id) r.used = true;
    }
    resetsDoc.resets = resetsDoc.resets.filter(r => !r.used && r.expiresAt > now);
    saveUsers(user);
    saveResets();
    return { ok: true, user: sanitizeUser(user), tokenVersion: user.tokenVersion };
  }

  /* ---------- Billing Helpers ---------- */
  function upgradeUserToPro(userId, { source = 'stripe', stripeCustomerId = null, stripeSubscriptionId = null, subscriptionStatus = null, licenseLabel = null, eventCreated = null } = {}) {
    const record = getRawUserById(userId);
    if (!record) return null;
    record.plan = 'pro';
    record.propertyLimit = null;
    record.billingSource = source;
    if (stripeCustomerId) record.stripeCustomerId = String(stripeCustomerId);
    if (stripeSubscriptionId && String(stripeSubscriptionId) !== String(record.stripeSubscriptionId || '')) record.stripeEventAt = 0;
    if (stripeSubscriptionId) record.stripeSubscriptionId = String(stripeSubscriptionId);
    if (Number(eventCreated)) record.stripeEventAt = Math.max(Number(eventCreated), Number(record.stripeEventAt) || 0);
    if (subscriptionStatus) record.subscriptionStatus = String(subscriptionStatus);
    if (licenseLabel) record.licenseLabel = String(licenseLabel);
    if (!record.upgradedAt) record.upgradedAt = new Date().toISOString();
    saveUsers(record);
    return sanitizeUser(record);
  }

  /* Stripe does not promise event order, and events for an older subscription can
     still arrive. So an event is ignored when it is about a subscription other than the
     account's current one and would end access, when it is older than the last event
     applied for that subscription, or when it would take an active subscription back to
     "incomplete" (a state a subscription only has before its first payment). */
  function syncStripeSubscription({ userId = null, stripeCustomerId = null, stripeSubscriptionId = null, subscriptionStatus = 'canceled', active = false, eventCreated = null } = {}) {
    const record = (userId && getRawUserById(userId)) || findRawUserByStripeCustomerId(stripeCustomerId);
    if (!record) return null;
    const subId = stripeSubscriptionId ? String(stripeSubscriptionId) : null;
    const current = record.stripeSubscriptionId ? String(record.stripeSubscriptionId) : null;
    const at = Number(eventCreated) || 0;
    const ignore = (why) => ({ ...sanitizeUser(record), ignored: why });
    // A subscription already ended: a late "updated" for it must not bring access back.
    if (subId && !current && subId === record.stripeEndedSubscriptionId
        && (!at || !record.stripeEventAt || at <= record.stripeEventAt)) return ignore('event for a subscription that already ended');
    if (subId && current && subId !== current) {
      if (!active) return ignore('event for an older subscription');
      // Only a subscription newer than the current one's last event replaces it: a late
      // "active" for an older subscription must not take over from the current one.
      if (at && record.stripeEventAt && at <= record.stripeEventAt) return ignore('older than the current subscription');
      record.stripeEventAt = 0; // a new subscription replaces the old one
    } else if (subId && subId === current) {
      if (at && record.stripeEventAt && at < record.stripeEventAt) return ignore('older than the last event applied');
      if (/^incomplete/.test(String(subscriptionStatus)) && isActiveStatus(record.subscriptionStatus))
        return ignore('an active subscription does not go back to incomplete');
    }
    if (at) record.stripeEventAt = Math.max(at, Number(record.stripeEventAt) || 0);
    if (stripeCustomerId) record.stripeCustomerId = String(stripeCustomerId);
    if (stripeSubscriptionId) record.stripeSubscriptionId = String(stripeSubscriptionId);
    record.subscriptionStatus = String(subscriptionStatus || 'canceled');

    if (active) {
      record.plan = 'pro';
      record.propertyLimit = null;
      if (record.billingSource !== 'license') record.billingSource = 'stripe';
      if (!record.upgradedAt) record.upgradedAt = new Date().toISOString();
    } else if (record.billingSource !== 'license') {
      record.plan = 'free';
      record.propertyLimit = FREE_PROPERTY_LIMIT;
      if (subscriptionStatus === 'canceled') {
        record.stripeEndedSubscriptionId = record.stripeSubscriptionId || subId;
        record.stripeSubscriptionId = null;
      }
    }
    saveUsers(record);
    return sanitizeUser(record);
  }

  function clearStripeCustomer(userId) {
    const record = getRawUserById(userId);
    if (!record) return null;
    record.stripeCustomerId = null;
    record.stripeSubscriptionId = null;
    if (record.billingSource === 'stripe' && record.plan !== 'pro') {
      record.subscriptionStatus = null;
    }
    saveUsers(record);
    return sanitizeUser(record);
  }

  /* ---------- Branding & Custom Domains ---------- */
  function getBranding(workspaceId) {
    const ctx = getTenant(workspaceId);
    const owner = getRawUserById(workspaceId);
    const b = ctx.config.branding || {};
    const accentColor = isValidHexColor(b.accentColor) ? b.accentColor : '';
    const customDomain = (owner?.plan === 'pro' && b.customDomain) ? b.customDomain : '';
    return {
      workspaceName: String(b.workspaceName || '').trim() || (owner?.name ? `${owner.name}'s Board` : 'Turn Board'),
      customWorkspaceName: String(b.workspaceName || '').trim(),
      accentColor,
      customDomain,
    };
  }

  function updateBranding(workspaceId, { workspaceName, accentColor, customDomain }) {
    const ctx = getTenant(workspaceId);
    const owner = getRawUserById(workspaceId);
    const isPro = owner?.plan === 'pro';
    ctx.config.branding ||= { workspaceName: '', accentColor: '', customDomain: '' };

    if (workspaceName !== undefined) {
      ctx.config.branding.workspaceName = String(workspaceName || '').trim().slice(0, 60);
    }
    if (accentColor !== undefined) {
      const c = String(accentColor || '').trim();
      if (c && !isValidHexColor(c)) {
        return { ok: false, status: 400, error: 'Accent color must be a 6-digit hex code like #0f7b6c.' };
      }
      ctx.config.branding.accentColor = c;
    }
    if (customDomain !== undefined) {
      const norm = normalizeCustomDomain(customDomain);
      if (norm === null) {
        return { ok: false, status: 400, error: 'Enter a valid domain name like schedule.yourcompany.com.' };
      }
      if (norm && !isPro) {
        return {
          ok: false,
          status: 403,
          code: 'PRO_REQUIRED',
          error: 'Custom domains require Turn Board Pro. Upgrade in Plan & Billing to connect your own domain.',
        };
      }
      if (norm) {
        // Ensure uniqueness across all workspaces
        for (const u of usersDoc.users) {
          if (u.id === workspaceId) continue;
          const other = getTenant(u.id);
          if (other.config.branding?.customDomain === norm) {
            return { ok: false, status: 409, error: 'That custom domain is already connected to another workspace.' };
          }
        }
      }
      ctx.config.branding.customDomain = norm;
    }
    ctx.saveConfig();
    return { ok: true, branding: getBranding(workspaceId) };
  }

  function findTenantByCustomDomain(rawHost) {
    const norm = normalizeCustomDomain(rawHost);
    if (!norm) return null;
    for (const u of usersDoc.users) {
      if (u.plan !== 'pro') continue;
      const ctx = getTenant(u.id);
      if (ctx.config.branding?.customDomain === norm) {
        return { ctx, owner: sanitizeUser(u), branding: getBranding(u.id) };
      }
    }
    return null;
  }

  /* ---------- Team Workspaces, Roles & Invites ---------- */
  function getRoleInWorkspace(userId, workspaceId) {
    if (!USER_ID_RE.test(String(userId || '')) || !USER_ID_RE.test(String(workspaceId || ''))) return null;
    if (userId === workspaceId) return 'owner';
    if (!getRawUserById(workspaceId)) return null;
    const ctx = getTenant(workspaceId);
    const m = (ctx.config.members || []).find(x => x.userId === userId);
    return m && TEAM_ROLES.includes(m.role) ? m.role : null;
  }

  function listWorkspacesForUser(userId) {
    const out = [];
    for (const u of usersDoc.users) {
      const role = getRoleInWorkspace(userId, u.id);
      if (!role) continue;
      const b = getBranding(u.id);
      out.push({
        id: u.id,
        name: b.workspaceName,
        role,
        ownerEmail: u.email,
        plan: u.plan === 'pro' ? 'pro' : 'free',
        accentColor: b.accentColor,
        customDomain: b.customDomain,
      });
    }
    return out;
  }

  function getActiveWorkspaceId(userId) {
    const u = getRawUserById(userId);
    if (!u) return null;
    if (u.activeWorkspaceId && getRoleInWorkspace(userId, u.activeWorkspaceId)) {
      return u.activeWorkspaceId;
    }
    return userId;
  }

  function setActiveWorkspace(userId, workspaceId) {
    const u = getRawUserById(userId);
    if (!u) return { ok: false, status: 404, error: 'Account not found.' };
    const role = getRoleInWorkspace(userId, workspaceId);
    if (!role) return { ok: false, status: 403, error: 'You do not have access to that workspace.' };
    u.activeWorkspaceId = workspaceId;
    saveUsers(u);
    return { ok: true, workspaceId, role };
  }

  function listTeam(workspaceId) {
    const ctx = getTenant(workspaceId);
    const owner = getRawUserById(workspaceId);
    const members = [];
    if (owner) {
      members.push({
        userId: owner.id,
        name: owner.name || owner.email,
        email: owner.email,
        role: 'owner',
        joinedAt: owner.createdAt,
      });
    }
    for (const m of (ctx.config.members || [])) {
      const u = getRawUserById(m.userId);
      if (!u) continue;
      members.push({
        userId: u.id,
        name: u.name || u.email,
        email: u.email,
        role: m.role,
        joinedAt: m.joinedAt,
      });
    }
    const now = Date.now();
    const invites = invitesDoc.invites
      .filter(i => i.workspaceId === workspaceId && !i.acceptedAt && i.expiresAt > now)
      .map(i => ({
        id: i.id,
        email: i.email,
        role: i.role,
        createdAt: i.createdAt,
        expiresAt: new Date(i.expiresAt).toISOString(),
      }));
    return { members, invites };
  }

  function createInvite({ workspaceId, email, role = 'cohost', createdBy }) {
    const cleanEmail = String(email || '').trim().toLowerCase();
    if (!isValidEmail(cleanEmail)) {
      return { ok: false, status: 400, error: 'Enter a valid email address.' };
    }
    const cleanRole = TEAM_ROLES.includes(role) ? role : null;
    if (!cleanRole) {
      return { ok: false, status: 400, error: 'Role must be cohost or viewer.' };
    }
    const owner = getRawUserById(workspaceId);
    if (owner && owner.email === cleanEmail) {
      return { ok: false, status: 400, error: 'The workspace owner is already a member.' };
    }
    const ctx = getTenant(workspaceId);
    const existingUser = findRawUserByEmail(cleanEmail);
    if (existingUser && (ctx.config.members || []).some(m => m.userId === existingUser.id)) {
      return { ok: false, status: 409, error: 'That person is already a member of this workspace.' };
    }
    const now = Date.now();
    // Replace any existing open invite for this email on the same workspace
    invitesDoc.invites = invitesDoc.invites.filter(
      i => !(i.workspaceId === workspaceId && i.email === cleanEmail && !i.acceptedAt)
    );
    const rawToken = randomBytes(24).toString('base64url');
    const invite = {
      id: 'inv_' + randomBytes(6).toString('hex'),
      workspaceId,
      email: cleanEmail,
      role: cleanRole,
      tokenHash: sha256(rawToken),
      createdBy,
      createdAt: new Date(now).toISOString(),
      expiresAt: now + INVITE_TTL_MS,
      acceptedAt: null,
    };
    invitesDoc.invites.push(invite);
    saveInvites();
    return {
      ok: true,
      token: rawToken,
      invite: { id: invite.id, email: invite.email, role: invite.role, createdAt: invite.createdAt },
    };
  }

  function revokeInvite({ workspaceId, inviteId }) {
    const before = invitesDoc.invites.length;
    invitesDoc.invites = invitesDoc.invites.filter(i => !(i.workspaceId === workspaceId && i.id === inviteId));
    if (invitesDoc.invites.length === before) {
      return { ok: false, status: 404, error: 'Invite not found.' };
    }
    saveInvites();
    return { ok: true };
  }

  function inspectInvite(rawToken) {
    const clean = String(rawToken || '').trim();
    if (clean.length < 16) return null;
    const digest = sha256(clean);
    const now = Date.now();
    const inv = invitesDoc.invites.find(i => !i.acceptedAt && i.expiresAt > now && eqSecret(i.tokenHash, digest));
    if (!inv) return null;
    const b = getBranding(inv.workspaceId);
    const owner = getRawUserById(inv.workspaceId);
    return {
      id: inv.id,
      workspaceId: inv.workspaceId,
      workspaceName: b.workspaceName,
      ownerName: owner?.name || owner?.email || 'Workspace owner',
      email: inv.email,
      role: inv.role,
      expiresAt: new Date(inv.expiresAt).toISOString(),
    };
  }

  function acceptInvite({ rawToken, userId }) {
    const user = getRawUserById(userId);
    if (!user) return { ok: false, status: 401, error: 'Sign in first.' };
    const clean = String(rawToken || '').trim();
    if (clean.length < 16) return { ok: false, status: 400, error: 'Invite link is invalid or has expired.' };
    const digest = sha256(clean);
    const now = Date.now();
    const inv = invitesDoc.invites.find(i => !i.acceptedAt && i.expiresAt > now && eqSecret(i.tokenHash, digest));
    if (!inv) return { ok: false, status: 400, error: 'Invite link is invalid or has expired.' };
    if (user.email.toLowerCase() !== inv.email.toLowerCase()) {
      return {
        ok: false,
        status: 403,
        error: `This invite was sent to ${inv.email}. Sign in or create an account with that email to accept.`,
      };
    }
    const ctx = getTenant(inv.workspaceId);
    ctx.config.members ||= [];
    if (inv.workspaceId !== userId) {
      const existing = ctx.config.members.find(m => m.userId === userId);
      if (existing) existing.role = inv.role;
      else ctx.config.members.push({ userId, role: inv.role, joinedAt: new Date(now).toISOString() });
      ctx.saveConfig();
    }
    inv.acceptedAt = new Date(now).toISOString();
    saveInvites();
    user.activeWorkspaceId = inv.workspaceId;
    saveUsers(user);
    return { ok: true, workspaceId: inv.workspaceId, role: inv.role };
  }

  function updateMemberRole({ workspaceId, targetUserId, role }) {
    if (targetUserId === workspaceId) {
      return { ok: false, status: 400, error: 'Cannot change the workspace owner role.' };
    }
    if (!TEAM_ROLES.includes(role)) {
      return { ok: false, status: 400, error: 'Role must be cohost or viewer.' };
    }
    const ctx = getTenant(workspaceId);
    const m = (ctx.config.members || []).find(x => x.userId === targetUserId);
    if (!m) return { ok: false, status: 404, error: 'Member not found.' };
    m.role = role;
    ctx.saveConfig();
    return { ok: true };
  }

  function removeMember({ workspaceId, targetUserId }) {
    if (targetUserId === workspaceId) {
      return { ok: false, status: 400, error: 'Cannot remove the workspace owner.' };
    }
    const ctx = getTenant(workspaceId);
    const before = (ctx.config.members || []).length;
    ctx.config.members = (ctx.config.members || []).filter(x => x.userId !== targetUserId);
    if (ctx.config.members.length === before) {
      return { ok: false, status: 404, error: 'Member not found.' };
    }
    ctx.saveConfig();
    const target = getRawUserById(targetUserId);
    if (target && target.activeWorkspaceId === workspaceId) {
      target.activeWorkspaceId = target.id;
      saveUsers(target);
    }
    return { ok: true };
  }

  function listAllUsers() {
    return usersDoc.users.map(sanitizeUser);
  }

  function listUserIds() {
    return usersDoc.users.map(u => u.id);
  }

  function findTenantByShareToken(tok) {
    if (!tok) return null;
    for (const u of usersDoc.users) {
      const ctx = getTenant(u.id);
      const sh = (ctx.config.shares || []).find(s => eqSecret(s.token, tok));
      if (sh) return { ctx, share: sh };
    }
    return null;
  }

  function findTenantByCleanerToken(tok) {
    if (!tok) return null;
    for (const u of usersDoc.users) {
      const ctx = getTenant(u.id);
      const c = (ctx.config.cleaners || []).find(x => eqSecret(x.token, tok));
      if (c) return { ctx, cleaner: c };
    }
    return null;
  }

  function findTenantByWebhookSecret(given) {
    if (!given) return null;
    const givenBuf = Buffer.from(String(given));
    for (const u of usersDoc.users) {
      const ctx = getTenant(u.id);
      const want = ctx.config.webhook?.secret || '';
      if (!want) continue;
      const wantBuf = Buffer.from(want);
      if (givenBuf.length === wantBuf.length && timingSafeEqual(givenBuf, wantBuf)) {
        return ctx;
      }
    }
    return null;
  }

  return {
    rootDir,
    tenantsRoot,
    usersPath,
    exists: (userId) => existsSync(tenantDir(userId)),
    tenantDir,
    getTenant,
    createUser,
    verifyUser,
    findOrCreateGoogleUser,
    updateProfile,
    changePassword,
    createEmailVerification,
    consumeEmailVerification,
    createLocalBackup,
    listLocalBackups,
    deleteAccount,
    getUserById,
    getRawUserById,
    getTokenVersion,
    revokeSessions,
    createPasswordReset,
    consumePasswordReset,
    upgradeUserToPro,
    syncStripeSubscription,
    clearStripeCustomer,
    getBranding,
    updateBranding,
    findTenantByCustomDomain,
    getRoleInWorkspace,
    listWorkspacesForUser,
    getActiveWorkspaceId,
    setActiveWorkspace,
    listTeam,
    createInvite,
    revokeInvite,
    inspectInvite,
    acceptInvite,
    updateMemberRole,
    removeMember,
    listUserIds,
    listAllUsers,
    findTenantByShareToken,
    findTenantByCleanerToken,
    findTenantByWebhookSecret,
  };
}
