import { generateKeyPairSync, createSign, randomUUID } from 'node:crypto';
/* Tests for the staff Worker with a fake Drive, fake Access and keys generated per run: no real credentials.
   Run: node staff-worker/test/worker.test.mjs */
import assert from 'node:assert/strict';
const store = new Map();
const PHOTOS = { getWithMetadata: async k => store.get(k) || { value: null, metadata: null }, put: async (k, v, o) => { store.set(k, { value: v, metadata: o.metadata }); } };
const ga = generateKeyPairSync('rsa', { modulusLength: 2048 });
const ak = generateKeyPairSync('rsa', { modulusLength: 2048 });
const sa = { client_email: 'test@x.iam.gserviceaccount.com', private_key: ga.privateKey.export({ type: 'pkcs8', format: 'pem' }) };
const jwk = { ...ak.publicKey.export({ format: 'jwk' }), kid: 'k1', alg: 'RS256' };
const b64u = b => Buffer.from(b).toString('base64url');
const TEAM = 'test.cloudflareaccess.com', AUD = 'aud123';
function accessJwt(claims) { const h = b64u(JSON.stringify({ alg: 'RS256', kid: 'k1' })), p = b64u(JSON.stringify(claims)); const s = createSign('RSA-SHA256').update(h + '.' + p).sign(ak.privateKey); return h + '.' + p + '.' + b64u(s); }
const now = Math.floor(Date.now() / 1000);
const good = accessJwt({ aud: [AUD], iss: 'https://' + TEAM, exp: now + 600, email: 'a@b.org' });
const files = { root: [ { id: 'f1', name: 'PF-14-3 camporee.jpg', mimeType: 'image/jpeg', modifiedTime: '2026-10-16T01:00:00Z' },
  { id: 'f2', name: 'pf-14-3 newer.JPG', mimeType: 'image/jpeg', modifiedTime: '2026-10-16T02:00:00Z' },
  { id: 'f3', name: 'notes.docx', mimeType: 'application/vnd.openxmlformats', modifiedTime: 'x' },
  { id: 'f4', name: 'HM-05-1.heic', mimeType: 'image/heic', modifiedTime: 'x' },
  { id: 'f5', name: 'HM-051.jpg', mimeType: 'image/jpeg', modifiedTime: 'x' },
  { id: 'sub', name: 'Adventurers', mimeType: 'application/vnd.google-apps.folder' } ],
  sub: [ { id: 'f6', name: 'AD-01_hero.png', mimeType: 'image/png', modifiedTime: '2026-10-15T00:00:00Z' } ] };
let calls = [];
globalThis.fetch = async (u, o = {}) => { u = String(u); calls.push(u);
  if (u === `https://${TEAM}/cdn-cgi/access/certs`) return Response.json({ keys: [jwk] });
  if (u === 'https://oauth2.googleapis.com/token') { const a = new URLSearchParams(o.body).get('assertion').split('.'); const c = JSON.parse(Buffer.from(a[1], 'base64url')); if (c.iss !== sa.client_email || !/drive.readonly/.test(c.scope)) return new Response('bad', { status: 400 });
    const { createVerify } = await import('node:crypto'); if (!createVerify('RSA-SHA256').update(a[0] + '.' + a[1]).verify(ga.publicKey, Buffer.from(a[2], 'base64url'))) return new Response('badsig', { status: 400 }); return Response.json({ access_token: 'tok' }); }
  if (u.startsWith('https://www.googleapis.com/drive/v3/files')) { if (o.headers?.Authorization !== 'Bearer tok') return new Response('noauth', { status: 401 });
    const url = new URL(u); if (url.pathname.endsWith('/files')) { const q = url.searchParams.get('q'); const id = /'([^']+)'/.exec(q)[1]; return Response.json({ files: files[id] || [] }); }
    if (url.searchParams.get('alt') === 'media') return new Response('ORIGINAL', { headers: { 'Content-Type': 'image/png' } });
    return Response.json({ thumbnailLink: url.pathname.endsWith('f2') ? 'https://lh3.googleusercontent.com/t/abc=s220' : undefined }); }
  if (u.startsWith('https://lh3.googleusercontent.com/t/abc=s2000')) return new Response('THUMB', { headers: { 'Content-Type': 'image/jpeg' } });
  if (u.startsWith('https://gnyc-youth-department.github.io/homepage-prototype/')) return new Response('PAGE ' + new URL(u).pathname, { headers: { 'Content-Type': 'text/html' } });
  return new Response('unexpected ' + u, { status: 599 }); };
const W = (await import(new URL('../worker.js', import.meta.url))).default;
const { fakeD1, seed } = await import(new URL('../../tools/test/fake-d1.mjs', import.meta.url));
const DB = fakeD1();
seed(DB, [['a@b.org', 'Ann Brown', 'admin'], ['mary.smith@example.org', 'Mary Smith'], ['gone@example.org', 'Former Reviewer', 'reviewer', true]]);
const pending = []; const ctx = { waitUntil: p => pending.push(p) };
const ADMIN_AUD = 'adminaud456';
const env = { PHOTOS, DB, FOLDER_ID: 'root', GOOGLE_SA: JSON.stringify(sa), ACCESS_TEAM: TEAM, ACCESS_AUD: AUD, ADMIN_AUD };
const go = async (path, hdr = {}, e = env) => { const r = await W.fetch(new Request('https://site-review.gnycyouth.org' + path, { headers: hdr }), e, ctx); return [r.status, r.headers.get('content-type'), await r.text()]; };
const A = { 'Cf-Access-Jwt-Assertion': good };
const eq = async (name, got, status, body) => { const [st, , b] = await got; assert.equal(st, status, name + ' status'); if (body !== undefined) assert.match(b, body, name + ' body'); console.log('ok', name); };
const noEnv = { FOLDER_ID: 'root', GOOGLE_SA: env.GOOGLE_SA };
await eq('photos fail closed until Access is configured', go('/photos/index', A, noEnv), 503);
await eq('pages served before Access is configured', go('/index.html', {}, { FOLDER_ID: 'root' }), 200, /^PAGE \/homepage-prototype\/index.html$/);
await eq('no sign-in: photos refused', go('/photos/index'), 401);
await eq('no sign-in: pages refused once configured', go('/index.html'), 401);
await eq('wrong audience refused', go('/photos/index', { 'Cf-Access-Jwt-Assertion': accessJwt({ aud: ['other'], iss: 'https://' + TEAM, exp: now + 600 }) }), 401);
await eq('wrong issuer refused', go('/photos/index', { 'Cf-Access-Jwt-Assertion': accessJwt({ aud: [AUD], iss: 'https://evil.cloudflareaccess.com', exp: now + 600 }) }), 401);
await eq('expired refused', go('/photos/index', { 'Cf-Access-Jwt-Assertion': accessJwt({ aud: [AUD], iss: 'https://' + TEAM, exp: now - 5 }) }), 401);
await eq('not yet valid refused', go('/photos/index', { 'Cf-Access-Jwt-Assertion': accessJwt({ aud: [AUD], iss: 'https://' + TEAM, exp: now + 600, nbf: now + 3600 }) }), 401);
await eq('no expiry refused', go('/photos/index', { 'Cf-Access-Jwt-Assertion': accessJwt({ aud: [AUD], iss: 'https://' + TEAM }) }), 401);
await eq('tampered signature refused', go('/photos/index', { 'Cf-Access-Jwt-Assertion': good.slice(0, -4) + 'AAAA' }), 401);
await eq('garbage signature refused without a crash', go('/photos/index', { 'Cf-Access-Jwt-Assertion': good.split('.').slice(0, 2).join('.') + '.%%%' }), 401);
await eq('alg none refused', go('/photos/index', { 'Cf-Access-Jwt-Assertion': b64u(JSON.stringify({ alg: 'none', kid: 'k1' })) + '.' + good.split('.')[1] + '.x' }), 401);
const [ist, , ib] = await go('/photos/index', A); assert.equal(ist, 200);
const ix = JSON.parse(ib);
assert.deepEqual(ix.photos, { 'PF-14-3': '2026-10-16T02:00:00Z', 'HM-05-1': 'x', 'AD-01': '2026-10-15T00:00:00Z' }, 'index: newest wins, sub-folders read, HEIC kept');
assert.deepEqual(ix.skipped.map(x => x.name).sort(), ['HM-051.jpg', 'notes.docx']); console.log('ok index');
await eq('thumbnail served at 2000px', go('/photos/PF-14-3?v=1', A), 200, /^THUMB$/);
await eq('original served when Drive has no thumbnail', go('/photos/ad-01', A), 200, /^ORIGINAL$/);
await eq('HEIC without a preview is not sent raw', go('/photos/HM-05-1', A), 502);
await eq('code with no file', go('/photos/HM-02', A), 404);
await eq('path traversal rejected', go('/photos/..%2Fsecret', A), 404);
await eq('pages proxied when signed in', go('/ministries/pathfinders.html?x=1', A), 200, /pathfinders/);
await Promise.all(pending); calls = [];
await eq('second request comes from KV', go('/photos/PF-14-3?v=1', A), 200, /^THUMB$/);
assert.equal(calls.filter(c => c.includes('lh3') || c.includes('alt=media')).length, 0, 'no Drive download on a KV hit'); console.log('ok kv cache');
// comments go to the comments service with the signed-in email, never one the browser sends
const seen = [];
const COMMENTS = { fetch: async r => { seen.push({ url: r.url, method: r.method, h: Object.fromEntries(r.headers), body: r.method === 'POST' ? await r.text() : null }); return Response.json({ ok: true }); } };
const cenv = { ...env, COMMENTS, STAFF_KEY: 'staff-key-abcdefghijklmnopqrstuvwxyz012345' };
const SAME = { Origin: 'https://site-review.gnycyouth.org', 'Sec-Fetch-Site': 'same-origin', 'Content-Type': 'application/json' };
const goC = async (path, opt = {}, hdr = A) => { const r = await W.fetch(new Request('https://site-review.gnycyouth.org' + path, { ...opt, headers: { ...hdr, ...(opt.method ? SAME : {}), ...(opt.headers || {}) } }), cenv, ctx); return r.status; };
assert.equal(await goC('/c?page=hm', {}, {}), 401); assert.equal(seen.length, 0); console.log('ok comments need sign-in');
assert.equal(await goC('/c', { method: 'POST', body: '{"page":"hm","body":"hi"}', headers: { 'X-Staff-Email': 'christian@evil.example', 'X-Staff-Key': 'guess' } }), 200);
assert.equal(seen[0].h['x-staff-email'], 'a@b.org'); assert.equal(seen[0].h['x-staff-key'], 'staff-key-abcdefghijklmnopqrstuvwxyz012345'); assert.equal(seen[0].body, '{"page":"hm","body":"hi"}'); assert.equal(seen[0].url, 'https://comments.internal/c');
console.log('ok post carries the signed-in email; browser-sent identity headers are replaced');
assert.equal(await goC('/c/12', { method: 'DELETE', headers: { 'X-Mod-Key': 'mk' } }), 200); assert.equal(seen[1].method, 'DELETE'); assert.equal(seen[1].h['x-mod-key'], 'mk'); console.log('ok delete passes the moderator key');
assert.equal(await goC('/c', { method: 'POST', body: '{"page":"hm","body":"x"}', headers: { Origin: 'https://evil.example', 'Sec-Fetch-Site': 'cross-site' } }), 403); console.log('ok cross-site post refused');
assert.equal(await goC('/c', { method: 'POST', body: '{"page":"hm","body":"x"}', headers: { Origin: 'null' } }), 403); console.log('ok post without our origin refused');
assert.equal(await goC('/c', { method: 'POST', body: '{"page":"hm","body":"x"}', headers: { 'Content-Type': 'text/plain' } }), 415); console.log('ok form-style (text/plain) post refused');
assert.equal(await goC('/c/12', { method: 'DELETE', headers: { 'X-Mod-Key': 'mk', Origin: 'https://evil.example', 'Sec-Fetch-Site': 'cross-site' } }), 403); console.log('ok cross-site delete refused');
assert.equal(seen.length, 2, 'refused requests never reach the comments service');
assert.equal(await goC('/index.html', { method: 'POST', body: 'x' }), 405); console.log('ok only comments accept POST');
assert.equal(await (async () => { const r = await W.fetch(new Request('https://site-review.gnycyouth.org/c/me', { headers: A }), env, ctx); return r.status; })(), 503); console.log('ok comments fail closed without the binding');

// the reviewer list, checked on every request
const as = (email, aud = AUD) => ({ 'Cf-Access-Jwt-Assertion': accessJwt({ aud: [aud], iss: 'https://' + TEAM, exp: now + 600, email }) });
await eq('on the list: pages served', go('/index.html', as('Mary.Smith@example.org')), 200, /PAGE/);
await eq('valid sign-in but not on the list: refused', go('/index.html', as('stranger@example.org')), 403, /not on the reviewer list/);
await eq('removed from the list: refused at once, though the Access session is still valid', go('/index.html', as('gone@example.org')), 403);
await eq('removed: photos refused too', go('/photos/index', as('gone@example.org')), 403);
await eq('removed: comments refused before reaching the service', go('/c?page=hm', as('gone@example.org'), cenv), 403);
await eq('no database: pages refused (fail closed)', go('/index.html', A, { ...env, DB: undefined }), 503);
await eq('database unreadable: pages refused', go('/index.html', A, { ...env, DB: { prepare: () => { throw new Error('down'); } } }), 503);

// the admin page: the admin application's token AND role admin on the list
const ADM = as('a@b.org', ADMIN_AUD);
const goA = async (path, opt = {}, hdr = ADM, e = env) => { const r = await W.fetch(new Request('https://site-review.gnycyouth.org' + path, { ...opt, headers: { ...hdr, ...(opt.method === 'POST' ? SAME : {}), ...(opt.headers || {}) } }), e, ctx); return [r.status, r.headers, await r.text()]; };
let [st, hd, bd] = await goA('/admin');
assert.equal(st, 200); assert.match(bd, /<title>Reviewer list/); assert.match(hd.get('content-security-policy'), /script-src 'self'/); assert.equal(hd.get('x-frame-options'), 'DENY'); assert.equal(hd.get('cache-control'), 'no-store');
assert.ok(!/<script>/.test(bd), 'no inline script'); console.log('ok admin page served with a strict CSP');
assert.equal((await goA('/admin/admin.js'))[0], 200); assert.equal((await goA('/admin/admin.css'))[0], 200); console.log('ok admin script and style served');
assert.equal((await goA('/admin', {}, A))[0], 401); console.log('ok the reviewers\' token does not open /admin');
assert.equal((await goA('/ADMIN/api', {}, A))[0], 401); console.log('ok /ADMIN in capitals is still the admin page');
assert.equal((await goA('/admin', {}, as('mary.smith@example.org', ADMIN_AUD)))[0], 403); console.log('ok admin token but role reviewer: refused');
assert.equal((await goA('/admin', {}, as('gone@example.org', ADMIN_AUD)))[0], 403); console.log('ok admin token but removed: refused');
assert.equal((await goA('/admin', {}, {}))[0], 401); console.log('ok no sign-in: refused');
assert.equal((await goA('/admin', {}, ADM, { ...env, ADMIN_AUD: undefined }))[0], 503); console.log('ok /admin fails closed until ADMIN_AUD is set');
let j = JSON.parse((await goA('/admin/api'))[2]);
assert.equal(j.me.name, 'Ann Brown'); assert.equal(j.reviewers.length, 3); assert.equal(j.reviewers.at(-1).email, 'gone@example.org', 'removed people listed last'); console.log('ok list includes removed people');

const save = (b, hdr) => goA('/admin/api/save', { method: 'POST', body: JSON.stringify(b) }, hdr);
const del = (b, hdr) => goA('/admin/api/remove', { method: 'POST', body: JSON.stringify(b) }, hdr);
[st, , bd] = await save({ name: '  Noelani   Park ', email: ' New.Reviewer@Example.org ', role: 'reviewer' });
assert.equal(st, 200, bd); j = JSON.parse(bd);
const r = j.reviewers.find(x => x.email === 'new.reviewer@example.org');
assert.deepEqual([r.name, r.role, r.added_by, r.removed_at], ['Noelani Park', 'reviewer', 'a@b.org', null]);
assert.deepEqual([j.changes[0].action, j.changes[0].by_email, j.changes[0].email], ['add', 'a@b.org', 'new.reviewer@example.org']); console.log('ok add: name tidied, email lower case, added by the admin, logged');
await eq('a new reviewer gets in on the next request', go('/index.html', as('new.reviewer@example.org')), 200);
[st, , bd] = await save({ name: 'Noelani Park', email: 'new.reviewer@example.org', role: 'reviewer' }); assert.equal(JSON.parse(bd).unchanged, true); console.log('ok saving the same thing changes nothing');
[st, , bd] = await save({ name: 'Noelani Park', email: 'new.reviewer@example.org', role: 'admin' }); assert.equal(JSON.parse(bd).changes[0].action, 'update'); console.log('ok role change logged as update');
[st, , bd] = await del({ email: 'new.reviewer@example.org' });
j = JSON.parse(bd); const gone = j.reviewers.find(x => x.email === 'new.reviewer@example.org');
assert.equal(gone.removed_by, 'a@b.org'); assert.ok(gone.removed_at); assert.equal(j.changes[0].action, 'remove'); console.log('ok remove: row kept, marked removed by the admin, logged');
await eq('removed by the admin: shut out on the next request', go('/index.html', as('new.reviewer@example.org')), 403);
[st, , bd] = await save({ name: 'Noelani Park', email: 'new.reviewer@example.org', role: 'reviewer' });
j = JSON.parse(bd); assert.equal(j.reviewers.find(x => x.email === 'new.reviewer@example.org').removed_at, null); assert.equal(j.changes[0].action, 'add'); console.log('ok add back clears the removal');
assert.equal(DB.sqlite.prepare("SELECT COUNT(*) AS n FROM reviewer_changes WHERE email = 'new.reviewer@example.org'").get().n, 4); console.log('ok every change has its log line');

// guards
assert.equal((await del({ email: 'a@b.org' }))[0], 409); console.log('ok an admin cannot remove themselves');
assert.equal((await save({ name: 'Ann Brown', email: 'a@b.org', role: 'reviewer' }))[0], 409); console.log('ok an admin cannot drop their own admin role');
assert.equal((await del({ email: 'nobody@example.org' }))[0], 404); console.log('ok removing someone not on the list: 404');
for (const [b, why] of [[{ name: 'X', email: 'x@y.org', role: 'reviewer' }, 'one letter'], [{ name: '<script>', email: 'x@y.org', role: 'reviewer' }, 'markup'], [{ name: 'Mary Smith', email: 'not-an-email', role: 'reviewer' }, 'bad email'],
  [{ name: 'Mary Smith', email: 'a@b.org\nbcc@evil.com', role: 'reviewer' }, 'two emails'], [{ name: 'Mary Smith', email: 'x@y.org', role: 'owner' }, 'unknown role'], [{ name: 'A'.repeat(81), email: 'x@y.org', role: 'reviewer' }, 'too long']])
  assert.equal((await save(b))[0], 422, why);
console.log('ok bad names, emails and roles refused');
assert.equal((await goA('/admin/api/save', { method: 'POST', body: '{"name":"Eve Doe","email":"eve@x.org","role":"admin"}', headers: { Origin: 'https://evil.example', 'Sec-Fetch-Site': 'cross-site' } }))[0], 403); console.log('ok cross-site write refused');
assert.equal((await goA('/admin/api/save', { method: 'POST', body: '{"name":"Eve Doe","email":"eve@x.org","role":"admin"}', headers: { 'Content-Type': 'text/plain' } }))[0], 415); console.log('ok form-style write refused');
assert.equal((await goA('/admin/api/save', { method: 'POST', body: JSON.stringify({ name: 'Eve Doe', email: 'eve@x.org', role: 'admin' }) }, as('mary.smith@example.org', ADMIN_AUD)))[0], 403); console.log('ok a reviewer cannot make themselves admin');
assert.equal(DB.sqlite.prepare("SELECT COUNT(*) AS n FROM reviewers WHERE email = 'eve@x.org'").get().n, 0, 'refused writes left nothing');
assert.equal((await goA('/admin/api/save', { method: 'DELETE' }))[0], 405); console.log('ok only GET and POST on /admin');

// races and stale sessions: the guards sit inside the SQL, so a request built on an old read changes nothing and logs nothing
const { admin } = await import(new URL('../admin.js', import.meta.url));
seed(DB, [['b@b.org', 'Bea Brown', 'admin']]);
const direct = (me, path, b) => admin(new Request('https://site-review.gnycyouth.org' + path, { method: 'POST', headers: SAME, body: JSON.stringify(b) }), env, new URL('https://site-review.gnycyouth.org' + path), me);
const annMe = { email: 'a@b.org', name: 'Ann Brown', role: 'admin' }, beaMe = { email: 'b@b.org', name: 'Bea Brown', role: 'admin' };
const logCount = () => DB.sqlite.prepare('SELECT COUNT(*) AS n FROM reviewer_changes').get().n;
const logBefore = logCount();
assert.equal((await direct(annMe, '/admin/api/remove', { email: 'b@b.org' })).status, 200);
const late = await direct(beaMe, '/admin/api/remove', { email: 'a@b.org' });   /* Bea's request was already in flight */
assert.equal(late.status, 409); assert.ok((await late.json()).reviewers, 'a refused change brings the latest list');
assert.equal(DB.sqlite.prepare("SELECT COUNT(*) AS n FROM reviewers WHERE role = 'admin' AND removed_at IS NULL").get().n, 1, 'one admin left');
assert.equal(logCount(), logBefore + 1, 'only the change that happened is logged');
console.log('ok two admins removing each other at once: one admin stays, one log line');
assert.equal((await direct(beaMe, '/admin/api/save', { name: 'Mary Smith', email: 'mary.smith@example.org', role: 'admin' })).status, 409); console.log('ok a removed admin\'s request in flight changes nothing');
assert.equal((await direct(annMe, '/admin/api/save', { name: 'Ann Brown', email: 'a@b.org', role: 'reviewer' })).status, 409); console.log('ok the last admin cannot be demoted');
const n0 = logCount();
await direct(annMe, '/admin/api/remove', { email: 'mary.smith@example.org' }); await direct(annMe, '/admin/api/remove', { email: 'mary.smith@example.org' });
assert.equal(logCount(), n0 + 1, 'a double click logs one removal'); console.log('ok a double-clicked remove logs once');

// tokens: the admin application's token opens only /admin; the two audience tags must differ
assert.equal((await go('/index.html', ADM))[0], 401); console.log('ok the admin token does not open the reviewer pages');
assert.equal((await goA('/admin', {}, as('a@b.org', AUD), { ...env, ADMIN_AUD: AUD }))[0], 503); console.log('ok /admin refuses to run when ADMIN_AUD equals ACCESS_AUD');

// the migration file makes exactly the tables schema.sql makes (the tests load schema.sql)
const { DatabaseSync } = await import('node:sqlite'); const { readFileSync } = await import('node:fs');
const MIG = new URL('../../comments-worker/migration-0003-reviewers.sql', import.meta.url);
const tables = d => d.prepare("SELECT name, sql FROM sqlite_master WHERE name LIKE 'reviewer%' ORDER BY name").all().map(r => r.name + ':' + r.sql.replace(/--[^\n]*/g, '').replace(/\s+/g, ' '));
const fresh = new DatabaseSync(':memory:'); fresh.exec(readFileSync(MIG, 'utf8'));
assert.deepEqual(tables(fresh), tables(DB.sqlite));
assert.ok(!/--[^\n]*;/.test(readFileSync(MIG, 'utf8')), 'no semicolon inside a comment');
console.log('ok migration 0003 matches schema.sql, no semicolon in its comments');

// the sign-in list: a Zero Trust email list kept in line with the database, through a fake Cloudflare API
assert.equal(JSON.parse((await goA('/admin/api'))[2]).signin.configured, false); console.log('ok without the token the page says the sign-in list is not connected');
const TOKEN = 'tok-secret-0123456789';
const zt = new Set(), ztCalls = []; let ztDown = false;
const realFetch = globalThis.fetch;
globalThis.fetch = async (u, o = {}) => {
  u = String(u);
  if (!u.startsWith('https://api.cloudflare.com/')) return realFetch(u, o);
  ztCalls.push({ u, method: o.method || 'GET', auth: o.headers?.Authorization });
  if (ztDown) return Response.json({ success: false, errors: [{ code: 10000, message: 'Authentication error' }] }, { status: 403 });
  assert.match(u, /^https:\/\/api\.cloudflare\.com\/client\/v4\/accounts\/acc1\/gateway\/lists\/list1(\/items\?per_page=1000&page=1)?$/);
  if ((o.method || 'GET') === 'GET') return Response.json({ success: true, result: [...zt].map(value => ({ value, created_at: 'x' })), result_info: { page: 1, total_pages: 1 } });
  const b = JSON.parse(o.body); for (const it of b.append || []) zt.add(it.value); for (const v of b.remove || []) zt.delete(v);
  return Response.json({ success: true, result: {} });
};
const lenv = { ...env, CF_API_TOKEN: TOKEN, ACCOUNT_ID: 'acc1', REVIEWER_LIST_ID: 'list1' };
const active = () => DB.sqlite.prepare('SELECT email FROM reviewers WHERE removed_at IS NULL ORDER BY email').all().map(r => r.email);
active().slice(1).forEach(e => zt.add(e)); zt.add('Stray@Example.org');
let body = (await goA('/admin/api', {}, ADM, lenv))[2]; let sj = JSON.parse(body).signin;
assert.deepEqual([sj.ok, sj.missing, sj.extra], [false, [active()[0]], ['stray@example.org']]); assert.ok(!body.includes(TOKEN));
console.log('ok the page shows who is missing from the sign-in list and who should not be on it');
assert.ok(ztCalls.every(c => c.auth === 'Bearer ' + TOKEN && c.method === 'GET'), 'reading the status changes nothing');
sj = JSON.parse((await goA('/admin/api/sync', { method: 'POST', body: '{}' }, ADM, lenv))[2]).signin;
assert.equal(sj.ok, true); assert.deepEqual([...zt].sort(), active()); console.log('ok Sync now makes the sign-in list match the database');
await goA('/admin/api/save', { method: 'POST', body: JSON.stringify({ name: 'Kai Moreno', email: 'kai.moreno@example.org', role: 'reviewer' }) }, ADM, lenv);
assert.ok(zt.has('kai.moreno@example.org')); console.log('ok adding someone puts their email on the sign-in list');
sj = JSON.parse((await goA('/admin/api/remove', { method: 'POST', body: JSON.stringify({ email: 'kai.moreno@example.org' }) }, ADM, lenv))[2]).signin;
assert.ok(!zt.has('kai.moreno@example.org')); assert.equal(sj.ok, true); console.log('ok removing someone takes their email off the sign-in list');
ztDown = true;
const [fs, , fb] = await goA('/admin/api/save', { method: 'POST', body: JSON.stringify({ name: 'Lee Park', email: 'lee.park@example.org', role: 'reviewer' }) }, ADM, lenv);
assert.equal(fs, 200, 'the change stands when the list cannot be updated'); assert.ok(active().includes('lee.park@example.org'));
sj = JSON.parse(fb).signin; assert.equal(sj.ok, false); assert.match(sj.error, /403/); assert.ok(!fb.includes(TOKEN), 'the token never reaches the page');
console.log('ok an API failure keeps the change and tells the admin the lists differ');
ztDown = false; sj = JSON.parse((await goA('/admin/api/sync', { method: 'POST', body: '{}' }, ADM, lenv))[2]).signin;
assert.equal(sj.ok, true); assert.ok(zt.has('lee.park@example.org')); console.log('ok Sync now repairs it afterwards');
globalThis.fetch = realFetch;
console.log('all staff Worker tests passed');
