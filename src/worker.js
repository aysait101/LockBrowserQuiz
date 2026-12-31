import { Fail, open, token, hash, utf8, toB64, fromB64, decodeJson } from "./util.js";
export { Room } from "./room.js";
export { Directory } from "./directory.js";

const G = "https://accounts.google.com/gsi/";
const ISSUERS = ["accounts.google.com", "https://accounts.google.com"];
const HOURS = 12;

export default {
  async fetch(request, env, ctx) {
    try { return await handle(request, env, ctx); }
    catch (e) {
      if (!(e instanceof Fail)) console.error(e);
      return json({ error: e instanceof Fail ? e.message : "Something went wrong. Please try again." }, e instanceof Fail ? e.status : 500);
    }
  },
};

async function handle(request, env, ctx) {
  const url = new URL(request.url), p = url.pathname, get = request.method === "GET";
  const local = ["localhost", "127.0.0.1"].includes(url.hostname), demo = env.DEMO === "1" && local;
  const domains = String(env.ALLOWED_DOMAINS || "").toLowerCase().split(",").map((d) => d.trim()).filter(Boolean);
  const clientId = String(env.GOOGLE_CLIENT_ID || "").trim();
  if (!domains.length || (!demo && !clientId)) return page("<h1>Setup is not finished</h1><p>Add GOOGLE_CLIENT_ID and ALLOWED_DOMAINS in the Worker's settings.</p>", url, 500);

  const directory = env.DIRECTORY.getByName("main"), room = (id) => env.ROOM.getByName(id);
  const jar = Object.fromEntries((request.headers.get("Cookie") || "").split(";").map((c) => c.trim().split("=")).filter((c) => c.length === 2));
  const cookie = (n, v, secs) => ({ "Set-Cookie": `${n}=${v}; Path=/; Max-Age=${secs}; HttpOnly; SameSite=Lax${local ? "" : "; Secure"}` });
  const file = async (n) => page((await env.ASSETS.fetch(new URL(`/${n}.html`, url))).body, url);
  const user = () => readSession(jar.session, directory, domains);
  const need = async () => (await user()) || (() => { throw new Fail(401, "Please sign in."); })();
  const login = async (email, name) => json({ ok: true }, 200, cookie("session", await makeSession({ email, name }, directory), HOURS * 3600));
  const studentCookie = async (id) => "st_" + (await hash(id)).slice(0, 12).replace(/-/g, "_");
  let m;

  if ((!get || p.startsWith("/ws/")) && request.headers.get("Origin") !== url.origin) throw new Fail(403, "Open the site at " + url.origin);

  if (p.startsWith("/ws/")) {
    if (request.headers.get("Upgrade") !== "websocket") throw new Fail(426, "Expected a live connection.");
    const id = url.searchParams.get("id") || "", h = new Headers(request.headers);
    h.delete("x-user"); h.delete("x-device");
    if (!/^[\w-]{16,40}$/.test(id)) throw new Fail(404, "Not found.");
    if (p === "/ws/room") h.set("x-user", encodeURIComponent(JSON.stringify(await need())));
    else { const d = jar[await studentCookie(id)]; if (!d) throw new Fail(403, "Forbidden"); h.set("x-device", d); }
    return room(id).fetch(new Request(request, { headers: h }));
  }
  if (get) {
    if (p === "/") return file((await user()) ? "home" : "login");
    if (/^\/s\/[\w-]{16,40}$/.test(p)) return file("student");
    if ((m = /^\/room\/([\w-]{16,40})$/.exec(p))) {
      const u = await user();
      if (u && !(await room(m[1]).canOpen(u.email)).error) return file("room");
      return new Response(null, { status: 303, headers: { Location: "/" } });
    }
    if (p === "/api/config") { const nonce = token(); return json({ demo, clientId, domains, nonce }, 200, cookie("login_nonce", nonce, 3600)); }
  }

  // Students (no login)
  if ((m = /^\/api\/s\/([\w-]{16,40})(\/claim)?$/.exec(p))) {
    const name = await studentCookie(m[1]);
    if (get && !m[2]) return json(await open(room(m[1]).studentPage(jar[name])));
    if (!get && m[2]) return json({ ok: true }, 200, cookie(name, await open(room(m[1]).claim((await body(request)).student, jar[name])), 86400));
  }

  if (!get && p === "/api/login") {
    let c; try { c = await verifyGoogle(String((await body(request)).credential), clientId); }
    catch (e) { console.warn("Google token rejected:", e.message); throw new Fail(401, "Sign-in failed. Refresh the page and try again."); }
    if (!jar.login_nonce || c.nonce !== jar.login_nonce) throw new Fail(401, "This page expired. Refresh it and try again.");
    // "hd" is set by Google only for accounts your Workspace owns. The email ending alone is not proof.
    if (c.email_verified !== true || !domains.includes(String(c.hd || "").toLowerCase())) throw new Fail(403, onlyFor(domains));
    return login(c.email.toLowerCase(), c.name || c.email);
  }
  if (!get && p === "/api/demo-login" && demo) {
    const e = String((await body(request)).email || "").trim().toLowerCase();
    if (!/^[^@\s]+@[^@\s]+$/.test(e) || !domains.includes(e.split("@")[1])) throw new Fail(403, onlyFor(domains));
    return login(e, e.split("@")[0]);
  }

  // Teachers
  const u = await need();
  if (!get && p === "/api/logout") return json({ ok: true }, 200, cookie("session", "", 0));
  if (get && p === "/api/me") return json({ email: u.email, name: u.name, quizzes: await directory.list(u.email) });
  if (!get && p === "/api/quizzes") {
    const b = await body(request), title = String(b.title || "").trim().slice(0, 120), names = readNames(b.students);
    if (!title) throw new Fail(400, "Give the quiz a name.");
    const form = parseForm(await expand(b.formLink)), id = token(15);
    const { warning, simple } = await checkForm(form);
    const code = await directory.add(id, u.email, title, names.length);
    try { await room(id).create({ id, owner: u.email, title, ...form, max: Math.min(20, Math.max(1, Math.round(Number(b.maxExits)) || 2)), sections: 0, code }, names, simple); }
    catch (e) { await directory.remove(id); throw e; }
    return json({ id, warning });
  }
  if (!get && p === "/api/join") {
    const id = await open(directory.join(u.email, String((await body(request)).code || "").toUpperCase().replace(/[^A-Z0-9]/g, "")));
    await open(room(id).addProctor(u.email));
    return json({ id });
  }
  if ((m = /^\/api\/quizzes\/([\w-]{16,40})(?:\/(action|check|log\.csv))?$/.exec(p))) {
    const r = room(m[1]);
    if (get && m[2] === "log.csv") return new Response(await open(r.csv(u.email)), { headers: { ...BASE, "Content-Type": "text/csv; charset=utf-8", "Content-Disposition": 'attachment; filename="proctor-log.csv"' } });
    if (!get && m[2] === "action") { const x = await open(r.act(u.email, await body(request))); if (x.status) await directory.status(m[1], x.status);
      // The teacher may have changed the form's settings since creating the room.
      if (x.form) ctx.waitUntil(checkForm(x).then((c) => r.setAuto(c.simple)));
      return json({ ok: true }); }
    if (!get && m[2] === "check") return json(await open(r.check(u.email, (await body(request)).codes)));
    if (request.method === "DELETE" && !m[2]) { await open(r.destroy(u.email)); await directory.remove(m[1]); return json({ ok: true }); }
  }
  throw new Fail(404, "Not found.");
}

// ---------- Responses ----------
const BASE = { "Cache-Control": "no-store", "X-Content-Type-Options": "nosniff" };
const json = (d, status = 200, headers = {}) => new Response(JSON.stringify(d), { status, headers: { ...BASE, "Content-Type": "application/json", ...headers } });
const page = (b, url, status = 200) => new Response(b, { status, headers: { ...BASE, "Content-Type": "text/html; charset=utf-8",
  "Referrer-Policy": url.protocol === "http:" ? "no-referrer-when-downgrade" : "strict-origin-when-cross-origin", "Cross-Origin-Opener-Policy": "same-origin-allow-popups",
  "Content-Security-Policy": `default-src 'none'; base-uri 'none'; form-action 'self'; frame-ancestors 'none'; script-src 'self' ${G}client; style-src 'self' 'unsafe-inline' ${G}style; connect-src 'self' ${url.origin.replace(/^http/, "ws")} ${G}; img-src 'self' data:; frame-src https://docs.google.com ${G}` } });
const onlyFor = (domains) => `Only ${domains.map((d) => "@" + d).join(" or ")} accounts can sign in.`;
async function body(request) {
  const t = await request.text();
  if (t.length > 200000) throw new Fail(413, "That is too long.");
  try { return (t && JSON.parse(t)) || {}; } catch { throw new Fail(400, "Bad request."); }
}

// ---------- Login ----------
let signingKey; // kept while this copy of the Worker is alive
const getKey = (directory) => (signingKey ??= directory.secret().then((s) => crypto.subtle.importKey("raw", utf8(s), { name: "HMAC", hash: "SHA-256" }, false, ["sign", "verify"])).catch((e) => { signingKey = null; throw e; }));
async function makeSession(u, directory) {
  const b = toB64(utf8(JSON.stringify({ ...u, exp: Date.now() + HOURS * 3600e3 })));
  return `${b}.${toB64(await crypto.subtle.sign("HMAC", await getKey(directory), utf8(b)))}`;
}
async function readSession(value, directory, domains) {
  const [b, sig] = String(value || "").split(".");
  if (!b || !sig) return null;
  try {
    if (!(await crypto.subtle.verify("HMAC", await getKey(directory), fromB64(sig), utf8(b)))) return null;
    const s = decodeJson(b);
    return s.exp > Date.now() && domains.includes(s.email.split("@").pop()) ? { email: s.email, name: s.name } : null;
  } catch { return null; }
}
let googleKeys = { keys: [], until: 0 };
async function verifyGoogle(t, clientId) {
  const [h, c, s, extra] = t.split(".");
  if (!s || extra !== undefined) throw new Error("malformed");
  const head = decodeJson(h), claims = decodeJson(c);
  if (head.alg !== "RS256") throw new Error("unexpected algorithm");
  if (Date.now() > googleKeys.until) {
    const r = await fetch("https://www.googleapis.com/oauth2/v3/certs");
    if (!r.ok) throw new Error("could not load Google keys");
    googleKeys = { keys: (await r.json()).keys, until: Date.now() + Number(/max-age=(\d+)/.exec(r.headers.get("Cache-Control") || "")?.[1] || 300) * 1000 };
  }
  const k = googleKeys.keys.find((x) => x.kid === head.kid);
  if (!k) throw new Error("unknown key");
  const alg = { name: "RSASSA-PKCS1-v1_5", hash: "SHA-256" };
  const key = await crypto.subtle.importKey("jwk", { kty: k.kty, n: k.n, e: k.e }, alg, false, ["verify"]);
  if (!(await crypto.subtle.verify(alg, key, fromB64(s), utf8(`${h}.${c}`)))) throw new Error("bad signature");
  if (!ISSUERS.includes(claims.iss) || claims.aud !== clientId || !(claims.exp * 1000 > Date.now())) throw new Error("wrong issuer, app or time");
  return claims;
}

// ---------- Quiz details ----------
function readNames(text) {
  const names = String(text || "").split(/\r?\n/).map((n) => n.trim().replace(/\s+/g, " ").slice(0, 100)).filter(Boolean), seen = new Set();
  if (!names.length || names.length > 500) throw new Fail(400, "Add between 1 and 500 student names, one per line.");
  for (const n of names) { const k = n.toLowerCase(); if (seen.has(k)) throw new Fail(400, `"${n}" is listed twice. Add a class or number to tell them apart.`); seen.add(k); }
  return names;
}
function parseForm(link) {
  const bad = () => new Fail(400, "Paste a Google Form link. In Google Forms, press Send or Publish and copy the link.");
  let u; try { u = new URL(String(link).trim()); } catch { throw bad(); }
  const m = /^\/forms\/d\/(e\/)?([\w-]+)(?:\/|$)/.exec(u.pathname);
  if (u.protocol !== "https:" || u.hostname !== "docs.google.com" || !m) throw bad();
  // Optional: a pre-filled link with the word CODE in one question gives each student their own code.
  const e = [...u.searchParams].find(([k, v]) => /^entry\.\d+$/.test(k) && v.trim().toUpperCase() === "CODE");
  return { form: `https://docs.google.com/forms/d/${m[1] || ""}${m[2]}/viewform`, entry: e ? e[0] : "" };
}
async function expand(link) { // forms.gle short links
  let u; try { u = new URL(String(link).trim()); } catch { return link; }
  if (u.hostname !== "forms.gle") return link;
  try { return (await fetch("https://forms.gle" + u.pathname, { redirect: "manual", signal: AbortSignal.timeout(6000) })).headers.get("location") || link; }
  catch { throw new Fail(400, "The short link could not be opened. Open the form and paste its full address."); }
}
// Opens the form as a signed-out student would. "simple" means it opens without a sign-in and has one section,
// so the only thing that can change its page is Submit.
async function checkForm({ form, entry }) {
  const say = (warning, simple = false) => ({ warning, simple });
  try {
    let url = form;
    for (let i = 0; i < 4; i++) {
      const r = await fetch(url, { redirect: "manual", signal: AbortSignal.timeout(6000) }), to = r.headers.get("location");
      if (to) {
        const next = new URL(to, url);
        if (next.hostname === "accounts.google.com") return say("Students would have to sign in to Google. In the form settings, turn off Limit to 1 response, do not collect Verified emails, and let anyone with the link respond.");
        if (next.pathname.endsWith("/closedform")) return say("This form is not accepting responses.");
        if (next.hostname !== "docs.google.com") break;
        url = next.href; continue;
      }
      if (!r.ok) break;
      const page = await r.text();
      return say(!entry || page.includes(entry.slice(6)) ? "" : "The Exam code question was not found. Make a new pre-filled link.", oneSection(page));
    }
  } catch {}
  return say("The form could not be checked. Open the student link yourself before the exam.");
}
export function oneSection(page) { // Google lists the questions in the page; type 8 starts a new section
  try {
    const items = JSON.parse(/FB_PUBLIC_LOAD_DATA_\s*=\s*([\s\S]*?);\s*<\/script>/.exec(page)[1])[1][1];
    return Array.isArray(items) && items.length > 0 && !items.some((i) => i[3] === 8);
  } catch { return false; }
}
