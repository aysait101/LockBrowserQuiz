import http from "node:http";
import { readFileSync } from "node:fs";
import { randomBytes, randomInt, createHash } from "node:crypto";
import { DatabaseSync } from "node:sqlite";
import { WebSocketServer } from "ws";
import { OAuth2Client } from "google-auth-library";

const env = process.env;
const DEMO = env.DEMO === "1";
const PORT = Number(env.PORT || 3000);
const ORIGIN = new URL(env.PUBLIC_URL || "http://localhost:3000").origin;
const LOCAL = ["localhost", "127.0.0.1"].includes(new URL(ORIGIN).hostname);
const DOMAINS = (env.ALLOWED_DOMAINS || "").toLowerCase().split(",").map((d) => d.trim()).filter(Boolean);
const CLIENT_ID = env.GOOGLE_CLIENT_ID || "";
if (!DOMAINS.length || (!DEMO && !CLIENT_ID)) { console.error("Set ALLOWED_DOMAINS and GOOGLE_CLIENT_ID in .env (see README)."); process.exit(1); }
if (DEMO && !LOCAL) { console.error("Demo login only works on localhost."); process.exit(1); }

// ---------- Database ----------
const db = new DatabaseSync(env.DB_FILE || "proctor.db");
db.exec(`PRAGMA journal_mode=WAL; PRAGMA foreign_keys=ON;
CREATE TABLE IF NOT EXISTS sessions(hash TEXT PRIMARY KEY, email TEXT, name TEXT, exp INTEGER);
CREATE TABLE IF NOT EXISTS quizzes(id TEXT PRIMARY KEY, owner TEXT, title TEXT, form TEXT, entry TEXT, max_exits INTEGER,
  token TEXT UNIQUE, code TEXT UNIQUE, status TEXT DEFAULT 'waiting', link_open INTEGER DEFAULT 1, sections INTEGER DEFAULT 0, created INTEGER);
CREATE TABLE IF NOT EXISTS proctors(quiz TEXT REFERENCES quizzes ON DELETE CASCADE, email TEXT, PRIMARY KEY(quiz,email));
CREATE TABLE IF NOT EXISTS students(id TEXT PRIMARY KEY, quiz TEXT REFERENCES quizzes ON DELETE CASCADE, pos INTEGER, name TEXT,
  exam_code TEXT, status TEXT DEFAULT 'absent', exits INTEGER DEFAULT 0, lim INTEGER DEFAULT 0, basic INTEGER DEFAULT 0, inside INTEGER DEFAULT 0, away_since INTEGER, page TEXT, device TEXT);
CREATE TABLE IF NOT EXISTS events(id INTEGER PRIMARY KEY, quiz TEXT REFERENCES quizzes ON DELETE CASCADE, student TEXT, at INTEGER, type TEXT, detail TEXT, actor TEXT);
CREATE INDEX IF NOT EXISTS ev ON events(quiz,id);`);
const one = (sql, ...a) => db.prepare(sql).get(...a);
const all = (sql, ...a) => db.prepare(sql).all(...a);
const run = (sql, ...a) => db.prepare(sql).run(...a);

const hash = (s) => createHash("sha256").update(s).digest("hex");
const token = (n = 18) => randomBytes(n).toString("base64url");
const LETTERS = "ABCDEFGHJKMNPQRSTUVWXYZ23456789"; // no 0/O or 1/I/L
const code = (n) => Array.from({ length: n }, () => LETTERS[randomInt(LETTERS.length)]).join("");
const log = (quiz, student, type, detail = "", actor = "") =>
  run("INSERT INTO events(quiz,student,at,type,detail,actor) VALUES(?,?,?,?,?,?)", quiz, student, Date.now(), type, detail, actor);

class Fail extends Error { constructor(status, msg) { super(msg); this.status = status; } }

// ---------- Sign-in ----------
const google = new OAuth2Client();
const cookies = (req) => Object.fromEntries((req.headers.cookie || "").split(";").map((c) => c.trim().split("=")).filter((c) => c.length === 2));
const setCookie = (res, name, value, secs) =>
  res.appendHeader("Set-Cookie", `${name}=${value}; Path=/; Max-Age=${secs}; HttpOnly; SameSite=Lax${LOCAL ? "" : "; Secure"}`);

function user(req) {
  const t = cookies(req).session;
  const s = t && one("SELECT email,name FROM sessions WHERE hash=? AND exp>?", hash(t), Date.now());
  return s ? { ...s } : null;
}
const need = (req) => user(req) || (() => { throw new Fail(401, "Please sign in."); })();
function startSession(res, email, name) {
  const t = token(32);
  run("DELETE FROM sessions WHERE exp<?", Date.now());
  run("INSERT INTO sessions VALUES(?,?,?,?)", hash(t), email, name, Date.now() + 12 * 3600e3);
  setCookie(res, "session", t, 12 * 3600);
}
async function googleLogin(req, res, body) {
  let c;
  try { c = (await google.verifyIdToken({ idToken: String(body.credential), audience: CLIENT_ID })).getPayload(); }
  catch { throw new Fail(401, "Sign-in failed. Refresh the page and try again."); }
  const nonce = cookies(req).login_nonce;
  if (!nonce || c.nonce !== nonce) throw new Fail(401, "This page expired. Refresh it and try again.");
  // "hd" is set by Google only for accounts your Workspace owns. The email ending alone is not proof.
  if (!c.email_verified || !DOMAINS.includes(String(c.hd || "").toLowerCase()))
    throw new Fail(403, `Only ${DOMAINS.map((d) => "@" + d).join(" or ")} accounts can sign in.`);
  startSession(res, c.email.toLowerCase(), c.name || c.email);
}

// ---------- Access ----------
function room(id, u) {
  const q = one("SELECT * FROM quizzes WHERE id=?", id);
  if (!q || (q.owner !== u.email && !one("SELECT 1 FROM proctors WHERE quiz=? AND email=?", id, u.email))) throw new Fail(404, "Room not found.");
  return q;
}
const owned = (id, u) => { const q = room(id, u); if (q.owner !== u.email) throw new Fail(403, "Only the teacher who made this quiz can do that."); return q; };
const tries = new Map(); // wrong proctor codes per teacher
function checkTries(email) {
  const recent = (tries.get(email) || []).filter((t) => t > Date.now() - 600e3);
  tries.set(email, recent);
  if (recent.length >= 10) throw new Fail(429, "Too many wrong codes. Wait 10 minutes.");
  return recent;
}

// ---------- Google Form link ----------
export function parseForm(link) {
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
async function checkForm({ form, entry }) { // opens the form as a signed-out student would
  try {
    let url = form;
    for (let i = 0; i < 4; i++) {
      const r = await fetch(url, { redirect: "manual", signal: AbortSignal.timeout(6000) });
      const to = r.headers.get("location");
      if (to) {
        const next = new URL(to, url);
        if (next.hostname === "accounts.google.com") return "Students would have to sign in to Google. In the form settings, turn off Limit to 1 response, do not collect Verified emails, and let anyone with the link respond.";
        if (next.pathname.endsWith("/closedform")) return "This form is not accepting responses.";
        if (next.hostname !== "docs.google.com") break;
        url = next.href; continue;
      }
      if (!r.ok) break;
      return !entry || (await r.text()).includes(entry.slice(6)) ? "" : "The Exam code question was not found. Make a new pre-filled link.";
    }
  } catch {}
  return "The form could not be checked. Open the student link yourself before the exam.";
}

// ---------- Student rules ----------
const student = (id) => one("SELECT * FROM students WHERE id=?", id);
const quizOf = (id) => one("SELECT * FROM quizzes WHERE id=?", id);

const limit = (s, q) => Math.max(q.max_exits, s.lim);
function countExit(s, q, reason) {
  if (!s.inside || s.status !== "working" || q.status !== "open") return;
  const exits = s.exits + 1, locked = exits >= limit(s, q);
  run("UPDATE students SET exits=?, inside=0, away_since=?, status=? WHERE id=?", exits, Date.now(), locked ? "locked" : "working", s.id);
  log(q.id, s.id, "left", `${reason} (${exits} of ${limit(s, q)})`);
  if (locked) log(q.id, s.id, "locked", "Too many exits");
}
function enter(s, q) {
  if (q.status !== "open" || !["ready", "working"].includes(s.status) || s.inside) return;
  if (s.status === "ready") log(q.id, s.id, "started");
  else log(q.id, s.id, "returned", s.away_since ? `Away ${Math.round((Date.now() - s.away_since) / 1000)} s` : "");
  run("UPDATE students SET status='working', inside=1, away_since=NULL WHERE id=?", s.id);
}
const REASONS = { fullscreen: "Left full screen", tab: "Switched tab or minimised", window: "Switched to another window" };

// ---------- Live connections ----------
const wss = new WebSocketServer({ noServer: true, maxPayload: 2048 });
const live = new Map(); // student id -> socket
const watchers = new Map(); // quiz id -> Set of sockets
const send = (ws, data) => ws?.readyState === 1 && ws.send(JSON.stringify(data));

function studentView(s, q) {
  const v = { type: "state", quiz: q.status, status: s.status, exits: s.exits, max: limit(s, q), inside: !!s.inside, auto: !q.sections };
  // The form address is only sent once the student is in full screen.
  if (s.inside && s.status === "working" && q.status === "open") v.form = `${q.form}?embedded=true${q.entry ? `&usp=pp_url&${q.entry}=${s.exam_code}` : ""}`;
  return v;
}
function roomView(q, u) {
  return {
    type: "room", id: q.id, title: q.title, code: q.code, status: q.status, max: q.max_exits, linkOpen: !!q.link_open, codes: !!q.entry, link: `${ORIGIN}/s/${q.token}`, owner: q.owner === u.email,
    proctors: [...new Set([...(watchers.get(q.id) || [])].map((w) => w.user.name))],
    students: all("SELECT id,name,status,exits,basic,inside,away_since awaySince,exam_code examCode FROM students WHERE quiz=? ORDER BY pos", q.id).map((s) => ({ ...s, online: live.has(s.id) })),
    events: all("SELECT e.id,e.at,e.type,e.detail,e.actor,s.name FROM events e LEFT JOIN students s ON s.id=e.student WHERE e.quiz=? ORDER BY e.id DESC LIMIT 100", q.id),
  };
}
const pending = new Set();
function refresh(quizId) { // group bursts, e.g. a whole class joining at once
  if (pending.has(quizId)) return;
  pending.add(quizId);
  setTimeout(() => {
    pending.delete(quizId);
    const q = quizOf(quizId);
    for (const w of watchers.get(quizId) || []) q ? send(w, roomView(q, w.user)) : w.close();
  }, 150);
}
function tell(id) { const s = student(id); if (s) send(live.get(id), studentView(s, quizOf(s.quiz))); }

function studentSocket(ws, id) {
  ws.on("message", (raw) => {
    let m; try { m = JSON.parse(raw); } catch { return; }
    let s = student(id); if (!s || (ws.sid && live.get(id) !== ws)) return;
    const q = quizOf(s.quiz);
    if (m.type === "hello") {
      const old = live.get(id);
      const wasOnline = !!old;
      ws.sid = id; live.set(id, ws);
      if (old && old !== ws) old.close(4001, "Opened again");
      const page = String(m.page || "").slice(0, 40);
      // A new page while the quiz was open means a refresh or a closed tab. Lost Wi-Fi keeps the same page.
      if (s.page && s.page !== page) { if (s.inside) countExit(s, q, "Refreshed or closed the page"); }
      else if (s.page && !wasOnline) log(q.id, id, "online");
      run("UPDATE students SET page=? WHERE id=?", page, id);
    } else if (!ws.sid) return;
    else if (m.type === "enter") { run("UPDATE students SET basic=? WHERE id=?", m.basic ? 1 : 0, id); enter(s, q); }
    else if (m.type === "exit") countExit(s, q, REASONS[m.reason] || REASONS.fullscreen);
    else if (m.type === "finish" && (m.auto ? ["working", "locked"].includes(s.status) && !q.sections : s.status === "working" && s.inside)) {
      run("UPDATE students SET status='finished', inside=0 WHERE id=?", id);
      log(q.id, id, "finished", m.auto ? "Form changed to its submitted page" : "Student said the form was submitted");
    }
    tell(id); refresh(q.id);
  });
  ws.on("close", () => {
    if (live.get(id) !== ws) return;
    live.delete(id);
    const s = student(id); if (!s) return;
    if (s.status !== "finished" && quizOf(s.quiz).status !== "ended") log(s.quiz, id, "offline");
    refresh(s.quiz);
  });
}
setInterval(() => { for (const w of wss.clients) { if (!w.alive) { w.terminate(); continue; } w.alive = false; w.ping(); } }, 10000).unref();

// ---------- Proctor actions ----------
function act(q, u, b) {
  const by = u.email;
  if (b.action === "start" && q.status !== "open") {
    log(q.id, null, q.status === "ended" ? "reopened" : "opened", "", by);
    run("UPDATE quizzes SET status='open' WHERE id=?", q.id);
  } else if (b.action === "end" && q.status === "open") {
    owned(q.id, u);
    run("UPDATE quizzes SET status='ended' WHERE id=?", q.id);
    run("UPDATE students SET inside=0 WHERE quiz=?", q.id);
    log(q.id, null, "ended", "", by);
  } else if (b.action === "link") {
    owned(q.id, u);
    run("UPDATE quizzes SET link_open=? WHERE id=?", b.open ? 1 : 0, q.id);
    log(q.id, null, b.open ? "link opened" : "link closed", "", by);
  } else if (b.action === "max") {
    owned(q.id, u);
    const max = Math.min(20, Math.max(1, Math.round(Number(b.max)) || 2));
    run("UPDATE quizzes SET max_exits=? WHERE id=?", max, q.id);
    log(q.id, null, "attempts changed", `Locks on exit ${max}`, by);
  } else {
    const s = one("SELECT * FROM students WHERE id=? AND quiz=?", String(b.student), q.id);
    if (!s) throw new Fail(400, "That can't be done right now.");
    if (b.action === "unlock" && s.status === "locked") {
      // Only the teacher who made the quiz can give more than one new attempt.
      const extra = q.owner === u.email ? Math.min(10, Math.max(1, Math.round(Number(b.extra)) || 1)) : 1;
      run("UPDATE students SET status='working', inside=0, lim=? WHERE id=?", s.exits + extra, s.id);
      log(q.id, s.id, "unlocked", `${String(b.reason || "").slice(0, 100)}, ${extra} more ${extra === 1 ? "attempt" : "attempts"}`, by);
    } else if (b.action === "lock" && s.status === "working") {
      run("UPDATE students SET status='locked', inside=0, away_since=? WHERE id=?", Date.now(), s.id);
      log(q.id, s.id, "locked", "By proctor", by);
    } else if (b.action === "reopen" && s.status === "finished") {
      run("UPDATE students SET status='working', inside=0 WHERE id=?", s.id);
      log(q.id, s.id, "reopened", "", by);
    } else if (b.action === "device" && s.device) {
      // Lets a student move to another computer, or frees a name picked by mistake.
      const sock = live.get(s.id); live.delete(s.id);
      run("UPDATE students SET device=NULL, page=NULL, inside=0, status=CASE status WHEN 'ready' THEN 'absent' ELSE status END WHERE id=?", s.id);
      log(q.id, s.id, "device reset", "", by);
      sock?.close(4002, "Device reset");
    } else throw new Fail(400, "That can't be done right now.");
    tell(s.id); refresh(q.id); return;
  }
  for (const s of all("SELECT id FROM students WHERE quiz=?", q.id)) tell(s.id);
  refresh(q.id);
}

function createQuiz(u, b, parsed) {
  const title = String(b.title || "").trim().slice(0, 120);
  if (!title) throw new Fail(400, "Give the quiz a name.");
  const names = String(b.students || "").split(/\r?\n/).map((n) => n.trim().replace(/\s+/g, " ").slice(0, 100)).filter(Boolean);
  if (!names.length || names.length > 500) throw new Fail(400, "Add between 1 and 500 student names, one per line.");
  const seen = new Set();
  for (const n of names) { const k = n.toLowerCase(); if (seen.has(k)) throw new Fail(400, `"${n}" is listed twice. Add a class or number to tell them apart.`); seen.add(k); }
  const max = Math.min(10, Math.max(1, Math.round(Number(b.maxExits)) || 2));
  const id = token(9);
  db.exec("BEGIN");
  try {
    run("INSERT INTO quizzes(id,owner,title,form,entry,max_exits,sections,token,code,created) VALUES(?,?,?,?,?,?,?,?,?,?)", id, u.email, title, parsed.form, parsed.entry, max, b.sections ? 1 : 0, token(12), code(6), Date.now());
    const codes = new Set(); while (codes.size < names.length) codes.add(code(8));
    [...codes].forEach((c, i) => run("INSERT INTO students(id,quiz,pos,name,exam_code) VALUES(?,?,?,?,?)", token(9), id, i, names[i], c));
    log(id, null, "created", "", u.email);
    db.exec("COMMIT");
  } catch (e) { db.exec("ROLLBACK"); throw e; }
  return id;
}

function checkCodes(q, text) {
  const list = String(text || "").split(/\r?\n/).map((c) => c.trim().toUpperCase());
  while (list.length && !list.at(-1)) list.pop();
  if (/EXAM ?CODE/.test(list[0] || "")) list.shift();
  const students = all("SELECT name,exam_code,status FROM students WHERE quiz=? ORDER BY pos", q.id);
  const by = new Map(students.map((s) => [s.exam_code, s])), count = new Map(), issues = [];
  list.forEach((c, i) => {
    const s = by.get(c);
    if (!c) issues.push(`Response ${i + 1}: the exam code is empty.`);
    else if (!s) issues.push(`Response ${i + 1}: "${c.slice(0, 30)}" is not a code from this quiz.`);
    else count.set(c, (count.get(c) || 0) + 1);
  });
  for (const s of students) {
    const n = count.get(s.exam_code) || 0;
    if (n > 1) issues.push(`${s.name}: ${n} responses use this student's code.`);
    if (n && s.status !== "finished") issues.push(`${s.name}: sent a response but did not finish in the lock screen.`);
    if (!n && s.status === "finished") issues.push(`${s.name}: marked finished, but no response has their code.`);
  }
  return { checked: list.length, issues };
}

const csvCell = (v) => { let t = String(v ?? ""); if (/^[=+\-@\t\r]/.test(t)) t = "'" + t; return `"${t.replace(/"/g, '""')}"`; };
function csv(q) {
  const time = new Intl.DateTimeFormat("sv-SE", { timeZone: env.TIME_ZONE || "Asia/Riyadh", dateStyle: "short", timeStyle: "medium" });
  const rows = all("SELECT e.*, s.name, s.exam_code FROM events e LEFT JOIN students s ON s.id=e.student WHERE e.quiz=? ORDER BY e.id", q.id);
  return "\ufeff" + [["Time", "Student", "Exam code", "Event", "Details", "Teacher"], ...rows.map((r) => [time.format(r.at), r.name, r.exam_code, r.type, r.detail, r.actor])].map((r) => r.map(csvCell).join(",")).join("\r\n");
}

// ---------- HTTP ----------
const file = (n) => readFileSync(new URL(`./public/${n}`, import.meta.url));
const PAGES = { login: file("login.html"), home: file("home.html"), room: file("room.html"), student: file("student.html") };
const ASSETS = Object.fromEntries(["style.css", "common.js", "login.js", "home.js", "room.js", "student.js"].map((n) => ["/" + n, file(n)]));
const G = "https://accounts.google.com/gsi/";
const CSP = `default-src 'none'; base-uri 'none'; form-action 'self'; frame-ancestors 'none'; script-src 'self' ${G}client; style-src 'self' 'unsafe-inline' ${G}style; connect-src 'self' ${ORIGIN.replace(/^http/, "ws")} ${G}; img-src 'self' data:; frame-src https://docs.google.com ${G}`;

function readBody(req) {
  return new Promise((ok, no) => {
    let s = ""; req.setEncoding("utf8");
    req.on("data", (d) => { s += d; if (s.length > 200000) { no(new Fail(413, "That is too long.")); req.destroy(); } });
    req.on("end", () => { try { ok(s ? JSON.parse(s) : {}); } catch { no(new Fail(400, "Bad request.")); } });
    req.on("error", no);
  });
}

async function handle(req, res) {
  const url = new URL(req.url, ORIGIN), p = url.pathname, get = req.method === "GET";
  const page = (b) => { res.setHeader("Content-Type", "text/html; charset=utf-8"); res.end(b); };
  const json = (d) => { res.setHeader("Content-Type", "application/json"); res.end(JSON.stringify(d)); };
  let m;
  if (!get && req.headers.origin !== ORIGIN) throw new Fail(403, "Open the site at " + ORIGIN);

  if (get) {
    if (ASSETS[p]) { res.setHeader("Content-Type", p.endsWith("css") ? "text/css" : "text/javascript"); return res.end(ASSETS[p]); }
    if (p === "/health") return res.end("ok");
    if (p === "/") return page(user(req) ? PAGES.home : PAGES.login);
    if (/^\/s\/[\w-]+$/.test(p)) return page(PAGES.student);
    if ((m = /^\/room\/([\w-]+)$/.exec(p))) {
      const u = user(req);
      try { if (u) { room(m[1], u); return page(PAGES.room); } } catch {}
      res.statusCode = 303; res.setHeader("Location", "/"); return res.end();
    }
    if (p === "/api/config") {
      const nonce = token(); setCookie(res, "login_nonce", nonce, 3600);
      return json({ demo: DEMO, clientId: CLIENT_ID, domains: DOMAINS, nonce });
    }
  }

  // Students (no login)
  if ((m = /^\/api\/s\/([\w-]+)(\/claim)?$/.exec(p))) {
    const q = one("SELECT * FROM quizzes WHERE token=?", m[1]);
    if (!q) throw new Fail(404, "This quiz link is not valid.");
    const cookie = "st_" + hash(q.id).slice(0, 12), dev = cookies(req)[cookie];
    const me = dev && one("SELECT id,name FROM students WHERE quiz=? AND device=?", q.id, hash(dev));
    if (get && !m[2]) return json({ title: q.title, status: q.status, linkOpen: !!q.link_open, me: me || null, students: me || !q.link_open ? [] : all("SELECT id,name,device IS NOT NULL taken FROM students WHERE quiz=? ORDER BY pos", q.id) });
    if (!get && m[2]) {
      const b = await readBody(req);
      if (me) throw new Fail(400, "You already picked a name.");
      if (q.status === "ended") throw new Fail(400, "This quiz has ended.");
      if (!q.link_open) throw new Fail(403, "This link is closed. Ask your teacher to open it.");
      const t = token(24);
      const r = run("UPDATE students SET device=?, status=CASE status WHEN 'absent' THEN 'ready' ELSE status END WHERE id=? AND quiz=? AND device IS NULL", hash(t), String(b.student), q.id);
      if (!r.changes) throw new Fail(409, "That name is already in use. Ask your proctor for help.");
      setCookie(res, cookie, t, 24 * 3600);
      log(q.id, b.student, "joined"); refresh(q.id);
      return json({ ok: true });
    }
  }

  if (!get && p === "/api/login") { await googleLogin(req, res, await readBody(req)); return json({ ok: true }); }
  if (!get && p === "/api/demo-login" && DEMO) {
    const e = String((await readBody(req)).email || "").trim().toLowerCase();
    if (!/^[^@\s]+@[^@\s]+$/.test(e) || !DOMAINS.includes(e.split("@")[1])) throw new Fail(403, `Only @${DOMAINS.join(" or @")} accounts can sign in.`);
    startSession(res, e, e.split("@")[0]); return json({ ok: true });
  }

  // Teachers
  const u = need(req);
  if (!get && p === "/api/logout") { run("DELETE FROM sessions WHERE hash=?", hash(cookies(req).session)); setCookie(res, "session", "", 0); return json({ ok: true }); }
  if (get && p === "/api/me") return json({ ...u, quizzes: all(`SELECT q.id,q.title,q.status,q.created,q.owner=? mine,(SELECT count(*) FROM students WHERE quiz=q.id) students
    FROM quizzes q WHERE q.owner=? OR q.id IN(SELECT quiz FROM proctors WHERE email=?) ORDER BY q.created DESC`, u.email, u.email, u.email) });
  if (!get && p === "/api/quizzes") {
    const b = await readBody(req), parsed = parseForm(await expand(b.formLink)), id = createQuiz(u, b, parsed);
    return json({ id, warning: await checkForm(parsed) });
  }
  if (!get && p === "/api/join") {
    const c = String((await readBody(req)).code || "").toUpperCase().replace(/[^A-Z0-9]/g, "");
    const recent = checkTries(u.email), q = one("SELECT * FROM quizzes WHERE code=?", c);
    if (!q) { recent.push(Date.now()); throw new Fail(404, "No room has that code. Check it and try again."); }
    if (q.owner !== u.email && run("INSERT OR IGNORE INTO proctors VALUES(?,?)", q.id, u.email).changes) { log(q.id, null, "proctor joined", "", u.email); refresh(q.id); }
    return json({ id: q.id });
  }
  if ((m = /^\/api\/quizzes\/([\w-]+)(?:\/(action|check|log\.csv))?$/.exec(p))) {
    if (get && m[2] === "log.csv") {
      const q = room(m[1], u);
      res.setHeader("Content-Type", "text/csv; charset=utf-8"); res.setHeader("Content-Disposition", 'attachment; filename="proctor-log.csv"');
      return res.end(csv(q));
    }
    if (!get && m[2] === "action") { const b = await readBody(req); act(room(m[1], u), u, b); return json({ ok: true }); }
    if (!get && m[2] === "check") { const b = await readBody(req); return json(checkCodes(owned(m[1], u), b.codes)); }
    if (req.method === "DELETE" && !m[2]) {
      const q = owned(m[1], u);
      const ids = all("SELECT id FROM students WHERE quiz=?", q.id);
      run("DELETE FROM quizzes WHERE id=?", q.id);
      for (const s of ids) { const w = live.get(s.id); live.delete(s.id); w?.close(4002, "Deleted"); }
      refresh(q.id); return json({ ok: true });
    }
  }
  throw new Fail(404, "Not found.");
}

const server = http.createServer((req, res) => {
  res.setHeader("Cache-Control", "no-store"); res.setHeader("X-Content-Type-Options", "nosniff");
  res.setHeader("Content-Security-Policy", CSP); res.setHeader("Referrer-Policy", LOCAL ? "no-referrer-when-downgrade" : "strict-origin-when-cross-origin");
  res.setHeader("Cross-Origin-Opener-Policy", "same-origin-allow-popups");
  handle(req, res).catch((e) => {
    if (!(e instanceof Fail)) console.error(e);
    if (res.headersSent) return res.end();
    res.statusCode = e.status || 500; res.setHeader("Content-Type", "application/json");
    res.end(JSON.stringify({ error: e instanceof Fail ? e.message : "Something went wrong. Please try again." }));
  });
});
server.on("upgrade", (req, sock, head) => {
  const refuse = () => { sock.end("HTTP/1.1 403 Forbidden\r\n\r\n"); };
  try {
    if (req.headers.origin !== ORIGIN) return refuse();
    const url = new URL(req.url, ORIGIN); let setup;
    if (url.pathname === "/ws/room") {
      const u = need(req), q = room(url.searchParams.get("id") || "", u);
      setup = (ws) => {
        ws.user = u;
        if (!watchers.has(q.id)) watchers.set(q.id, new Set());
        watchers.get(q.id).add(ws); refresh(q.id);
        ws.on("close", () => { watchers.get(q.id)?.delete(ws); refresh(q.id); });
      };
    } else if (url.pathname === "/ws/student") {
      const q = one("SELECT * FROM quizzes WHERE token=?", url.searchParams.get("t") || "");
      const dev = q && cookies(req)["st_" + hash(q.id).slice(0, 12)];
      const s = dev && one("SELECT id FROM students WHERE quiz=? AND device=?", q.id, hash(dev));
      if (!s) return refuse();
      setup = (ws) => studentSocket(ws, s.id);
    } else return refuse();
    wss.handleUpgrade(req, sock, head, (ws) => { ws.alive = true; ws.on("pong", () => { ws.alive = true; }); ws.on("error", () => {}); setup(ws); });
  } catch { refuse(); }
});
server.listen(PORT, DEMO ? "127.0.0.1" : env.HOST || "0.0.0.0", () => console.log(`Ready at ${ORIGIN}${DEMO ? "  (demo: sign in with any @" + DOMAINS[0] + " address)" : ""}`));
