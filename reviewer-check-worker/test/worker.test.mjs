/* Tests for the reviewer check (Access External Evaluation): fake Access team keys and a fake D1, keys made per run.
   Run: node --no-warnings reviewer-check-worker/test/worker.test.mjs */
import assert from 'node:assert/strict';
import { generateKeyPairSync, createSign, createVerify, createPublicKey } from 'node:crypto';
import { fakeD1, seed } from '../../tools/test/fake-d1.mjs';

const team = generateKeyPairSync('rsa', { modulusLength: 2048 });   /* stands in for Access's own key */
const mine = generateKeyPairSync('rsa', { modulusLength: 2048 });   /* stands in for EVAL_KEY */
const TEAM = 'test.cloudflareaccess.com';
const b64u = b => Buffer.from(b).toString('base64url');
const jwt = (claims, key = team.privateKey, head = { alg: 'RS256', kid: 't1' }) => { const h = b64u(JSON.stringify(head)), p = b64u(JSON.stringify(claims)); return h + '.' + p + '.' + b64u(createSign('RSA-SHA256').update(h + '.' + p).sign(key)); };
globalThis.fetch = async u => String(u) === `https://${TEAM}/cdn-cgi/access/certs` ? Response.json({ keys: [{ ...team.publicKey.export({ format: 'jwk' }), kid: 't1' }] }) : new Response('unexpected', { status: 599 });

const DB = fakeD1();
seed(DB, [['mary.smith@example.org', 'Mary Smith'], ['gone@example.org', 'Former Reviewer', 'reviewer', true]]);
const env = { DB, ACCESS_TEAM: TEAM, EVAL_KEY: JSON.stringify({ ...mine.privateKey.export({ format: 'jwk' }), kid: 'eval-1' }) };
const W = (await import(new URL('../worker.js', import.meta.url))).default;
const now = Math.floor(Date.now() / 1000);
const ask = (body, e = env) => W.fetch(new Request('https://reviewer-check.gnycyouth.org/', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body) }), e);
const claimsFor = (email, extra = {}) => ({ iss: 'https://' + TEAM, exp: now + 60, nonce: 'n-' + email, identity: { email }, ...extra });

/* Read the answer the way Access does: signature by the key at /keys, not expired, the same nonce. */
const keys = await (await W.fetch(new Request('https://reviewer-check.gnycyouth.org/keys'), env)).json();
assert.equal(keys.keys.length, 1); assert.equal(keys.keys[0].kid, 'eval-1'); assert.equal(keys.keys[0].d, undefined, 'the private part never leaves');
console.log('ok /keys gives only the public key');
const pub = createPublicKey({ key: keys.keys[0], format: 'jwk' });
async function verdict(res) {
  assert.equal(res.status, 200);
  const [h, p, s] = (await res.json()).token.split('.');
  assert.equal(JSON.parse(Buffer.from(h, 'base64url')).kid, 'eval-1');
  assert.ok(createVerify('RSA-SHA256').update(h + '.' + p).verify(pub, Buffer.from(s, 'base64url')), 'signed by the key at /keys');
  const c = JSON.parse(Buffer.from(p, 'base64url')); assert.ok(c.exp > now && c.exp <= now + 61); return c;
}
let c = await verdict(await ask({ token: jwt(claimsFor('mary.smith@example.org')) }));
assert.deepEqual([c.success, c.nonce], [true, 'n-mary.smith@example.org']); console.log('ok on the list: yes, with the nonce Access sent');
c = await verdict(await ask({ token: jwt(claimsFor('Mary.Smith@Example.org')) }));
assert.equal(c.success, true); console.log('ok email case does not matter');
c = await verdict(await ask({ token: jwt(claimsFor('stranger@example.org')) }));
assert.equal(c.success, false); console.log('ok not on the list: no');
c = await verdict(await ask({ token: jwt(claimsFor('gone@example.org')) }));
assert.equal(c.success, false); console.log('ok removed from the list: no');
c = await verdict(await ask({ token: jwt(claimsFor('', { identity: {} })) }));
assert.equal(c.success, false); console.log('ok no email: no');
c = await verdict(await ask({ token: jwt(claimsFor('mary.smith@example.org')) }, { ...env, DB: { prepare: () => { throw new Error('down'); } } }));
assert.equal(c.success, false); console.log('ok database unreadable: no (fails closed)');

/* Anything Access did not sign is refused outright. */
const bad = [
  ['forged with another key', jwt(claimsFor('mary.smith@example.org'), mine.privateKey)],
  ['wrong issuer', jwt(claimsFor('mary.smith@example.org', { iss: 'https://evil.cloudflareaccess.com' }))],
  ['expired', jwt(claimsFor('mary.smith@example.org', { exp: now - 5 }))],
  ['not yet valid', jwt(claimsFor('mary.smith@example.org', { nbf: now + 3600 }))],
  ['no nonce', jwt(claimsFor('mary.smith@example.org', { nonce: undefined }))],
  ['alg none', b64u(JSON.stringify({ alg: 'none', kid: 't1' })) + '.' + b64u(JSON.stringify(claimsFor('mary.smith@example.org'))) + '.'],
  ['unknown key id', jwt(claimsFor('mary.smith@example.org'), team.privateKey, { alg: 'RS256', kid: 'zz' })],
  ['garbage', 'a.b.c'], ['missing', undefined]];
for (const [name, token] of bad) assert.equal((await ask({ token })).status, 403, name);
assert.equal((await W.fetch(new Request('https://reviewer-check.gnycyouth.org/', { method: 'POST', body: 'not json' }), env)).status, 403);
console.log('ok', bad.length + 1, 'requests Access did not sign refused');

assert.equal((await W.fetch(new Request('https://reviewer-check.gnycyouth.org/'), env)).status, 404); console.log('ok GET / is not an answer');
for (const k of ['ACCESS_TEAM', 'EVAL_KEY', 'DB']) { const e = { ...env }; delete e[k]; assert.equal((await ask({ token: jwt(claimsFor('mary.smith@example.org')) }, e)).status, 503, k); }
console.log('ok fails closed without ACCESS_TEAM, EVAL_KEY or the database');
console.log('all reviewer check tests passed');
