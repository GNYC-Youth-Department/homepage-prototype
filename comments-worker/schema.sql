-- Comments left on the gnycyouth.org prototype pages. One row per comment; deletions are soft.
-- For a NEW, empty database only. The live database changes only through the numbered migration files
-- (migration-0002-email.sql); running this file against it fails at the email index.
-- page: the page key (hm, pf, pbe, ...); slot: the content-slot code the comment is about (HM-05), NULL for the whole page.
CREATE TABLE IF NOT EXISTS comments (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  page TEXT NOT NULL,
  slot TEXT,
  parent_id INTEGER,            -- the comment this replies to; NULL for a comment that starts a thread
  name TEXT NOT NULL,
  body TEXT NOT NULL,
  ip_hash TEXT,                 -- older, unsigned comments only
  email TEXT,                   -- the signed-in poster (staff copy); never returned by the service
  created_at TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ','now')),
  deleted_at TEXT
);
CREATE INDEX IF NOT EXISTS comments_page ON comments (page, created_at);
CREATE INDEX IF NOT EXISTS comments_slot ON comments (page, slot);
CREATE INDEX IF NOT EXISTS comments_ip ON comments (ip_hash, created_at);
CREATE INDEX IF NOT EXISTS comments_parent ON comments (parent_id);
CREATE INDEX IF NOT EXISTS comments_email ON comments (email, created_at);
-- The reviewer list and its change log (migration-0003-reviewers.sql holds the same statements, with notes).
CREATE TABLE IF NOT EXISTS reviewers (
  email TEXT PRIMARY KEY CHECK (email = lower(email) AND length(email) BETWEEN 3 AND 254),
  name TEXT NOT NULL CHECK (length(name) BETWEEN 2 AND 80),
  role TEXT NOT NULL DEFAULT 'reviewer' CHECK (role IN ('reviewer', 'admin')),
  added_by TEXT NOT NULL,
  added_at TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ','now')),
  removed_by TEXT,
  removed_at TEXT
);
CREATE TABLE IF NOT EXISTS reviewer_changes (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  at TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ','now')),
  by_email TEXT NOT NULL,
  action TEXT NOT NULL CHECK (action IN ('add', 'remove', 'update')),
  email TEXT NOT NULL,
  name TEXT NOT NULL,
  role TEXT NOT NULL
);
