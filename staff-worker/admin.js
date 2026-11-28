/* The reviewer-list admin page at site-review.gnycyouth.org/admin, served by the staff Worker (worker.js decides who
   gets here: the admin Access application's token and role "admin" on the list).
   Routes:  GET  /admin, /admin/admin.js, /admin/admin.css    the page (no inline script: strict CSP)
            GET  /admin/api                  -> { me, reviewers, changes }   the list, removed people included, and the last 200 changes
            POST /admin/api/save   {email, name, role}   adds someone, adds them back, or changes their name or role
            POST /admin/api/remove {email}               takes someone off the list (the row stays, marked removed)
            POST /admin/api/sync   {}                    makes the sign-in list match the reviewer list again
   Sign-in list: Access sends an email code only to an email its policy allows, so the policy "GNYC staff site reviewers"
   points at a Zero Trust email list (var REVIEWER_LIST_ID, account var ACCOUNT_ID). After every change the database is
   written first, then the list is brought into line with it through the Cloudflare API (secret CF_API_TOKEN, account
   permission "Zero Trust: Edit", which reaches all of Zero Trust on the account, not only this list: see the README). The database is the source of truth; if the API call fails, the change stands,
   the page says the lists differ and offers "Update the sign-in list". Removal never waits for the list: the staff Worker checks the
   database on every request. Access takes some minutes to pick up a change (Assumption: policy changes took about 10 minutes on 2026-11-28; list changes not yet measured), so a new person can sign in shortly after.
   Every change is one D1 batch: the guarded write, then its change-log line, written only if the write changed a row
   (SQLite changes(), checked on the live database 2026-11-28). The guards live inside the SQL, so two admins acting at
   the same moment cannot leave the list without an admin, and a write that lost a race logs nothing and answers 409.
   An admin cannot remove themselves or drop their own admin role. Writes only from this page: same origin, JSON body. */

const EMAIL = /^[a-z0-9.!#$%&*+/=?^_{|}~-]{1,64}@[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?(?:\.[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?)+$/;
const NAME = /^[\p{L}\p{M}][\p{L}\p{M} .'’-]*[\p{L}\p{M}.]$/u;
const ROLES = ["reviewer", "admin"];
const COLS = "email, name, role, added_by, added_at, removed_by, removed_at";
const NOW = "strftime('%Y-%m-%dT%H:%M:%fZ','now')";
/* SQL guards; n is the parameter number that holds the acting admin's email */
const ACTOR_IS_ADMIN = n => `EXISTS (SELECT 1 FROM reviewers WHERE email = ?${n} AND role = 'admin' AND removed_at IS NULL)`;
const OTHER_ADMIN_LEFT = "(SELECT COUNT(*) FROM reviewers WHERE role = 'admin' AND removed_at IS NULL) > 1";
const LOG = "INSERT INTO reviewer_changes (by_email, action, email, name, role) SELECT ?1, ?2, ?3, ?4, ?5 WHERE changes() > 0";

const SECURITY = {
  "Cache-Control": "no-store",
  "X-Frame-Options": "DENY",
  "X-Content-Type-Options": "nosniff",
  "Referrer-Policy": "no-referrer",
  "X-Robots-Tag": "noindex, nofollow",
  "Content-Security-Policy": "default-src 'none'; script-src 'self'; style-src 'self'; connect-src 'self'; img-src 'self'; form-action 'none'; frame-ancestors 'none'; base-uri 'none'",
};
const send = (body, type, status = 200) => new Response(body, { status, headers: { "Content-Type": type, ...SECURITY } });
const json = (o, status = 200) => send(JSON.stringify(o), "application/json; charset=utf-8", status);
const oops = (status, error, extra) => json({ error, ...extra }, status);
const RACE = "Someone changed the list a moment ago. The page now shows the latest list; check it and try again.";

export const cleanName = s => String(s ?? "").normalize("NFC").replace(/\s+/g, " ").trim();
export const cleanEmail = s => String(s ?? "").trim().toLowerCase();

/* ---------- the sign-in list (Zero Trust email list) ---------- */
const listOn = env => !!(env.CF_API_TOKEN && env.ACCOUNT_ID && env.REVIEWER_LIST_ID);
async function listApi(env, method, path, body) {
  const r = await fetch("https://api.cloudflare.com/client/v4/accounts/" + encodeURIComponent(env.ACCOUNT_ID) + "/gateway/lists/" + encodeURIComponent(env.REVIEWER_LIST_ID) + path, {
    method, headers: { Authorization: "Bearer " + env.CF_API_TOKEN, "Content-Type": "application/json" }, body: body ? JSON.stringify(body) : undefined,
    signal: AbortSignal.timeout(8000) });   /* a slow API ends in "could not be checked", never a hanging page */
  const j = await r.json().catch(() => ({}));
  if (!r.ok || j.success === false) throw new Error("Cloudflare API answered " + r.status + ((j.errors || [])[0] ? ": " + String(j.errors[0].message).slice(0, 120) : ""));
  return j;
}
async function listEmails(env) {
  const have = new Map();   /* lower-case email -> the value exactly as the list stores it (removal needs that) */
  for (let page = 1; page <= 20; page++) {
    const j = await listApi(env, "GET", "/items?per_page=1000&page=" + page);
    for (const it of j.result || []) have.set(String(it.value).trim().toLowerCase(), String(it.value));
    if (!j.result_info || page >= (j.result_info.total_pages || 1)) break;
  }
  return have;
}
async function onTheList(env) {
  return new Set((await env.DB.prepare("SELECT email FROM reviewers WHERE removed_at IS NULL").all()).results.map(r => r.email));
}
/* Compares the two lists; with fix, also writes the difference to the sign-in list. Never throws. */
async function signin(env, fix) {
  if (!listOn(env)) return { configured: false };
  try {
    /* the sign-in list first, the database second: an add committed while this runs is then always in "want",
       so an add racing a sync can never cause a removal (a remove-then-add-back racing another admin's sync
       can still drop someone from the sign-in list; the page then shows the difference and Update repairs it) */
    const have = await listEmails(env), want = await onTheList(env);
    const missing = [...want].filter(e => !have.has(e)).sort(), extra = [...have.keys()].filter(e => !want.has(e)).sort();
    if (fix && (missing.length || extra.length)) {
      await listApi(env, "PATCH", "", { append: missing.map(value => ({ value })), remove: extra.map(e => have.get(e)) });
      return { configured: true, ok: true, missing: [], extra: [], count: want.size };
    }
    return { configured: true, ok: !missing.length && !extra.length, missing, extra, count: want.size };
  } catch (e) {
    console.error("sign-in list:", e.message);
    return { configured: true, ok: false, error: e.message };
  }
}

async function state(env, me, sync) {
  const [list, log] = await env.DB.batch([
    env.DB.prepare("SELECT " + COLS + " FROM reviewers ORDER BY removed_at IS NOT NULL, lower(name)"),
    env.DB.prepare("SELECT id, at, by_email, action, email, name, role FROM reviewer_changes ORDER BY id DESC LIMIT 200"),
  ]);
  return { me: { email: me.email, name: me.name }, reviewers: list.results, changes: log.results, signin: sync || await signin(env, false) };
}

async function save(env, me, b) {
  const email = cleanEmail(b.email), name = cleanName(b.name), role = String(b.role || "");
  if (!EMAIL.test(email) || email.length > 254) return oops(422, "That email address does not look right. Write it in full, such as name@example.org.", { field: "email" });
  if (name.length < 2 || name.length > 80 || !NAME.test(name)) return oops(422, "Write the person's full name: letters, spaces, hyphens and apostrophes, 2 to 80 characters.", { field: "name" });
  if (!ROLES.includes(role)) return oops(422, "Choose Reviewer or Admin.", { field: "role" });
  const row = await env.DB.prepare("SELECT " + COLS + " FROM reviewers WHERE email = ?1").bind(email).first();
  let write, action;
  if (!row) {
    action = "add";
    write = env.DB.prepare("INSERT INTO reviewers (email, name, role, added_by) SELECT ?1, ?2, ?3, ?4 WHERE " + ACTOR_IS_ADMIN(4) + " ON CONFLICT(email) DO NOTHING").bind(email, name, role, me.email);
  } else if (row.removed_at) {
    action = "add";
    write = env.DB.prepare("UPDATE reviewers SET name = ?2, role = ?3, added_by = ?4, added_at = " + NOW + ", removed_by = NULL, removed_at = NULL WHERE email = ?1 AND removed_at IS NOT NULL AND " + ACTOR_IS_ADMIN(4)).bind(email, name, role, me.email);
  } else {
    if (row.name === name && row.role === role) return json({ ok: true, unchanged: true, ...(await state(env, me)) });
    if (email === me.email && role !== "admin") return oops(409, "You cannot take away your own admin role. Ask another admin to do it.", { field: "role" });
    action = "update";
    write = env.DB.prepare("UPDATE reviewers SET name = ?2, role = ?3 WHERE email = ?1 AND removed_at IS NULL AND (name <> ?2 OR role <> ?3) AND " + ACTOR_IS_ADMIN(4) +
      " AND (?3 = 'admin' OR role <> 'admin' OR " + OTHER_ADMIN_LEFT + ")").bind(email, name, role, me.email);
  }
  const [done] = await env.DB.batch([write, env.DB.prepare(LOG).bind(me.email, action, email, name, role)]);
  if (!done.meta.changes) return oops(409, RACE, await state(env, me));
  return json({ ok: true, action, ...(await state(env, me, await signin(env, true))) });
}

async function remove(env, me, b) {
  const email = cleanEmail(b.email);
  if (email === me.email) return oops(409, "You cannot remove yourself. Ask another admin to do it.");
  const row = await env.DB.prepare("SELECT " + COLS + " FROM reviewers WHERE email = ?1 AND removed_at IS NULL").bind(email).first();
  if (!row) return oops(404, "That person is no longer on the list. The page now shows the latest list.", await state(env, me));
  const [done] = await env.DB.batch([
    env.DB.prepare("UPDATE reviewers SET removed_by = ?2, removed_at = " + NOW + " WHERE email = ?1 AND removed_at IS NULL AND " + ACTOR_IS_ADMIN(2) +
      " AND (role <> 'admin' OR " + OTHER_ADMIN_LEFT + ")").bind(email, me.email),
    /* the log takes the name and role from the row as it was removed, not from the earlier read */
    env.DB.prepare("INSERT INTO reviewer_changes (by_email, action, email, name, role) SELECT ?1, 'remove', email, name, role FROM reviewers WHERE email = ?2 AND changes() > 0").bind(me.email, email),
  ]);
  if (!done.meta.changes) return oops(409, RACE, await state(env, me));
  return json({ ok: true, action: "remove", ...(await state(env, me, await signin(env, true))) });
}

/* me: the signed-in admin's row from the list. */
export async function admin(req, env, url, me) {
  const path = url.pathname.toLowerCase().replace(/\/+$/, "") || "/admin";
  if (req.method === "GET" || req.method === "HEAD") {
    if (path === "/admin") return send(PAGE, "text/html; charset=utf-8");
    if (path === "/admin/admin.js") return send(SCRIPT, "text/javascript; charset=utf-8");
    if (path === "/admin/admin.css") return send(STYLE, "text/css; charset=utf-8");
    if (path === "/admin/api") return json(await state(env, me));
    return oops(404, "not found");
  }
  if (req.method !== "POST") return oops(405, "method not allowed");
  if (req.headers.get("Origin") !== url.origin || (req.headers.get("Sec-Fetch-Site") || "same-origin") !== "same-origin") return oops(403, "cross-site request refused");
  if (!/^application\/json\b/i.test(req.headers.get("Content-Type") || "")) return oops(415, "send JSON");
  let b; try { const t = await req.text(); if (t.length > 2000) return oops(413, "too long"); b = JSON.parse(t); } catch { return oops(400, "bad json"); }
  if (!b || typeof b !== "object") return oops(400, "bad json");
  if (path === "/admin/api/save") return save(env, me, b);
  if (path === "/admin/api/remove") return remove(env, me, b);
  if (path === "/admin/api/sync") return json({ ok: true, ...(await state(env, me, await signin(env, true))) });
  return oops(404, "not found");
}

/* ---------- the page ---------- */
const PAGE = String.raw`<!doctype html>
<html lang="en">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
<meta name="color-scheme" content="light dark">
<title>Reviewer list · GNYC site review</title>
<link rel="stylesheet" href="/admin/admin.css">
<script src="/admin/admin.js" defer></script>
</head>
<body>
<a class="skip" href="#main">Skip to main content</a>
<header class="top">
  <div class="wrap">
    <p class="eyebrow"><a href="/">GNYC site review</a></p>
    <h1>Reviewer list</h1>
    <p class="lead">People on this list can sign in to <span class="nb">site-review.gnycyouth.org</span> with a code sent to their email.</p>
    <p class="me" id="me">Loading the list…</p>
  </div>
</header>
<main id="main" class="wrap" tabindex="-1">
  <section class="card" aria-labelledby="form-title">
    <h2 id="form-title">Add a reviewer</h2>
    <form id="form" novalidate>
      <fieldset id="fields" disabled>
        <div class="fields">
          <div class="field">
            <label for="name">Full name</label>
            <input id="name" name="name" autocomplete="off" required maxlength="80" aria-describedby="name-err">
            <p class="err" id="name-err"></p>
          </div>
          <div class="field">
            <label for="email">Email</label>
            <input id="email" name="email" type="email" autocomplete="off" required maxlength="254" spellcheck="false" aria-describedby="email-note email-err">
            <p class="note" id="email-note" hidden>The email cannot be changed. To use a new one, add the person again with it, then remove this entry.</p>
            <p class="err" id="email-err"></p>
          </div>
          <div class="field">
            <label for="role">Role</label>
            <select id="role" name="role" aria-describedby="role-note role-err">
              <option value="reviewer">Reviewer</option>
              <option value="admin">Admin</option>
            </select>
            <p class="err" id="role-err"></p>
          </div>
        </div>
        <p class="note" id="role-note" hidden>To open this page, an admin also needs the site owner to add their email in Cloudflare.</p>
        <div class="actions">
          <button type="submit" id="submit" class="primary">Add to the list</button>
          <button type="button" id="cancel" hidden>Cancel</button>
        </div>
      </fieldset>
      <p class="status" id="status" role="status" tabindex="-1">The form opens once the list has loaded.</p>
    </form>
  </section>

  <section aria-labelledby="on-title">
    <h2 id="on-title">On the list <span class="count" id="on-count"></span></h2>
    <p class="signin" id="signin" role="status"></p>
    <div id="signin-act"></div>
    <p class="status" id="on-status" role="status" tabindex="-1"></p>
    <ul class="list" id="on" data-empty="Nobody is on the list yet."><li class="empty">Loading…</li></ul>
  </section>

  <section aria-labelledby="off-title">
    <h2 id="off-title">Removed <span class="count" id="off-count"></span></h2>
    <ul class="list" id="off" data-empty="Nobody has been removed."><li class="empty">Loading…</li></ul>
  </section>

  <section aria-labelledby="log-title">
    <h2 id="log-title">Change log</h2>
    <ol class="list log" id="log" data-empty="No changes yet."><li class="empty">Loading…</li></ol>
  </section>
</main>
</body>
</html>`;

const SCRIPT = String.raw`"use strict";
(function () {
  var data = null, editing = null, confirming = null, busy = false;
  var $ = function (id) { return document.getElementById(id); };
  var when = new Intl.DateTimeFormat("en-US", { timeZone: "America/New_York", month: "short", day: "numeric", year: "numeric", hour: "numeric", minute: "2-digit" });
  var day = function (s) { return s ? when.format(new Date(s)) : "an unknown time"; };
  var OFFLINE = "Could not reach the list. Check your connection, then reload the page. If your sign-in has ended, reloading asks you to sign in again.";
  var who = function (email) {
    if (!email) return "someone";
    if (email === "setup") return "the setup";
    var r = data && data.reviewers.filter(function (x) { return x.email === email; })[0];
    return r ? r.name : email;
  };
  function el(tag, cls, text) { var e = document.createElement(tag); if (cls) e.className = cls; if (text != null) e.textContent = text; return e; }
  function button(text, cls, label, fn) { var b = el("button", cls, text); b.type = "button"; if (label) b.setAttribute("aria-label", label); b.addEventListener("click", fn); return b; }
  function say(id, msg, bad, focus) { var s = $(id); s.textContent = msg; s.className = "status" + (bad ? " bad" : msg ? " good" : ""); if (focus && msg) s.focus(); }
  function fieldError(field, msg) {
    ["name", "email", "role"].forEach(function (f) { $(f + "-err").textContent = ""; $(f).removeAttribute("aria-invalid"); });
    if (field && $(field + "-err")) { $(field + "-err").textContent = msg; $(field).setAttribute("aria-invalid", "true"); $(field).focus(); return true; }
    return false;
  }

  /* Every answer is JSON from the Worker; anything else (a sign-in page after a redirect, a dropped connection) is OFFLINE. */
  function call(path, body) {
    var opt = body ? { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify(body), credentials: "same-origin", redirect: "error" } : { credentials: "same-origin", redirect: "error" };
    return fetch("/admin/api" + path, opt).catch(function () { throw { message: OFFLINE }; }).then(function (r) {
      return r.json().catch(function () { return null; }).then(function (j) {
        if (!j) throw { message: r.status === 403 ? "This page is only for reviewer-list admins. If you were an admin a moment ago, another admin may have changed your role." : OFFLINE };
        if (j.reviewers) data = j;   /* a refused change still brings the latest list */
        if (!r.ok) throw { message: j.error || OFFLINE, field: j.field, fresh: !!j.reviewers };
        return j;
      });
    });
  }

  function person(r, removed) {
    var li = el("li", "row");
    var main = el("div", "who");
    var line = el("span", "name", r.name);
    if (r.role === "admin") line.appendChild(el("span", "badge", "Admin"));
    if (!removed && data.me.email === r.email) line.appendChild(el("span", "you", "(you)"));
    main.appendChild(line);
    main.appendChild(el("span", "email", r.email));
    li.appendChild(main);
    li.appendChild(el("p", "meta", removed ? "Removed " + day(r.removed_at) + " by " + who(r.removed_by) : "Added " + day(r.added_at) + " by " + who(r.added_by)));
    var act = el("div", "act");
    if (removed) {
      act.appendChild(button("Add back", null, "Add " + r.name + " back to the list", function () { startEdit(r, true); }));
    } else if (confirming === r.email) {
      li.classList.add("confirm");
      var q = el("p", "ask", "Remove " + r.name + "? They lose access on their next page load. You can add them back later.");
      q.id = "ask"; li.appendChild(q);   /* before the buttons, which are appended below */
      var yes = button("Yes, remove", "danger", "Yes, remove " + r.name, function () { removeOne(r, yes); });
      yes.setAttribute("aria-describedby", "ask");
      var keep = button("Keep", null, "Keep " + r.name + " on the list", function () { confirming = null; render(); focusRow(r.email, "Remove"); });
      act.appendChild(keep); act.appendChild(yes);
      setTimeout(function () { keep.focus(); }, 0);
    } else {
      act.appendChild(button("Edit", null, "Edit " + r.name, function () { startEdit(r, false); }));
      if (data.me.email !== r.email) act.appendChild(button("Remove", null, "Remove " + r.name, function () { confirming = r.email; render(); }));
    }
    li.appendChild(act);
    li.setAttribute("data-email", r.email);
    li.tabIndex = 0;   /* Tab, a click or a tap focuses the row, which shows its buttons */
    li.appendChild(el("span", "sr", "Focus this row to show its buttons."));
    return li;
  }
  /* The row's buttons exist on screen only while the row has focus, so focus the row first, then the button. */
  function focusRow(email, word) {
    var li = Array.prototype.filter.call(document.querySelectorAll("#on .row"), function (x) { return x.getAttribute("data-email") === email; })[0];
    if (!li) return;
    li.focus();
    var b = Array.prototype.filter.call(li.querySelectorAll("button"), function (x) { return x.textContent === word; })[0];
    if (b) b.focus();
  }

  function fill(box, items, make) {
    box.textContent = "";
    if (!items.length) { box.appendChild(el("li", "empty", box.getAttribute("data-empty"))); return; }
    items.forEach(function (x) { box.appendChild(make(x)); });
  }

  /* The sign-in list is the Cloudflare list that decides who gets an email code. The line shows only when something
     needs doing (a match is the normal state, so it stays silent), names who is affected, and says what Update does. */
  function names(emails) {   /* at most three, then "and N more" */
    var n = emails.map(function (e) { var r = data.reviewers.filter(function (x) { return x.email === e; })[0]; return r ? r.name : e; });
    return n.length > 3 ? n.slice(0, 3).join(", ") + " and " + (n.length - 3) + " more" : n.join(", ");
  }
  /* The text sits in a live region (#signin) and changes only when its message changes, so saves and removes do not
     re-announce it; the button sits outside it (#signin-act). */
  var shown = null;
  function signinNote() {
    var s = data.signin || {}, msg = "", bad = true, act = null;
    if (!s.configured) { msg = "New people also need adding to the sign-in list in Cloudflare by hand: this page is not connected to it yet."; bad = false; }
    else if (s.ok) msg = "";
    else if (s.error) { msg = "The sign-in list could not be checked. Try again in a minute."; act = "Check again"; }
    else {
      var parts = [];
      if (s.missing.length) parts.push("let " + names(s.missing) + " get a sign-in code");
      if (s.extra.length) parts.push("stop " + names(s.extra) + " from getting one (not on this list)");
      msg = "The sign-in list differs from this list. Updating it will " + parts.join(", and ") + ".";
      act = "Update the sign-in list";
    }
    var key = msg + "|" + bad + "|" + act;
    if (key === shown) return;
    shown = key;
    $("signin").className = "signin" + (bad ? " bad" : "");
    $("signin").textContent = msg;
    $("signin-act").textContent = "";
    if (act) $("signin-act").appendChild(button(act, null, null, act === "Check again" ? recheck : update));
  }
  /* Check again only reads: it reloads the list and the comparison and writes nothing. If the lists then differ, the
     differs state says what an update would change before it is offered. */
  function recheck(ev) {
    var b = ev.currentTarget; b.disabled = true; b.textContent = "Checking…";
    call("").then(function () { shown = null; render(); if (data.signin.ok) say("on-status", "The sign-in list matches this list.", false, true); })
      .catch(function (e) { shown = null; render(); say("on-status", e.message, true, true); });
  }
  function update(ev) {
    var b = ev.currentTarget; b.disabled = true; b.textContent = "Updating…";
    call("/sync", {}).then(function () {
      shown = null; render();
      say("on-status", data.signin.ok ? "The sign-in list now matches this list." : "The sign-in list still differs. Try again in a minute.", !data.signin.ok, true);
    }).catch(function (e) { shown = null; render(); say("on-status", e.message, true, true); });
  }

  var VERB = { add: "added", remove: "removed", update: "changed" };
  function render() {
    var on = data.reviewers.filter(function (r) { return !r.removed_at; });
    var off = data.reviewers.filter(function (r) { return r.removed_at; });
    $("me").textContent = "Signed in as " + data.me.name + ".";
    signinNote();
    $("on-count").textContent = "(" + on.length + ")";
    $("off-count").textContent = "(" + off.length + ")";
    fill($("on"), on, function (r) { return person(r, false); });
    fill($("off"), off, function (r) { return person(r, true); });
    fill($("log"), data.changes, function (c) {
      var li = el("li", "row");
      var t = el("time", null, day(c.at)); t.setAttribute("datetime", c.at); li.appendChild(t);
      li.appendChild(el("span", null, who(c.by_email) + " " + VERB[c.action] + " " + c.name + " (" + c.email + ")" + (c.action === "remove" ? "" : " as " + (c.role === "admin" ? "Admin" : "Reviewer"))));
      return li;
    });
  }
  function broken(msg) {
    $("me").textContent = "The list is not available.";
    ["on", "off", "log"].forEach(function (id) { var b = $(id); b.textContent = ""; b.appendChild(el("li", "empty", "Not loaded.")); });
    say("on-status", msg, true);
    say("status", "You can add people once the list loads.", true);
    var again = button("Reload the page", null, null, function () { location.reload(); });
    $("on-status").appendChild(document.createTextNode(" ")); $("on-status").appendChild(again);
  }

  function startEdit(r, again) {
    editing = again ? null : r.email; confirming = null;
    $("name").value = r.name; $("email").value = r.email; $("role").value = r.role;
    $("email").readOnly = !again; $("email-note").hidden = again;
    $("form-title").textContent = again ? "Add " + r.name + " back" : "Change " + r.name;
    $("submit").textContent = again ? "Add back to the list" : "Save changes";
    $("cancel").hidden = false; say("status", ""); fieldError();
    $("role-note").hidden = $("role").value !== "admin";
    render();
    $("form").scrollIntoView({ behavior: matchMedia("(prefers-reduced-motion: reduce)").matches ? "auto" : "smooth", block: "start" });
    $("name").focus();
  }
  function reset() {
    editing = null; $("form").reset(); $("email").readOnly = false; $("email-note").hidden = true;
    $("form-title").textContent = "Add a reviewer"; $("submit").textContent = "Add to the list"; $("cancel").hidden = true;
    $("role-note").hidden = true; fieldError();
  }

  function removeOne(r, btn) {
    if (busy) return; busy = true; btn.disabled = true; btn.textContent = "Removing…";
    call("/remove", { email: r.email }).then(function () { confirming = null; render(); say("on-status", r.name + " was removed.", false, true); })
      .catch(function (e) { confirming = null; if (data) render(); say("on-status", e.message, true, true); })
      .then(function () { busy = false; });
  }

  document.addEventListener("keydown", function (ev) {
    if (ev.key === "Escape" && confirming) { var em = confirming; confirming = null; render(); focusRow(em, "Remove"); }
  });
  document.addEventListener("DOMContentLoaded", function () {
    $("role").addEventListener("change", function () { $("role-note").hidden = $("role").value !== "admin"; });
    $("cancel").addEventListener("click", function () { reset(); say("status", ""); $("name").focus(); });
    $("form").addEventListener("submit", function (ev) {
      ev.preventDefault();
      if (busy) return;
      var name = $("name").value.trim(), email = $("email").value.trim();
      if (!name) { fieldError("name", "Write the person's full name."); return; }
      if (!/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(email)) { fieldError("email", "Write a full email address, such as name@example.org."); return; }
      fieldError(); busy = true; var label = $("submit").textContent; $("submit").disabled = true; $("submit").textContent = "Saving…";
      var was = editing;
      call("/save", { name: name, email: email, role: $("role").value }).then(function (j) {
        reset(); render();
        say("status", j.unchanged ? "Nothing to change." : was ? name + " was updated." : name + " is on the list. They can sign in shortly, once Cloudflare picks up the change.", false, true);
      }).catch(function (e) {
        if (e.fresh) render();
        if (!fieldError(e.field, e.message)) say("status", e.message, true, true);
      }).then(function () { busy = false; $("submit").disabled = false; if ($("submit").textContent === "Saving…") $("submit").textContent = label; });
    });
    call("").then(function () { render(); $("fields").disabled = false; say("status", ""); }).catch(function (e) { broken(e.message); });
  });
})();`;

/* Colours: the prototype's palette (index.html Tailwind config: primary #006194, on-surface #131b2e, surface #faf8ff,
   outline #707881, outline-variant #bfc7d2, error #ba1a1a, tertiary #6d5e00, tertiary-fixed #ffe247, inverse-primary
   #93ccff); the dark set follows the same hues. Spacing on a 4px grid; two weights (400, 600). */
const STYLE = String.raw`:root{--bg:#faf8ff;--card:#fff;--ink:#131b2e;--muted:#3f4850;--line:#bfc7d2;--field:#707881;--soft:#eaedff;--primary:#006194;--on-primary:#fff;--band:#006194;--on-band:#fff;--focus:#0284c7;--bad:#ba1a1a;--on-bad:#fff;--admin:#524600;--admin-soft:#ffe247;
  color-scheme:light dark;font:16px/1.5 system-ui,-apple-system,"Segoe UI",Roboto,sans-serif;background:var(--bg);color:var(--ink)}
@media (prefers-color-scheme:dark){:root{--bg:#0e1424;--card:#171f33;--ink:#eef0ff;--muted:#bec6e0;--line:#3f465c;--field:#8a92a8;--soft:#222b44;--primary:#93ccff;--on-primary:#001d31;--band:#004b73;--on-band:#fff;--focus:#93ccff;--bad:#ffb4ab;--on-bad:#410002;--admin:#ffe247;--admin-soft:#3a3300}}
*{box-sizing:border-box}body{margin:0}h1,h2{font-weight:600}
.wrap{max-width:68rem;margin:0 auto;padding:0 1.25rem}
main:focus{outline:none}
.skip{position:absolute;left:-999px}.skip:focus{left:1rem;top:1rem;background:var(--card);color:var(--ink);padding:.5rem 1rem;border-radius:.5rem;z-index:9}
.top{background:var(--band);color:var(--on-band);padding:2rem 0;margin-bottom:2rem}
.top a{color:var(--on-band)}.top a:focus-visible{outline-color:var(--on-band)}.nb{white-space:nowrap}.eyebrow{margin:0 0 .25rem;font-size:.875rem;letter-spacing:.04em;text-transform:uppercase;font-weight:600}
h1{margin:0 0 .5rem;font-size:clamp(1.75rem,4vw,2.5rem);line-height:1.2}
.lead{margin:0;max-width:36rem}.me{margin:.75rem 0 0;font-size:.875rem}
h2{font-size:1.25rem;margin:2rem 0 .75rem}.count{color:var(--muted);font-weight:400}
.card{background:var(--card);border:1px solid var(--line);border-radius:.75rem;padding:1.25rem}
.card h2{margin-top:0}
fieldset{border:0;margin:0;padding:0;min-width:0}
.fields{display:grid;grid-template-columns:2fr 2fr 1fr;gap:1rem}
.field{display:flex;flex-direction:column;gap:.5rem}
label{font-weight:600;font-size:.875rem}
input,select{font:inherit;color:var(--ink);background:var(--bg);border:1px solid var(--field);border-radius:.5rem;padding:.5rem .75rem;min-height:2.75rem}
input[readonly]{background:var(--soft);color:var(--muted)}
input[aria-invalid=true]{border-color:var(--bad);border-width:2px}
input:focus-visible,select:focus-visible,button:focus-visible,a:focus-visible,.status:focus-visible{outline:3px solid var(--focus);outline-offset:2px}
.note{margin:0;color:var(--muted);font-size:.875rem}.fields+.note{margin-top:.75rem}
.err{margin:0;color:var(--bad);font-size:.875rem}.err:empty{display:none}
.actions{display:flex;gap:.75rem;margin-top:1rem;flex-wrap:wrap}
button{font:inherit;font-weight:600;border-radius:9999px;padding:.5rem 1rem;min-height:2.75rem;cursor:pointer;border:1px solid var(--field);background:transparent;color:var(--ink)}
button:hover{background:var(--soft)}
button.primary{background:var(--primary);border-color:var(--primary);color:var(--on-primary)}
button.danger{background:var(--bad);border-color:var(--bad);color:var(--on-bad)}
button:disabled{opacity:.6;cursor:progress}
.status{margin:.75rem 0 0;font-weight:600}.status:empty{display:none}.status.bad{color:var(--bad)}.status.good{color:var(--primary)}
section>.status{margin:0 0 .75rem}.signin{margin:0 0 .75rem;color:var(--muted);font-size:.875rem}.signin.bad{color:var(--bad);font-weight:600}.signin:empty{display:none}#signin-act button{display:block;margin:0 0 .75rem}#signin-act:empty{display:none}.status button{display:block;margin-top:.5rem}
.list{list-style:none;margin:0;padding:0;background:var(--card);border:1px solid var(--line);border-radius:.75rem;overflow:hidden}
.row{position:relative;display:grid;grid-template-columns:minmax(0,2fr) minmax(0,2fr) 13.5rem;min-height:4.5rem;gap:.5rem 1rem;align-items:center;padding:.75rem 1.25rem;border-top:1px solid var(--line)}
.row:first-child{border-top:0}
.row.confirm{background:var(--soft)}
.who{display:flex;flex-direction:column;min-width:0}.name{font-weight:600;display:flex;gap:.5rem;align-items:center;flex-wrap:wrap}
.email{color:var(--muted);font-size:.875rem;overflow-wrap:anywhere}
.meta{margin:0;color:var(--muted);font-size:.875rem}
.ask{margin:0;grid-column:1/3;font-weight:600}
.act{display:flex;gap:.5rem;justify-content:flex-end;align-items:center}
.act>*{min-width:6rem;white-space:nowrap}
.you{color:var(--muted);font-size:.875rem;font-weight:400}
.badge{font-size:.75rem;font-weight:600;padding:0 .5rem;border-radius:9999px;background:var(--admin-soft);color:var(--admin)}
.empty{padding:1rem 1.25rem;color:var(--muted)}
.log{margin-bottom:3rem}.log .row{grid-template-columns:12rem 1fr}
.log time{color:var(--muted);font-size:.875rem;font-variant-numeric:tabular-nums}
@media (max-width:52rem){.fields{grid-template-columns:1fr 1fr}.fields .field:first-child{grid-column:1/-1}
  .row{grid-template-columns:1fr}.act{justify-content:flex-start}.ask{grid-column:1}}
@media (max-width:30rem){.fields{grid-template-columns:1fr}.log .row{grid-template-columns:1fr;gap:0}}
/* Row buttons show on hover or focus (Darwin Garcia, 2026-11-28, per the quality bar's calm rule): the row itself is
   focusable (Tab, click or tap), and focusing it shows its buttons, next in the tab order. The confirm row always shows them. */
.row:focus{outline:none}.row:focus-visible{outline:3px solid var(--focus);outline-offset:-3px}.row:focus-within:not(:focus-visible){background:var(--soft)}
.row .act{display:none}.row:hover .act,.row:focus-within .act,.row.confirm .act{display:flex}
.sr{position:absolute;width:1px;height:1px;overflow:hidden;clip-path:inset(50%);white-space:nowrap}
@media (prefers-reduced-motion:reduce){*{scroll-behavior:auto!important}}`;
