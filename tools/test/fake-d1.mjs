/* A stand-in for a Cloudflare D1 binding, for the Worker tests: Node's built-in SQLite (node:sqlite, Node 22+), in
   memory, loaded with comments-worker/schema.sql. Covers what the Workers use: prepare().bind().first(col)/all()/run()
   and batch() (all or nothing, like D1). Every statement run is kept in .log for tests that check the SQL. */
import { DatabaseSync } from 'node:sqlite';
import { readFileSync } from 'node:fs';

export function fakeD1() {
  const db = new DatabaseSync(':memory:');
  db.exec(readFileSync(new URL('../../comments-worker/schema.sql', import.meta.url), 'utf8'));
  const log = [];
  /* D1 numbers its parameters (?1, ?2, a number may repeat); node:sqlite binds plain ? in order, so spell them out */
  const plain = (sql, args) => { const a = []; const q = sql.replace(/\?(\d+)/g, (_, n) => { a.push(args[n - 1]); return '?'; }); return [q, /\?\d/.test(sql) ? a : args]; };
  const run = (sql, args, how) => { log.push(sql); const [q, a] = plain(sql, args); return db.prepare(q)[how](...a); };
  const stmt = (sql, args = []) => ({
    sql, args,
    bind: (...a) => stmt(sql, a),
    first: async col => { const row = run(sql, args, 'get'); return row === undefined ? null : col ? row[col] : { ...row }; },
    all: async () => ({ results: run(sql, args, 'all').map(r => ({ ...r })) }),
    run: async () => ({ meta: { changes: Number(run(sql, args, 'run').changes) } }),
  });
  return {
    log, sqlite: db,
    prepare: sql => stmt(sql),
    batch: async list => {
      db.exec('BEGIN');
      try {
        const out = list.map(s => /^\s*SELECT|\bRETURNING\b/i.test(s.sql) ? { results: run(s.sql, s.args, 'all').map(r => ({ ...r })) } : { meta: { changes: Number(run(s.sql, s.args, 'run').changes) } });
        db.exec('COMMIT'); return out;
      } catch (e) { db.exec('ROLLBACK'); throw e; }
    },
  };
}

/* Puts people on the list the way the setup does: role 'reviewer' unless given. */
export function seed(DB, people) {
  for (const [email, name, role = 'reviewer', removed = false] of people)
    DB.sqlite.prepare("INSERT INTO reviewers (email, name, role, added_by, removed_by, removed_at) VALUES (?, ?, ?, 'setup', ?, ?)")
      .run(email, name, role, removed ? 'setup' : null, removed ? '2026-11-01T00:00:00.000Z' : null);
}
