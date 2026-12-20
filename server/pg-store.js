// Cloud SQL (PostgreSQL) via Drizzle ORM + Firebase Admin Auth runtime bridge
// for Turn Board's native ESM Node.js server.
// Uses structured SQL_* env vars (Object Method) with zero eager startup probes.
import { createHash } from 'node:crypto';
import { existsSync, mkdirSync, readFileSync, renameSync, writeFileSync } from 'node:fs';
import { join, resolve, sep } from 'node:path';
import { drizzle } from 'drizzle-orm/node-postgres';
import { and, desc, eq, ne } from 'drizzle-orm';
import { boolean, jsonb, pgTable, serial, text, timestamp, uniqueIndex } from 'drizzle-orm/pg-core';
import pg from 'pg';
import { initializeApp, getApps, getApp } from 'firebase-admin/app';
import { getAuth } from 'firebase-admin/auth';
import firebaseConfig from '../firebase-applet-config.json' with { type: 'json' };

const { Pool } = pg;

/* Postgres writes for one key run one after another, in the order they were asked
   for. Without this two quick writes race, and the older one can land last. */
const sqlLanes = new Map();
export function sqlLane(key, task) {
  const prev = sqlLanes.get(key) || Promise.resolve();
  const run = prev.then(task);
  const tail = run.catch(() => {});
  sqlLanes.set(key, tail);
  tail.then(() => { if (sqlLanes.get(key) === tail) sqlLanes.delete(key); });
  return run;
}

/* Run task for key now, or, if it is already running, once more right after it ends.
   Any number of calls made during a run collapse into that one extra run, and the
   task reads its data when it starts, so the last write always holds the newest copy. */
const latestRuns = new Map();
export function runLatest(key, task, onError = () => {}) {
  const st = latestRuns.get(key);
  if (st) { st.again = true; return st.done; }
  const me = { again: false, done: null };
  latestRuns.set(key, me);
  me.done = (async () => {
    do {
      me.again = false;
      try { await task(); } catch (e) { onError(e); }
    } while (me.again);
    latestRuns.delete(key);
  })();
  return me.done;
}

/* Drizzle's query errors carry the full SQL and every parameter (workspace config with
   API keys and tokens, password hashes, photos) in their message. Log only the database
   driver's own code and message. */
export function sqlErrorSummary(error) {
  const root = error?.cause && typeof error.cause === 'object' ? error.cause : error;
  const code = root?.code ? `[${root.code}] ` : '';
  let msg = String(root?.message || error?.message || error || 'unknown error');
  if (/^Failed query:/i.test(msg)) msg = 'query failed';
  return (code + msg.split('\n')[0]).slice(0, 300);
}
const USER_ID_RE = /^u_[a-f0-9]{16}$/;
export const SQL_BACKUP_KEEP = 30;

/* What goes into workspaces.store_json. A photo is left out only once its
   completion row is confirmed in turnover_completions (sqlSynced); until then
   the workspace row keeps it so restore can never lose it. */
export function storeJsonForSql(store) {
  const completions = {};
  for (const [id, c] of Object.entries(store?.completions || {})) {
    if (!c || typeof c !== 'object') continue;
    if (c.photoDataUrl && !c.sqlSynced) { completions[id] = c; continue; }
    const { photoDataUrl, ...rest } = c;
    completions[id] = { ...rest, hasPhoto: Boolean(photoDataUrl || c.hasPhoto) };
  }
  return { ...(store || {}), completions };
}

export const usersTable = pgTable('users', {
  id: serial('id').primaryKey(),
  uid: text('uid').notNull().unique(),
  userId: text('user_id'),
  email: text('email').notNull(),
  name: text('name').notNull().default(''),
  plan: text('plan').notNull().default('free'),
  emailVerified: boolean('email_verified').notNull().default(false),
  authJson: jsonb('auth_json'),
  createdAt: timestamp('created_at').defaultNow().notNull(),
  updatedAt: timestamp('updated_at').defaultNow().notNull(),
});

export const workspacesTable = pgTable('workspaces', {
  id: text('id').primaryKey(),
  ownerUid: text('owner_uid').notNull(),
  name: text('name').notNull().default('Turn Board'),
  accentColor: text('accent_color').notNull().default(''),
  customDomain: text('custom_domain').notNull().default(''),
  plan: text('plan').notNull().default('free'),
  configJson: jsonb('config_json').notNull(),
  storeJson: jsonb('store_json').notNull(),
  updatedAt: timestamp('updated_at').defaultNow().notNull(),
});

export const turnoverCompletionsTable = pgTable('turnover_completions', {
  id: serial('id').primaryKey(),
  workspaceId: text('workspace_id').notNull(),
  jobId: text('job_id').notNull(),
  doorId: text('door_id').notNull(),
  doorName: text('door_name').notNull(),
  date: text('date').notNull(),
  cleanerName: text('cleaner_name').notNull(),
  checklistJson: jsonb('checklist_json').notNull(),
  note: text('note').notNull().default(''),
  photoDataUrl: text('photo_data_url').notNull().default(''),
  completedAt: timestamp('completed_at').defaultNow().notNull(),
}, (t) => [
  // Job IDs are `${propertyId}:${eventUid}`, so two workspaces importing the
  // same calendar can share one. Unique per workspace, never globally.
  uniqueIndex('turnover_completions_workspace_job_idx').on(t.workspaceId, t.jobId),
]);

export const workspaceBackupsTable = pgTable('workspace_backups', {
  id: serial('id').primaryKey(),
  workspaceId: text('workspace_id').notNull(),
  trigger: text('trigger').notNull().default('auto'),
  snapshotJson: jsonb('snapshot_json').notNull(),
  createdAt: timestamp('created_at').defaultNow().notNull(),
});

export const smsOptOutsTable = pgTable('sms_opt_outs', {
  phone: text('phone').primaryKey(),
  keyword: text('keyword').notNull().default('STOP'),
  optedOutAt: timestamp('opted_out_at').defaultNow().notNull(),
  updatedAt: timestamp('updated_at').defaultNow().notNull(),
});

const schema = {
  users: usersTable,
  workspaces: workspacesTable,
  turnoverCompletions: turnoverCompletionsTable,
  workspaceBackups: workspaceBackupsTable,
  smsOptOuts: smsOptOutsTable,
};

let cachedDb = null;

export function isSqlConfigured() {
  return Boolean(
    process.env['SQL_HOST'] &&
    process.env['SQL_USER'] &&
    process.env['SQL_PASSWORD'] &&
    process.env['SQL_DB_NAME']
  );
}

export function getDb() {
  if (!isSqlConfigured()) return null;
  if (!cachedDb) {
    if (!globalThis._tbPostgresPool) {
      globalThis._tbPostgresPool = new Pool({
        host: process.env['SQL_HOST'],
        user: process.env['SQL_USER'],
        password: process.env['SQL_PASSWORD'],
        database: process.env['SQL_DB_NAME'],
        port: process.env['SQL_PORT'] ? Number(process.env['SQL_PORT']) : undefined,
        max: 10,
        connectionTimeoutMillis: 15000,
      });
      globalThis._tbPostgresPool.on('error', (err) => {
        console.error('Unexpected error on idle SQL pool client:', sqlErrorSummary(err));
      });
    }
    cachedDb = drizzle(globalThis._tbPostgresPool, { schema });
  }
  return cachedDb;
}

/* Creates the tables this module writes to if they are missing, so a fresh
   Postgres (e.g. Railway) works without a separate migration step. Safe to run
   on every boot: every statement is IF NOT EXISTS. Mirrors src/db/schema.ts. */
export async function ensureSqlSchema() {
  if (!getDb()) return { ok: false, reason: 'sql_not_configured' };
  const pool = globalThis._tbPostgresPool;
  await pool.query(`
    CREATE TABLE IF NOT EXISTS users (
      id serial PRIMARY KEY,
      uid text NOT NULL UNIQUE,
      user_id text,
      email text NOT NULL,
      name text NOT NULL DEFAULT '',
      plan text NOT NULL DEFAULT 'free',
      email_verified boolean NOT NULL DEFAULT false,
      auth_json jsonb,
      created_at timestamp NOT NULL DEFAULT now(),
      updated_at timestamp NOT NULL DEFAULT now()
    );
    CREATE TABLE IF NOT EXISTS workspaces (
      id text PRIMARY KEY,
      owner_uid text NOT NULL,
      name text NOT NULL DEFAULT 'Turn Board',
      accent_color text NOT NULL DEFAULT '',
      custom_domain text NOT NULL DEFAULT '',
      plan text NOT NULL DEFAULT 'free',
      config_json jsonb NOT NULL,
      store_json jsonb NOT NULL,
      updated_at timestamp NOT NULL DEFAULT now()
    );
    CREATE TABLE IF NOT EXISTS turnover_completions (
      id serial PRIMARY KEY,
      workspace_id text NOT NULL,
      job_id text NOT NULL,
      door_id text NOT NULL,
      door_name text NOT NULL,
      date text NOT NULL,
      cleaner_name text NOT NULL,
      checklist_json jsonb NOT NULL,
      note text NOT NULL DEFAULT '',
      photo_data_url text NOT NULL DEFAULT '',
      completed_at timestamp NOT NULL DEFAULT now()
    );
    ALTER TABLE turnover_completions DROP CONSTRAINT IF EXISTS turnover_completions_job_id_unique;
    ALTER TABLE turnover_completions DROP CONSTRAINT IF EXISTS turnover_completions_job_id_key;
    CREATE UNIQUE INDEX IF NOT EXISTS turnover_completions_workspace_job_idx ON turnover_completions (workspace_id, job_id);
    CREATE TABLE IF NOT EXISTS workspace_backups (
      id serial PRIMARY KEY,
      workspace_id text NOT NULL,
      trigger text NOT NULL DEFAULT 'auto',
      snapshot_json jsonb NOT NULL,
      created_at timestamp NOT NULL DEFAULT now()
    );
    CREATE INDEX IF NOT EXISTS workspace_backups_workspace_idx ON workspace_backups (workspace_id, created_at DESC);
    CREATE TABLE IF NOT EXISTS sms_opt_outs (
      phone text PRIMARY KEY,
      keyword text NOT NULL DEFAULT 'STOP',
      opted_out_at timestamp NOT NULL DEFAULT now(),
      updated_at timestamp NOT NULL DEFAULT now()
    );
  `);
  return { ok: true };
}

export function getPublicFirebaseConfig() {
  if (!firebaseConfig || !firebaseConfig.projectId || firebaseConfig.projectId === 'remixed-project-id') {
    return null;
  }
  return {
    projectId: firebaseConfig.projectId,
    appId: firebaseConfig.appId,
    apiKey: firebaseConfig.apiKey,
    authDomain: firebaseConfig.authDomain,
    storageBucket: firebaseConfig.storageBucket,
    messagingSenderId: firebaseConfig.messagingSenderId,
  };
}

let cachedAdminAuth = null;
function getAdminAuth() {
  if (!firebaseConfig?.projectId || firebaseConfig.projectId === 'remixed-project-id') return null;
  if (!cachedAdminAuth) {
    const app = getApps().length
      ? getApp()
      : initializeApp({ projectId: firebaseConfig.projectId });
    cachedAdminAuth = getAuth(app);
  }
  return cachedAdminAuth;
}

export async function verifyFirebaseIdToken(idToken) {
  const adminAuth = getAdminAuth();
  if (!adminAuth) throw new Error('Google sign-in is not configured.');
  try {
    return await adminAuth.verifyIdToken(String(idToken || '').trim());
  } catch (error) {
    console.error('Firebase ID token verification failed:', error);
    throw new Error('Invalid or expired sign-in token.', { cause: error });
  }
}

export async function syncUserToSql({
  uid,
  userId = null,
  email,
  name = '',
  plan = 'free',
  emailVerified = false,
  authJson = null,
}) {
  const db = getDb();
  if (!db) return null;
  try {
    const cleanUid = String(uid || userId || '');
    const cleanUserId = userId ? String(userId) : (USER_ID_RE.test(cleanUid) ? cleanUid : null);
    if (cleanUserId && cleanUid && cleanUid !== cleanUserId) {
      // Remove any pre-link record stored under the internal u_... uid before upserting under firebaseUid.
      await db.delete(usersTable).where(eq(usersTable.uid, cleanUserId));
    }
    const rows = await db
      .insert(usersTable)
      .values({
        uid: cleanUid,
        userId: cleanUserId,
        email,
        name,
        plan,
        emailVerified,
        authJson,
        updatedAt: new Date(),
      })
      .onConflictDoUpdate({
        target: usersTable.uid,
        set: {
          userId: cleanUserId,
          email,
          name,
          plan,
          emailVerified,
          authJson,
          updatedAt: new Date(),
        },
      })
      .returning();
    if (cleanUserId && cleanUid) {
      // A user re-linked to a new Firebase UID (e.g. after a Firebase project change)
      // must not leave an older UID-keyed row behind for the same account.
      await db.delete(usersTable)
        .where(and(eq(usersTable.userId, cleanUserId), ne(usersTable.uid, cleanUid)));
    }
    return rows[0] || null;
  } catch (error) {
    console.error('Database user sync failed:', sqlErrorSummary(error));
    throw new Error('Database write failed. Please try again later.', { cause: error });
  }
}

export async function syncWorkspaceToSql({ id, ownerUid, name, accentColor = '', customDomain = '', plan = 'free', configJson, storeJson }) {
  const db = getDb();
  if (!db) return null;
  try {
    const rows = await db
      .insert(workspacesTable)
      .values({
        id,
        ownerUid,
        name: name || 'Turn Board',
        accentColor,
        customDomain,
        plan,
        configJson,
        storeJson,
        updatedAt: new Date(),
      })
      .onConflictDoUpdate({
        target: workspacesTable.id,
        set: {
          ownerUid,
          name: name || 'Turn Board',
          accentColor,
          customDomain,
          plan,
          configJson,
          storeJson,
          updatedAt: new Date(),
        },
      })
      .returning();
    return rows[0] || null;
  } catch (error) {
    console.error('Database workspace sync failed:', sqlErrorSummary(error));
    throw new Error('Database write failed. Please try again later.', { cause: error });
  }
}

export async function recordCompletionInSql({ workspaceId, jobId, doorId, doorName, date, cleanerName, checklistJson, note = '', photoDataUrl = '' }) {
  const db = getDb();
  if (!db) return null;
  try {
    const rows = await db
      .insert(turnoverCompletionsTable)
      .values({
        workspaceId,
        jobId,
        doorId,
        doorName,
        date,
        cleanerName,
        checklistJson,
        note,
        photoDataUrl,
        completedAt: new Date(),
      })
      .onConflictDoUpdate({
        target: [turnoverCompletionsTable.workspaceId, turnoverCompletionsTable.jobId],
        set: {
          checklistJson,
          note,
          photoDataUrl,
          cleanerName,
          completedAt: new Date(),
        },
      })
      .returning();
    return rows[0] || null;
  } catch (error) {
    console.error('Database completion write failed:', sqlErrorSummary(error));
    throw new Error('Database write failed. Please try again later.', { cause: error });
  }
}

export async function deleteCompletionInSql(workspaceId, jobId) {
  const db = getDb();
  if (!db) return;
  try {
    await db.delete(turnoverCompletionsTable).where(and(
      eq(turnoverCompletionsTable.workspaceId, workspaceId),
      eq(turnoverCompletionsTable.jobId, jobId),
    ));
  } catch (error) {
    console.error('Database completion delete failed:', sqlErrorSummary(error));
    throw new Error('Database write failed. Please try again later.', { cause: error });
  }
}

export async function createBackupInSql({ workspaceId, trigger = 'manual', snapshotJson }) {
  const db = getDb();
  if (!db) return null;
  try {
    const rows = await db
      .insert(workspaceBackupsTable)
      .values({ workspaceId, trigger, snapshotJson })
      .returning({
        id: workspaceBackupsTable.id,
        workspaceId: workspaceBackupsTable.workspaceId,
        trigger: workspaceBackupsTable.trigger,
        createdAt: workspaceBackupsTable.createdAt,
      });
    // Keep only the newest SQL_BACKUP_KEEP snapshots per workspace so
    // 6-hourly auto backups don't grow the database forever.
    try {
      await globalThis._tbPostgresPool.query(
        `DELETE FROM workspace_backups
          WHERE workspace_id = $1
            AND id NOT IN (
              SELECT id FROM workspace_backups
               WHERE workspace_id = $1
               ORDER BY created_at DESC, id DESC
               LIMIT $2)`,
        [workspaceId, SQL_BACKUP_KEEP],
      );
    } catch (pruneErr) {
      console.error('Database backup prune failed:', sqlErrorSummary(pruneErr));
    }
    return rows[0] || null;
  } catch (error) {
    console.error('Database backup write failed:', sqlErrorSummary(error));
    throw new Error('Could not save backup snapshot.', { cause: error });
  }
}

export async function listBackupsInSql(workspaceId, limit = 15) {
  const db = getDb();
  if (!db) return null;
  try {
    return await db
      .select({
        id: workspaceBackupsTable.id,
        trigger: workspaceBackupsTable.trigger,
        createdAt: workspaceBackupsTable.createdAt,
      })
      .from(workspaceBackupsTable)
      .where(eq(workspaceBackupsTable.workspaceId, workspaceId))
      .orderBy(desc(workspaceBackupsTable.createdAt))
      .limit(limit);
  } catch (error) {
    console.error('Database backup query failed:', sqlErrorSummary(error));
    throw new Error('Could not load backup history.', { cause: error });
  }
}

export async function syncSmsOptOutToSql({ phone, keyword = 'STOP', optedOutAt = new Date() }) {
  const db = getDb();
  if (!db || !phone) return null;
  try {
    const ts = optedOutAt instanceof Date ? optedOutAt : new Date(optedOutAt || Date.now());
    const rows = await db
      .insert(smsOptOutsTable)
      .values({
        phone: String(phone),
        keyword: String(keyword || 'STOP').slice(0, 32),
        optedOutAt: ts,
        updatedAt: new Date(),
      })
      .onConflictDoUpdate({
        target: smsOptOutsTable.phone,
        set: {
          keyword: String(keyword || 'STOP').slice(0, 32),
          optedOutAt: ts,
          updatedAt: new Date(),
        },
      })
      .returning();
    return rows[0] || null;
  } catch (error) {
    console.error('Database SMS opt-out sync failed:', sqlErrorSummary(error));
    throw new Error('Database write failed. Please try again later.', { cause: error });
  }
}

export async function removeSmsOptOutFromSql(phone) {
  const db = getDb();
  if (!db || !phone) return;
  try {
    await db.delete(smsOptOutsTable).where(eq(smsOptOutsTable.phone, String(phone)));
  } catch (error) {
    console.error('Database SMS opt-out remove failed:', sqlErrorSummary(error));
    throw new Error('Database write failed. Please try again later.', { cause: error });
  }
}

export async function deleteWorkspaceDataInSql(workspaceId, ownerUid) {
  const db = getDb();
  if (!db) return;
  try {
    await db.delete(turnoverCompletionsTable).where(eq(turnoverCompletionsTable.workspaceId, workspaceId));
    await db.delete(workspaceBackupsTable).where(eq(workspaceBackupsTable.workspaceId, workspaceId));
    await db.delete(workspacesTable).where(eq(workspacesTable.id, workspaceId));
    if (ownerUid) {
      await db.delete(usersTable).where(eq(usersTable.uid, ownerUid));
    }
    if (workspaceId && workspaceId !== ownerUid) {
      await db.delete(usersTable).where(eq(usersTable.userId, workspaceId));
    }
  } catch (error) {
    console.error('Database account cleanup failed:', sqlErrorSummary(error));
    throw new Error('Could not remove cloud database records.', { cause: error });
  }
}

function loadJsonSafe(filePath, fallback) {
  try { return JSON.parse(readFileSync(filePath, 'utf8')); } catch { return fallback; }
}
function saveJsonAtomic(filePath, obj) {
  const tmp = filePath + '.tmp';
  writeFileSync(tmp, JSON.stringify(obj, null, 2));
  renameSync(tmp, filePath);
}
function fallbackUserIdFromUid(uid) {
  return 'u_' + createHash('sha256').update(String(uid || '')).digest('hex').slice(0, 16);
}

export async function hydrateFromSql({
  dataDir,
  defaultTimezone = 'America/New_York',
  dbOverride = null,
} = {}) {
  if (!dbOverride && !isSqlConfigured()) {
    return { hydrated: false, reason: 'sql_not_configured', usersRestored: 0, workspacesRestored: 0, optOutsRestored: 0 };
  }
  const db = dbOverride || getDb();
  if (!db) {
    return { hydrated: false, reason: 'no_db', usersRestored: 0, workspacesRestored: 0, optOutsRestored: 0 };
  }

  const rootDir = resolve(dataDir);
  const tenantsRoot = resolve(join(rootDir, 'tenants'));
  mkdirSync(rootDir, { recursive: true });
  mkdirSync(tenantsRoot, { recursive: true });

  const usersPath = join(rootDir, 'users.json');
  const optOutsPath = join(rootDir, 'sms-opt-outs.json');
  const localUsersDoc = loadJsonSafe(usersPath, null);
  const localUsers = Array.isArray(localUsersDoc?.users) ? localUsersDoc.users : [];
  const usersFileMissingOrEmpty = !existsSync(usersPath) || localUsers.length === 0;
  const optOutsFileMissing = !existsSync(optOutsPath);
  const anyLocalTenantMissing = localUsers.some(u => {
    if (!USER_ID_RE.test(String(u?.id || ''))) return false;
    const tDir = resolve(tenantsRoot, u.id);
    return !existsSync(join(tDir, 'config.json')) || !existsSync(join(tDir, 'store.json'));
  });

  if (!usersFileMissingOrEmpty && !optOutsFileMissing && !anyLocalTenantMissing) {
    return { hydrated: false, reason: 'local_files_present', usersRestored: 0, workspacesRestored: 0, optOutsRestored: 0 };
  }

  const [userRows, workspaceRows, completionRows, optOutRows] = await Promise.all([
    db.select().from(usersTable),
    db.select().from(workspacesTable),
    db.select().from(turnoverCompletionsTable),
    db.select().from(smsOptOutsTable),
  ]);

  const byId = new Map();
  for (const u of localUsers) {
    if (u && USER_ID_RE.test(String(u.id || ''))) byId.set(u.id, u);
  }

  let usersRestored = 0;
  for (const row of (userRows || [])) {
    const base = (row.authJson && typeof row.authJson === 'object') ? row.authJson : {};
    const wsMatch = (workspaceRows || []).find(w =>
      (row.userId && w.id === row.userId)
      || w.ownerUid === row.uid
      || w.id === row.uid
    );
    const id = [base.id, row.userId, wsMatch?.id, row.uid]
      .find(v => typeof v === 'string' && USER_ID_RE.test(v))
      || fallbackUserIdFromUid(row.uid || row.email);

    if (byId.has(id)) continue;

    const plan = (row.plan || base.plan) === 'pro' ? 'pro' : 'free';
    const record = {
      ...base,
      id,
      email: String(row.email || base.email || '').trim().toLowerCase(),
      name: String(row.name ?? base.name ?? ''),
      passwordHash: String(base.passwordHash || ''),
      emailVerified: Boolean(row.emailVerified ?? base.emailVerified),
      tokenVersion: Number(base.tokenVersion) || 0,
      plan,
      propertyLimit: plan === 'pro' ? null : (Number.isInteger(base.propertyLimit) ? base.propertyLimit : 1),
      activeWorkspaceId: USER_ID_RE.test(String(base.activeWorkspaceId || '')) ? base.activeWorkspaceId : id,
      createdAt: base.createdAt || (row.createdAt ? new Date(row.createdAt).toISOString() : new Date().toISOString()),
    };
    if (row.uid && row.uid !== id && !record.firebaseUid) {
      record.firebaseUid = row.uid;
    }
    byId.set(id, record);
    usersRestored++;
  }

  if (usersFileMissingOrEmpty || usersRestored > 0) {
    saveJsonAtomic(usersPath, { users: Array.from(byId.values()) });
  }

  const completionsByWs = new Map();
  for (const comp of (completionRows || [])) {
    if (!comp?.workspaceId || !comp?.jobId) continue;
    if (!completionsByWs.has(comp.workspaceId)) completionsByWs.set(comp.workspaceId, []);
    completionsByWs.get(comp.workspaceId).push(comp);
  }

  let workspacesRestored = 0;
  for (const ws of (workspaceRows || [])) {
    const wsId = String(ws?.id || '');
    if (!USER_ID_RE.test(wsId)) continue;
    const tDir = resolve(tenantsRoot, wsId);
    if (!tDir.startsWith(tenantsRoot + sep)) continue;
    mkdirSync(tDir, { recursive: true });

    const cfgPath = join(tDir, 'config.json');
    const stPath = join(tDir, 'store.json');
    let restoredHere = false;

    if (!existsSync(cfgPath)) {
      const cfg = {
        timezone: defaultTimezone,
        pollMinutes: 30,
        doors: [],
        shares: [],
        cleaners: [],
        notifications: {},
        members: [],
        branding: {
          workspaceName: String(ws.name || ''),
          accentColor: String(ws.accentColor || ''),
          customDomain: String(ws.customDomain || ''),
        },
        ...(ws.configJson && typeof ws.configJson === 'object' ? ws.configJson : {}),
      };
      saveJsonAtomic(cfgPath, cfg);
      restoredHere = true;
    }

    if (!existsSync(stPath)) {
      const store = {
        doors: {},
        changes: [],
        lastPoll: null,
        completions: {},
        ...(ws.storeJson && typeof ws.storeJson === 'object' ? ws.storeJson : {}),
      };
      if (!store.completions || typeof store.completions !== 'object') store.completions = {};
      const undone = store.sqlPendingDeletes && typeof store.sqlPendingDeletes === 'object' ? store.sqlPendingDeletes : {};
      for (const comp of (completionsByWs.get(wsId) || [])) {
        // Undone on the server, but its row's delete hadn't reached Postgres yet.
        if (undone[comp.jobId] && !store.completions[comp.jobId]) continue;
        const existing = store.completions[comp.jobId];
        if (existing) {
          const rowPhoto = comp.photoDataUrl || '';
          if (existing.photoDataUrl) {
            // store_json kept this photo because it was not confirmed in SQL.
            // It is synced only if the row really holds the same photo.
            existing.sqlSynced = existing.photoDataUrl === rowPhoto;
          } else if (existing.hasPhoto === false) {
            // The photo was removed; never bring back the row's stale copy.
            existing.sqlSynced = rowPhoto === '';
          } else {
            // hasPhoto: true (or a legacy snapshot): the photo lives in the row.
            if (rowPhoto) existing.photoDataUrl = rowPhoto;
            existing.sqlSynced = Boolean(rowPhoto);
          }
          delete existing.hasPhoto;
          continue;
        }
        {
          store.completions[comp.jobId] = {
            jobId: comp.jobId,
            doorId: comp.doorId,
            doorName: comp.doorName,
            date: comp.date,
            cleanerName: comp.cleanerName,
            checklist: Array.isArray(comp.checklistJson) ? comp.checklistJson : [],
            note: comp.note || '',
            photoDataUrl: comp.photoDataUrl || '',
            completedAt: comp.completedAt ? new Date(comp.completedAt).toISOString() : new Date().toISOString(),
            sqlSynced: true,
          };
        }
      }
      saveJsonAtomic(stPath, store);
      restoredHere = true;
    }

    if (restoredHere) workspacesRestored++;
  }

  let optOutsRestored = 0;
  const localOptOutsDoc = loadJsonSafe(optOutsPath, null);
  const mergedOptOuts = {
    ...(localOptOutsDoc && typeof localOptOutsDoc.optOuts === 'object' ? localOptOutsDoc.optOuts : {}),
  };
  for (const row of (optOutRows || [])) {
    if (!row?.phone || mergedOptOuts[row.phone]) continue;
    mergedOptOuts[row.phone] = {
      phone: row.phone,
      keyword: row.keyword || 'STOP',
      optedOutAt: row.optedOutAt ? new Date(row.optedOutAt).toISOString() : new Date().toISOString(),
    };
    optOutsRestored++;
  }
  if (optOutsFileMissing || optOutsRestored > 0) {
    saveJsonAtomic(optOutsPath, { optOuts: mergedOptOuts });
  }

  return {
    hydrated: usersRestored > 0 || workspacesRestored > 0 || optOutsRestored > 0,
    usersRestored,
    workspacesRestored,
    optOutsRestored,
  };
}
