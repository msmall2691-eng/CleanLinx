import { boolean, jsonb, pgTable, serial, text, timestamp, uniqueIndex } from 'drizzle-orm/pg-core';

export const users = pgTable('users', {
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

export const workspaces = pgTable('workspaces', {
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

export const turnoverCompletions = pgTable('turnover_completions', {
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
  uniqueIndex('turnover_completions_workspace_job_idx').on(t.workspaceId, t.jobId),
]);

export const workspaceBackups = pgTable('workspace_backups', {
  id: serial('id').primaryKey(),
  workspaceId: text('workspace_id').notNull(),
  trigger: text('trigger').notNull().default('auto'),
  snapshotJson: jsonb('snapshot_json').notNull(),
  createdAt: timestamp('created_at').defaultNow().notNull(),
});

export const smsOptOuts = pgTable('sms_opt_outs', {
  phone: text('phone').primaryKey(),
  keyword: text('keyword').notNull().default('STOP'),
  optedOutAt: timestamp('opted_out_at').defaultNow().notNull(),
  updatedAt: timestamp('updated_at').defaultNow().notNull(),
});
