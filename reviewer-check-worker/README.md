# Reviewer check (`gnycyouth-reviewer-check`)

Who may sign in at site-review.gnycyouth.org is decided by one list: the D1 table `reviewers` in the `gnycyouth-comments` database, kept by an admin at https://site-review.gnycyouth.org/admin. This Worker is how Cloudflare Access reads that list at sign-in.

```
Reviewer ──email code──▶ Access app "GNYC site review"
                            policy "GNYC staff site reviewers": External Evaluation ──POST {token}──▶ reviewer-check.gnycyouth.org
                                                                                     ◀──{token: success yes/no}── reads table reviewers
          ──every request──▶ staff Worker (gnycyouth-staff) checks the same table again
Admin ────email code──▶ Access app "GNYC site review admin" (/admin, email list) ──▶ staff Worker /admin (role "admin" on the list)
```

- **Protocol** (Cloudflare's External Evaluation): Access posts `{"token": <JWT>}` signed by the team's keys (`https://gnycstaff.cloudflareaccess.com/cdn-cgi/access/certs`) with the person's identity and a nonce. The Worker checks the signature, issuer and expiry, looks the email up (removed people do not count), and answers `{"token": <JWT>}` with `{ success, nonce, iat, exp: +60 s }`, signed with its own RSA key. Access checks that answer against `GET /keys`, the public half.
- **Fails closed:** a token Access did not sign gets 403; a missing secret, variable or database answers 503; an unreadable database answers "no". Any of these means nobody new can sign in, so the admin page sits behind its own Access application with a plain email list, which never calls this Worker: an admin can always get in to fix the list.
- **Logs:** "on the list" or "not on the list", never the email.
- **Secret `EVAL_KEY`:** a private RSA JWK with a `kid`, made once in the Cloudflare API sandbox and put on the Worker from there, so it never appears in a transcript or this repository. To rotate it: make a new key with a new `kid`, set it, and Access picks the new public key up from `/keys`.
- **Address:** custom domain `reviewer-check.gnycyouth.org`, no workers.dev address. It has no Access application of its own, because Access must reach it.
- **Tests:** `node --no-warnings reviewer-check-worker/test/worker.test.mjs` (fake Access keys, an in-memory SQLite stand-in for D1 from `tools/test/fake-d1.mjs`; Node 22 or later).
- **Deploying:** through the Cloudflare API, byte for byte from the committed `worker.js` with a SHA-256 check, like the other two Workers. Bindings: `DB` (D1 `gnycyouth-comments`), var `ACCESS_TEAM`, secret `EVAL_KEY`; check the bindings list after every upload.

**Data kept:** the list and its change log hold the names and emails of adult conference staff and volunteers who review the prototype; no minor is ever added. Removed rows and the log are kept for the life of the prototype and deleted with it (drop both tables when the site-review copy is retired).

## Deploy and rollback

The order matters: every step before the policy switch leaves sign-in exactly as it is, and the switch comes last.

1. **Migration.** Apply `comments-worker/migration-0003-reviewers.sql` through the D1 query API. Check: `SELECT name, sql FROM sqlite_master WHERE name IN ('reviewers', 'reviewer_changes')` shows both tables as written in the file.
2. **Seed** through the API, never from a committed file, one person at a time, with bound parameters (`?1` email in lower case, exactly as Access reports it; `?2` full name; `?3` `admin` for the admins, `reviewer` for everyone else):
   `INSERT INTO reviewers (email, name, role, added_by) VALUES (?1, ?2, ?3, 'setup') ON CONFLICT(email) DO NOTHING`, then, as its own call (safe to repeat, needs nothing carried over from the first):
   `INSERT INTO reviewer_changes (by_email, action, email, name, role) SELECT 'setup', 'add', ?1, ?2, ?3 WHERE EXISTS (SELECT 1 FROM reviewers WHERE email = ?1 AND added_by = 'setup' AND removed_at IS NULL) AND NOT EXISTS (SELECT 1 FROM reviewer_changes WHERE email = ?1 AND by_email = 'setup')`.
   Check: `SELECT role, COUNT(*) FROM reviewers WHERE removed_at IS NULL GROUP BY role` shows at least one admin, and the total matches the old policy plus anyone new; `SELECT COUNT(*) FROM reviewer_changes WHERE by_email = 'setup'` equals the number of people seeded. Without an admin row, `/admin` refuses everyone.
3. **Comments Worker** (`comments-worker/worker.js`): upload, check bindings. It now reads names from the table; `STAFF_NAMES` stays on it, unread, until the rollback window closes.
4. **Admin Access application** "GNYC site review admin" on `site-review.gnycyouth.org/admin`, policy "GNYC site review admins" (the admins' emails, 24 hours). Put its audience tag in `staff-worker/wrangler.toml` as `ADMIN_AUD` and commit it.
5. **Staff Worker**: upload both modules (`worker.js`, `admin.js`) with the `DB` binding and `ADMIN_AUD`; check bindings. Check: the signed-in pages still load, and `/admin` opens for an admin.
6. **This Worker**: generate `EVAL_KEY` in the API sandbox, upload with it, add the custom domain. Check: `GET https://reviewer-check.gnycyouth.org/keys` shows one key with only `kty, n, e, kid, alg, use`.
7. **Switch** the policy "GNYC staff site reviewers": its include becomes the one External Evaluation rule (Evaluate URL `https://reviewer-check.gnycyouth.org/`, Keys URL `https://reviewer-check.gnycyouth.org/keys`). Save the old email list outside this repository first.
8. **By hand, and record what was seen:** (a) a listed email signs in; an unlisted one is refused at the Access screen; (b) an admin adds someone, who then signs in; (c) removing them gives 403 on their next page load while their Access session is still valid; (d) a comment posted after the switch carries the name from the list; (e) a reviewer-only account gets 403 at `/admin`, and an email outside the admin policy is stopped by Access; (f) `/keys` checked again after the switch; (g) after one sign-in attempt by an unlisted email, this Worker's log shows "not on the list" and no email.
9. **Two weeks later**, when nothing has needed a rollback: delete `STAFF_NAMES` from the comments Worker.

**Rollback**, newest step first, stopping wherever the problem is gone:
1. Policy "GNYC staff site reviewers": put the saved email rules back in place of the External Evaluation rule. Sign-in no longer touches this Worker. (If the saved list is lost, read it from D1: `SELECT email FROM reviewers WHERE removed_at IS NULL`.)
2. Delete this Worker and its custom domain.
3. Staff Worker: upload the previous single-module `worker.js` from git (before this change), without `DB` and `ADMIN_AUD`; delete the admin Access application.
4. Comments Worker: upload the previous `worker.js`; it reads `STAFF_NAMES` again, so this works only while that secret still exists (otherwise re-create it: JSON, email to full name).
5. Tables: export `SELECT * FROM reviewers` and `SELECT * FROM reviewer_changes` first, then `DROP TABLE IF EXISTS reviewer_changes` and `DROP TABLE IF EXISTS reviewers`, each on its own. Never use D1 Time Travel for this alone: it restores the whole database and loses the comments posted since.
