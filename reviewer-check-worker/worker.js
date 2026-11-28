/* Reviewer check for site-review.gnycyouth.org: the External Evaluation rule of the Access policy
   "GNYC staff site reviewers" calls this Worker at sign-in, and it answers yes only for an email on the reviewer list
   (D1 table reviewers, kept at site-review.gnycyouth.org/admin).
   Access posts {"token": <JWT>}: signed by the Access team's own keys (https://<ACCESS_TEAM>/cdn-cgi/access/certs),
   carrying the person's identity and a nonce. The answer is {"token": <JWT>} signed with this Worker's key
   (secret EVAL_KEY, a private RSA JWK made once in the Cloudflare API sandbox, never shown), holding
   { success, nonce, iat, exp }. Access checks it against GET /keys, the public half of that key.
   Routes:  POST /      -> { token }            the sign-in decision
            GET  /keys  -> { keys: [publicJwk] } for Access's Keys URL
   Fails closed: without ACCESS_TEAM, EVAL_KEY or the database, nobody passes.
   It has no Access application of its own (Access must reach it); a caller without a token Access signed gets 403. */
const NOW = () => Math.floor(Date.now() / 1000);
const json = (o, status = 200) => new Response(JSON.stringify(o), { status, headers: { "Content-Type": "application/json", "Cache-Control": "no-store" } });
const b64u = buf => btoa(String.fromCharCode(...new Uint8Array(buf))).replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/, "");
const unb64u = s => Uint8Array.from(atob(s.replace(/-/g, "+").replace(/_/g, "/") + "===".slice((s.length + 3) % 4)), c => c.charCodeAt(0));
const enc = o => b64u(new TextEncoder().encode(JSON.stringify(o)));

/* The token Access sends: RS256, a key from the team's certs, the team as issuer, not expired. */
let certs = { at: 0, keys: [] };
async function accessClaims(tok, env) {
  const [h, p, s] = String(tok || "").split(".");
  if (!s) return null;
  let head, claims;
  try { head = JSON.parse(new TextDecoder().decode(unb64u(h))); claims = JSON.parse(new TextDecoder().decode(unb64u(p))); } catch { return null; }
  if (head.alg !== "RS256") return null;
  if (Date.now() - certs.at > 3600e3 || (!certs.keys.some(k => k.kid === head.kid) && Date.now() - certs.at > 60e3)) {
    const r = await fetch(`https://${env.ACCESS_TEAM}/cdn-cgi/access/certs`);
    if (!r.ok) return null;
    certs = { at: Date.now(), keys: (await r.json()).keys || [] };
  }
  const jwk = certs.keys.find(k => k.kid === head.kid);
  if (!jwk) return null;
  const key = await crypto.subtle.importKey("jwk", jwk, { name: "RSASSA-PKCS1-v1_5", hash: "SHA-256" }, false, ["verify"]);
  const ok = await crypto.subtle.verify("RSASSA-PKCS1-v1_5", key, unb64u(s), new TextEncoder().encode(h + "." + p));
  const t = NOW();
  return ok && claims.iss === `https://${env.ACCESS_TEAM}` && claims.exp > t && !(claims.nbf > t + 60) ? claims : null;
}

const signingKey = env => {
  const k = JSON.parse(env.EVAL_KEY);
  if (k.kty !== "RSA" || !k.d || !k.kid) throw new Error("EVAL_KEY is not a private RSA JWK with a kid");
  return k;
};
const publicJwk = k => ({ kty: "RSA", n: k.n, e: k.e, kid: k.kid, alg: "RS256", use: "sig" });

async function answer(env, success, nonce) {
  const k = signingKey(env);
  const key = await crypto.subtle.importKey("jwk", { kty: "RSA", n: k.n, e: k.e, d: k.d, p: k.p, q: k.q, dp: k.dp, dq: k.dq, qi: k.qi },
    { name: "RSASSA-PKCS1-v1_5", hash: "SHA-256" }, false, ["sign"]);
  const t = NOW();
  const unsigned = enc({ alg: "RS256", kid: k.kid, typ: "JWT" }) + "." + enc({ success, nonce, iat: t, exp: t + 60 });
  const sig = await crypto.subtle.sign("RSASSA-PKCS1-v1_5", key, new TextEncoder().encode(unsigned));
  return json({ token: unsigned + "." + b64u(sig) });
}

export default {
  async fetch(req, env) {
    const url = new URL(req.url);
    if (!env.ACCESS_TEAM || !env.EVAL_KEY || !env.DB) return json({ success: false, error: "not configured" }, 503);
    if (req.method === "GET" && url.pathname.replace(/\/+$/, "") === "/keys") {
      try { return json({ keys: [publicJwk(signingKey(env))] }); } catch (e) { console.error(e.message); return json({ success: false, error: "not configured" }, 503); }
    }
    if (req.method !== "POST" || url.pathname !== "/") return json({ success: false, error: "not found" }, 404);
    let claims;
    try { claims = await accessClaims((await req.json()).token, env); } catch (e) { console.error("token check failed:", e.message); claims = null; }   /* e.g. the team's certs could not be fetched */
    if (!claims || !claims.nonce) return json({ success: false, error: "not a request from Access" }, 403);
    const email = String(claims.identity?.email || claims.email || "").trim().toLowerCase();
    let on = false;
    try { on = !!email && !!(await env.DB.prepare("SELECT 1 AS x FROM reviewers WHERE email = ?1 AND removed_at IS NULL").bind(email).first("x")); }
    catch (e) { console.error("reviewer list unreadable", e.message); on = false; }   /* fail closed */
    console.log("sign-in check:", on ? "on the list" : "not on the list");   /* no email in the logs */
    return answer(env, on, claims.nonce);
  },
};
