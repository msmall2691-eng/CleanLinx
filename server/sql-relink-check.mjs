// A user re-linked to a new Firebase UID must not keep an old UID row in Postgres.
import assert from 'node:assert/strict';

process.env.SQL_HOST = 'fake'; process.env.SQL_USER = 'u'; process.env.SQL_PASSWORD = 'p'; process.env.SQL_DB_NAME = 'd';
const seen = [];
globalThis._tbPostgresPool = {
  on() {},
  async query(q, params) {
    const text = typeof q === 'string' ? q : q.text;
    const values = typeof q === 'string' ? params : q.values;
    seen.push({ text, values: values ?? params ?? q.values });
    if (/^insert/i.test(text)) return { rows: [{ id: 1, uid: 'new_uid', user_id: 'u_abc' }], fields: [], rowCount: 1 };
    return { rows: [], fields: [], rowCount: 0 };
  },
};

const { syncUserToSql } = await import('./pg-store.js');
await syncUserToSql({ uid: 'new_uid', userId: 'u_abc', email: 'a@b.co', name: 'A', plan: 'free', emailVerified: true });

const cleanup = seen.find((s) => /delete from "users"/i.test(s.text) && /"user_id" = \$1/.test(s.text) && /"uid" <> \$2/.test(s.text));
assert.ok(cleanup, 'deletes older rows for the same user_id under a different uid:\n' + seen.map((s) => s.text).join('\n'));
assert.deepEqual(cleanup.values, ['u_abc', 'new_uid']);
console.log('sql-relink-check: ok');
