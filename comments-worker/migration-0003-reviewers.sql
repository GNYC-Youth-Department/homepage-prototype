-- 0003: the reviewer list for site-review.gnycyouth.org, kept by an admin at /admin instead of the STAFF_NAMES secret
-- and the email list in the Access policy. Read by three Workers: gnycyouth-reviewer-check (Access External
-- Evaluation, at sign-in), gnycyouth-staff (every request) and gnycyouth-comments (the name a comment carries).
-- Additive only: two new tables, nothing existing changes. Safe to repeat (IF NOT EXISTS).
-- Seeding: the people already in the Access policy are inserted through the D1 query API, never from this file:
-- this repository is public and the emails stay out of it.
-- Rollback: see "Deploy and rollback" in reviewer-check-worker/README.md (export both tables first, never use
-- Time Travel for this alone: it restores the whole database, comments included).
-- No semicolon appears in any comment here, so even a runner that splits on semicolons sees only the statements.
CREATE TABLE IF NOT EXISTS reviewers (
  email TEXT PRIMARY KEY CHECK (email = lower(email) AND length(email) BETWEEN 3 AND 254),
  name TEXT NOT NULL CHECK (length(name) BETWEEN 2 AND 80),
  role TEXT NOT NULL DEFAULT 'reviewer' CHECK (role IN ('reviewer', 'admin')),
  added_by TEXT NOT NULL,       -- the admin's signed-in email, or "setup" for the people carried over
  added_at TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ','now')),
  removed_by TEXT,              -- set together with removed_at, both cleared when someone is added back
  removed_at TEXT               -- NULL = on the list, a removed row is kept so the list shows who left and when
);
-- One row per change, never updated or deleted: the change log the admin page shows.
CREATE TABLE IF NOT EXISTS reviewer_changes (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  at TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ','now')),
  by_email TEXT NOT NULL,
  action TEXT NOT NULL CHECK (action IN ('add', 'remove', 'update')),
  email TEXT NOT NULL,
  name TEXT NOT NULL,
  role TEXT NOT NULL
);
